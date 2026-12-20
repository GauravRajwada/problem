import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { createWorkspace, jobIdOf, prepareDatabase } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { killAll, Proc, startApi, startWorker } from './helpers/procs';

let pool: Pool;
let api: Api;
let worker: Proc;

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi()).base);
  worker = startWorker();
});

after(async () => {
  await killAll();
  await pool?.end();
});

// Guards: the API shows times in ms, so created_to covers the whole millisecond it names.
test('created_to "X.123Z" selects a deal created at X.123456; X.124 and X.122999 stay out', async () => {
  const ws = await createWorkspace(pool, 'filter-bounds');
  const from = ws.stages[0];
  const deals = await pool.query<{ id: number; name: string }>(
    `INSERT INTO opportunities (workspace_id, stage_id, name, value, status, created_by, updated_by, created_at)
     SELECT $1, $2, n, 1, 'open', 7, 7, t::timestamptz
     FROM (VALUES ('t_before', '2026-03-01T10:00:00.122999Z'), ('t_micro', '2026-03-01T10:00:00.123456Z'),
                  ('t_after', '2026-03-01T10:00:00.124Z')) v(n, t)
     RETURNING id, name`,
    [ws.id, from],
  );
  const byName = new Map(deals.rows.map((d) => [d.name, d.id]));

  const sub = await api.submitJob(
    ws.ref,
    { created_from: '2026-03-01T10:00:00.123Z', created_to: '2026-03-01T10:00:00.123Z' },
    ws.stages[2],
  );
  expectStatus(sub, 202, 'submit');
  const job = await waitForJob(api, ws.ref, sub.body.reference_id, 'completed', (j) => j.status === 'completed' || j.status === 'failed', 30000, [worker]);
  assert.equal(job.status, 'completed');
  const items = await pool.query<{ opportunity_id: number }>('SELECT opportunity_id FROM job_items WHERE job_id = $1', [
    await jobIdOf(pool, sub.body.reference_id),
  ]);
  assert.deepEqual(items.rows.map((r) => r.opportunity_id), [byName.get('t_micro')]);
});

// Guards: a date is checked as a UTC instant; an offset that pushes it past year 9999 is a 400, not a 500.
test('created_to / created_from past year 9999 in UTC is 400 VALIDATION_FAILED', async () => {
  const ws = await createWorkspace(pool, 'filter-year-overflow');
  for (const field of ['created_to', 'created_from']) {
    const r = await api.submitJob(ws.ref, { [field]: '9999-12-31T23:00:00-14:00', created_by: 999999 }, ws.stages[2]);
    expectStatus(r, 400, `${field} past year 9999 UTC`);
    assert.equal(r.body.error.code, 'VALIDATION_FAILED');
    assert.equal(r.body.error.details[0].field, `filter.${field}`);
  }
  const last = await api.submitJob(ws.ref, { created_to: '9999-12-31T23:59:59.999Z', created_by: 999999 }, ws.stages[2]);
  expectStatus(last, 202, 'last millisecond of year 9999 UTC');
});
