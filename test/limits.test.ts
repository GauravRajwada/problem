import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { createWorkspace, insertDeals, jobIdOf, prepareDatabase, scalar } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { kill, killAll, Proc, startApi, startWorker } from './helpers/procs';

const MAX_JOB_ITEMS = 50;
const MAX_ATTEMPTS = 3;

let pool: Pool;
let api: Api;
let worker: Proc;
const cleanups: string[] = [];

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi()).base);
  worker = startWorker({ MAX_JOB_ITEMS: String(MAX_JOB_ITEMS), MAX_ATTEMPTS: String(MAX_ATTEMPTS) });
});

after(async () => {
  await killAll();
  for (const sql of cleanups) await pool.query(sql).catch(() => undefined);
  await pool?.end();
});

// Guards: the MAX_JOB_ITEMS cap in selection (roll back, fail, move nothing).
test('filter matching more than MAX_JOB_ITEMS fails with too_many_matches and moves nothing', async () => {
  const ws = await createWorkspace(pool, 'limits-cap');
  const from = ws.stages[0];
  await insertDeals(pool, ws, from, MAX_JOB_ITEMS + 30);
  const sub = await api.submitJob(ws.ref, { stage_id: from }, ws.stages[2]);
  expectStatus(sub, 202, 'submit');
  const jobId = await jobIdOf(pool, sub.body.reference_id);

  const job = await waitForJob(api, ws.ref, sub.body.reference_id, 'failed', (j) => j.status === 'failed' || j.status === 'completed', 30000, [worker]);
  assert.equal(job.status, 'failed');
  assert.equal(job.health, 'failed');
  assert.match(job.remark, /^too_many_matches/);
  assert.equal(job.remark, `too_many_matches: more than ${MAX_JOB_ITEMS}`);
  assert.equal(await scalar(pool, 'SELECT count(*)::int FROM job_items WHERE job_id = $1', [jobId]), 0, 'no job_items');
  assert.equal(
    await scalar(pool, 'SELECT count(*)::int FROM opportunities WHERE workspace_id = $1 AND stage_id <> $2', [ws.id, from]),
    0,
    'no deal moved',
  );
  assert.equal(await scalar(pool, 'SELECT count(*)::int FROM opportunity_history WHERE job_id = $1', [jobId]), 0);
});

// Guards: jobs.attempts raised at claim, never reset by a failing batch; above MAX_ATTEMPTS the job fails.
// The batch is forced to fail by a test-only trigger on this workspace's deals (no product code change).
test('a job whose batch always errors fails with attempts_exceeded after MAX_ATTEMPTS', async () => {
  const ws = await createWorkspace(pool, 'limits-attempts');
  const from = ws.stages[0];
  await insertDeals(pool, ws, from, 10);
  const fn = `test_fail_ws_${ws.id}`;
  await pool.query(
    `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN RAISE EXCEPTION 'test: forced batch failure'; END $$`,
  );
  await pool.query(
    `CREATE TRIGGER ${fn} BEFORE UPDATE ON opportunities FOR EACH ROW
     WHEN (OLD.workspace_id = ${ws.id}) EXECUTE FUNCTION ${fn}()`,
  );
  cleanups.push(`DROP TRIGGER IF EXISTS ${fn} ON opportunities`, `DROP FUNCTION IF EXISTS ${fn}()`);

  const sub = await api.submitJob(ws.ref, { stage_id: from }, ws.stages[2]);
  expectStatus(sub, 202, 'submit');
  const jobId = await jobIdOf(pool, sub.body.reference_id);

  const job = await waitForJob(api, ws.ref, sub.body.reference_id, 'failed', (j) => j.status === 'failed' || j.status === 'completed', 60000, [worker]);
  assert.equal(job.status, 'failed');
  assert.equal(job.health, 'failed');
  const m = /^attempts_exceeded: (\d+)$/.exec(job.remark ?? '');
  assert.ok(m, `remark must be 'attempts_exceeded: <n>', got ${JSON.stringify(job.remark)}`);
  const n = Number(m[1]);
  assert.ok(n === MAX_ATTEMPTS || n === MAX_ATTEMPTS + 1, `n must be MAX_ATTEMPTS or MAX_ATTEMPTS + 1, got ${n}`);
  const claims = await scalar(
    pool,
    `SELECT count(*)::int FROM job_history WHERE job_id = $1 AND attempts > 0`,
    [jobId],
  );
  assert.ok(claims >= MAX_ATTEMPTS, `at least MAX_ATTEMPTS claims recorded in job_history, got ${claims}`);

  // Work done before the failure stays; here nothing could be moved, so every item is still pending.
  assert.equal(
    await scalar(pool, `SELECT count(*)::int FROM job_items WHERE job_id = $1 AND status <> 'pending'`, [jobId]),
    0,
  );
  assert.equal(await scalar(pool, 'SELECT count(*)::int FROM opportunity_history WHERE job_id = $1', [jobId]), 0);
  assert.equal(
    await scalar(pool, 'SELECT count(*)::int FROM opportunities WHERE workspace_id = $1 AND stage_id = $2', [ws.id, from]),
    10,
  );
  const pending = await api.allItems(ws.ref, sub.body.reference_id, 'pending');
  assert.equal(pending.length, 10, 'a failed job lists its unfinished deals as pending');
});

