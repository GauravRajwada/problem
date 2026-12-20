import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { assertJobConsistent, createWorkspace, insertDeals, jobIdOf, prepareDatabase, scalar } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { kill, killAll, sleep, startApi, startWorker } from './helpers/procs';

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

// Guards: jobs_one_in_progress_per_workspace + the claim query that skips blocked created jobs.
// Two worker slots are free, so only those rules keep the second job waiting.
test('second job in the same workspace stays created (queued) until the first finishes, then runs', async () => {
  const ws = await createWorkspace(pool, 'ordering-queue');
  await insertDeals(pool, ws, ws.stages[0], 800);
  await insertDeals(pool, ws, ws.stages[1], 100);
  const a = await api.submitJob(ws.ref, { stage_id: ws.stages[0] }, ws.stages[4]);
  const b = await api.submitJob(ws.ref, { stage_id: ws.stages[1] }, ws.stages[5]);
  expectStatus(a, 202, 'submit A');
  expectStatus(b, 202, 'submit B');
  const [aId, bId] = [await jobIdOf(pool, a.body.reference_id), await jobIdOf(pool, b.body.reference_id)];

  const worker = startWorker({ WORKER_SLOTS: '2', BATCH_SIZE: '50', BULK_ROWS_PER_SEC: '400' });
  let overlapSeen = 0;
  try {
    const deadline = Date.now() + 60000;
    for (;;) {
      const [ja, jb] = [(await api.getJob(ws.ref, a.body.reference_id)).body, (await api.getJob(ws.ref, b.body.reference_id)).body];
      if (ja.status !== 'completed') {
        assert.equal(jb.status, 'created', `B must wait while A is ${ja.status}`);
        assert.equal(jb.health, 'queued');
        if (ja.status === 'in_progress') overlapSeen++;
      }
      if (jb.status === 'completed') break;
      assert.ok(Date.now() < deadline, `B did not complete in time; A=${JSON.stringify(ja)} B=${JSON.stringify(jb)}\n${worker.output()}`);
      await sleep(50);
    }
  } finally {
    await kill(worker);
  }
  assert.ok(overlapSeen > 0, 'never observed A in_progress while B waited');

  // From the committed history: B started only after A completed.
  const aDone = await scalar<Date>(
    pool,
    `SELECT min(created_at) FROM job_history WHERE job_id = $1 AND status = 'completed'`,
    [aId],
  );
  const bStart = await scalar<Date>(
    pool,
    `SELECT min(created_at) FROM job_history WHERE job_id = $1 AND status = 'in_progress'`,
    [bId],
  );
  assert.ok(aDone && bStart && bStart.getTime() >= aDone.getTime(), `B started ${bStart?.toISOString()} before A completed ${aDone?.toISOString()}`);
  await assertJobConsistent(pool, aId, assert);
  const cb = await assertJobConsistent(pool, bId, assert);
  assert.equal(cb.completed, 100);
});

// Guards: the snapshot rule o.created_at <= job.created_at in the selection.
test('deal created after submit is not moved', async () => {
  const ws = await createWorkspace(pool, 'ordering-snapshot');
  const from = ws.stages[0];
  await insertDeals(pool, ws, from, 20);
  const sub = await api.submitJob(ws.ref, { stage_id: from }, ws.stages[2]);
  expectStatus(sub, 202, 'submit');
  const jobId = await jobIdOf(pool, sub.body.reference_id);

  const created = await api.call('POST', '/opportunities', { ws: ws.ref, user: 42, body: { name: 'late deal', value: '500.00' } });
  expectStatus(created, 201, 'create deal after submit');
  assert.equal(created.body.stage_id, from, 'a new deal starts in the first stage, so it matches the filter');

  const worker = startWorker();
  try {
    const done = await waitForJob(api, ws.ref, sub.body.reference_id, 'completed', (j) => j.status === 'completed', 30000, [worker]);
    assert.equal(done.total_items, 20);
    assert.equal(done.total_items_completed, 20);
  } finally {
    await kill(worker);
  }
  assert.equal(await scalar(pool, 'SELECT stage_id FROM opportunities WHERE id = $1', [created.body.id]), from);
  assert.equal(
    await scalar(pool, 'SELECT count(*)::int FROM job_items WHERE job_id = $1 AND opportunity_id = $2', [jobId, created.body.id]),
    0,
  );
  await assertJobConsistent(pool, jobId, assert);
});
