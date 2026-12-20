import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { assertJobConsistent, createWorkspace, insertDeals, jobIdOf, prepareDatabase, scalar } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { kill, killAll, startApi, startWorker } from './helpers/procs';

let pool: Pool;
let api: Api;

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi()).base);
});

after(async () => {
  await killAll();
  await pool?.end();
});

const DEALS = 3000;
const WORKER_ENV = { WORKER_SLOTS: '1', BATCH_SIZE: '100', BULK_ROWS_PER_SEC: '400', POLL_INTERVAL_MS: '200' };

// Guards: batch = one transaction (moves + item status + counters commit together) and the
// advisory lock released by the crash. Kill at ~60 %, resume, check the result is exact.
test('SIGKILL the worker at ~60 %, a new worker finishes the job correctly', async (t) => {
  const ws = await createWorkspace(pool, 'resume');
  const from = ws.stages[0];
  const target = ws.stages[3];
  await insertDeals(pool, ws, from, DEALS);
  const sub = await api.submitJob(ws.ref, { stage_id: from }, target);
  expectStatus(sub, 202, 'submit');
  const ref = sub.body.reference_id;
  const jobId = await jobIdOf(pool, ref);

  const first = startWorker(WORKER_ENV);
  const atKill = await waitForJob(
    api, ws.ref, ref, 'to reach 60 %',
    (j) => j.status === 'in_progress' && j.total_items === DEALS && j.total_items_completed >= DEALS * 0.6,
    60000, [first],
  );
  await kill(first, 'SIGKILL');
  t.diagnostic(`killed at total_items_completed=${atKill.total_items_completed} of ${DEALS}`);
  assert.ok(
    atKill.total_items_completed < DEALS,
    'worker finished before it could be killed; lower BULK_ROWS_PER_SEC so the kill lands mid-job',
  );

  // Half-applied view: in_progress, and no worker holds the lock any more.
  const halfway = await waitForJob(api, ws.ref, ref, 'health waiting_for_worker', (j) => j.health === 'waiting_for_worker', 10000);
  assert.equal(halfway.status, 'in_progress');
  assert.ok(halfway.total_items_completed < DEALS, 'the job must not be finished while no worker runs');

  // Committed counters match committed items, and committed items match committed deal moves.
  const itemCounts = (
    await pool.query(
      `SELECT count(*) FILTER (WHERE status = 'completed')::int AS completed,
              count(*) FILTER (WHERE status = 'pending')::int AS pending
       FROM job_items WHERE job_id = $1`,
      [jobId],
    )
  ).rows[0];
  assert.equal(halfway.total_items_completed, itemCounts.completed, 'counter = committed completed items');
  assert.equal(halfway.total_items_skipped, 0);
  assert.ok(itemCounts.pending > 0, 'some items must still be pending after the kill');
  const movedDeals = await scalar(
    pool,
    'SELECT count(*)::int FROM opportunities WHERE workspace_id = $1 AND stage_id = $2',
    [ws.id, target],
  );
  assert.equal(movedDeals, itemCounts.completed, 'deals in target = completed items (no half-committed batch)');

  // GET /jobs/{id}/items?status=pending lists exactly the deals not yet handled (still in the from stage).
  const pending = await api.allItems(ws.ref, ref, 'pending');
  const stillInFrom = (
    await pool.query<{ id: number }>(
      'SELECT id FROM opportunities WHERE workspace_id = $1 AND stage_id = $2 ORDER BY id',
      [ws.id, from],
    )
  ).rows.map((r) => r.id);
  assert.deepEqual(
    pending.map((i: any) => i.opportunity_id).sort((a: number, b: number) => a - b),
    stillInFrom,
    'pending items = deals still in the from stage',
  );
  assert.ok(pending.every((i: any) => i.status === 'pending' && i.from_stage_id === from));

  const second = startWorker(WORKER_ENV);
  const done = await waitForJob(api, ws.ref, ref, 'completed after resume', (j) => j.status === 'completed', 60000, [second]);
  await kill(second);
  assert.equal(done.health, 'done');
  assert.equal(done.total_items, DEALS);
  assert.equal(done.total_items_completed, DEALS);
  assert.equal(done.total_items_skipped, 0);

  const c = await assertJobConsistent(pool, jobId, assert);
  assert.equal(c.completed, DEALS);
  assert.equal(
    await scalar(pool, 'SELECT count(*)::int FROM opportunities WHERE workspace_id = $1 AND stage_id = $2', [ws.id, from]),
    0,
    'no deal left in the from stage',
  );
  assert.equal((await api.allItems(ws.ref, ref, 'pending')).length, 0, 'no pending items after completion');
});