// Guards: setting minimums in src/config/config.ts. A zero batch size would complete a job without moving
// anything; a zero poll interval spins. The worker refuses to start instead.
test('worker refuses to start with a zero BATCH_SIZE, POLL_INTERVAL_MS, WORKER_SLOTS, MAX_ATTEMPTS or MAX_JOB_ITEMS', async () => {
  for (const name of ['BATCH_SIZE', 'POLL_INTERVAL_MS', 'WORKER_SLOTS', 'MAX_ATTEMPTS', 'MAX_JOB_ITEMS']) {
    const bad = startWorker({ [name]: '0' });
    const code = await Promise.race([bad.exited, delay(10000, 'running', { ref: false })]);
    if (code === 'running') await kill(bad);
    assert.equal(code, 1, `${name}=0: worker must exit with code 1, got ${code}`);
    assert.match(bad.output(), new RegExp(`${name} must be an integer >= 1, got "0"`));
  }
});

// Guards: the rate-limit pause must fit in idle_session_timeout (60 s), or the server ends the session mid-turn.
test('worker refuses to start when BATCH_SIZE / BULK_ROWS_PER_SEC is 60 s or more', async () => {
  const bad = startWorker({ BATCH_SIZE: '500', BULK_ROWS_PER_SEC: '5' });
  const code = await Promise.race([bad.exited, delay(10000, 'running', { ref: false })]);
  if (code === 'running') await kill(bad);
  assert.equal(code, 1, `worker must exit with code 1, got ${code}`);
  assert.match(bad.output(), /BATCH_SIZE \/ BULK_ROWS_PER_SEC must be under 60 s .*got 500 \/ 5/);
});

// Guards: worker-only settings are read only by the worker (src/config/worker-config.ts). A bad one must not
// stop the API.
test('a bad worker-only setting does not stop the API', async () => {
  const envs: Record<string, string>[] = [
    { BATCH_SIZE: '0', WORKER_SLOTS: '0', POLL_INTERVAL_MS: 'abc', MAX_ATTEMPTS: '0', MAX_JOB_ITEMS: '0' },
    { BATCH_SIZE: '500', BULK_ROWS_PER_SEC: '5' },
  ];
  for (const env of envs) {
    const started = await startApi(env);
    const r = await fetch(`${started.base}/health`);
    assert.equal(r.status, 200, `api with ${JSON.stringify(env)} must serve /health`);
    await kill(started.proc);
  }
});
