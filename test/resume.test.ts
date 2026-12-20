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

// Guards: a committed batch is progress and resets jobs.attempts, so crashes that each come after
// progress never add up to attempts_exceeded. SLICE_BATCHES is large so no clean slice end resets it.
test('SIGKILL more than MAX_ATTEMPTS times, each after a committed batch: the job still completes', async (t) => {
  const MAX_ATTEMPTS = 2;
  const KILLS = MAX_ATTEMPTS + 2;
  const env = { ...WORKER_ENV, BATCH_SIZE: '50', BULK_ROWS_PER_SEC: '200', SLICE_BATCHES: '1000', MAX_ATTEMPTS: String(MAX_ATTEMPTS) };
  const ws = await createWorkspace(pool, 'resume-kills');
  const from = ws.stages[0];
  const target = ws.stages[3];
  await insertDeals(pool, ws, from, DEALS);
  const sub = await api.submitJob(ws.ref, { stage_id: from }, target);
  expectStatus(sub, 202, 'submit');
  const ref = sub.body.reference_id;
  const jobId = await jobIdOf(pool, ref);

  let before = 0;
  for (let k = 1; k <= KILLS; k++) {
    const w = startWorker(env);
    const seen = await waitForJob(
      api, ws.ref, ref, `a committed batch after start ${k}`,
      (j) => j.status !== 'in_progress' && j.status !== 'created' ? true : j.total_items_completed > before,
      30000, [w],
    );
    await kill(w, 'SIGKILL');
    assert.equal(seen.status, 'in_progress', `run ${k}: job must still be running, got ${seen.status} ${seen.remark ?? ''}`);
    assert.ok(seen.total_items_completed < DEALS, `run ${k}: job finished before the kill; lower BULK_ROWS_PER_SEC`);
    const idle = await waitForJob(api, ws.ref, ref, 'lock released', (j) => j.health === 'waiting_for_worker', 10000);
    t.diagnostic(`kill ${k}: committed ${idle.total_items_completed} (was ${before})`);
    before = idle.total_items_completed;
  }

  const last = startWorker({ ...env, BULK_ROWS_PER_SEC: '0' });
  const done = await waitForJob(api, ws.ref, ref, 'completed', (j) => j.status === 'completed' || j.status === 'failed', 60000, [last]);
  await kill(last);
  assert.equal(done.status, 'completed', `job must complete, got ${done.status} ${done.remark ?? ''}`);
  const c = await assertJobConsistent(pool, jobId, assert);
  assert.equal(c.completed, DEALS);
  const claims = await scalar(pool, `SELECT count(*)::int FROM job_history WHERE job_id = $1 AND attempts = 1`, [jobId]);
  assert.ok(claims >= KILLS + 1, `every run claimed the job, got ${claims} claims`);
});

// Guards: the job's advisory lock (scheduler claim). Two worker processes with 3 slots each and short slices
// on one job: the job rotates between slots, but at most one session holds its lock at any time, health
// shows 'progressing' while it runs, and the result is exact.
test('two workers with several slots on one job: one lock holder at a time, health progressing', async () => {
  const total = 2000;
  const env = { WORKER_SLOTS: '3', BATCH_SIZE: '50', BULK_ROWS_PER_SEC: '500', SLICE_BATCHES: '2', POLL_INTERVAL_MS: '100' };
  const ws = await createWorkspace(pool, 'lock-one-holder');
  await insertDeals(pool, ws, ws.stages[0], total);
  const sub = await api.submitJob(ws.ref, { stage_id: ws.stages[0] }, ws.stages[3]);
  expectStatus(sub, 202, 'submit');
  const ref = sub.body.reference_id;
  const jobId = await jobIdOf(pool, ref);

  const workers = [startWorker(env), startWorker(env)];
  const healths = new Set<string>();
  let maxHolders = 0;
  let finished = false;
  const sampler = (async () => {
    while (!finished) {
      const holders = await scalar(
        pool,
        `SELECT count(*)::int FROM pg_locks
         WHERE locktype = 'advisory' AND granted AND objsubid = 1
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND classid = ($1::bigint >> 32)::oid AND objid = ($1::bigint & 4294967295)::oid`,
        [jobId],
      );
      maxHolders = Math.max(maxHolders, holders);
      await sleep(10);
    }
  })();
  let done: any;
  try {
    done = await waitForJob(
      api, ws.ref, ref, 'finished',
      (j) => {
        healths.add(j.health);
        return j.status === 'completed' || j.status === 'failed';
      },
      60000, workers,
    );
  } finally {
    finished = true;
    await sampler;
    await Promise.all(workers.map((w) => kill(w)));
  }
  assert.equal(done.status, 'completed', `job must complete, got ${done.status} ${done.remark ?? ''}`);
  assert.equal(maxHolders, 1, `exactly one lock holder at a time, max seen ${maxHolders}`);
  assert.ok(healths.has('progressing'), `health must show 'progressing' during the run, saw ${[...healths]}`);
  const claims = workers
    .flatMap((w) => w.output().split('\n'))
    .filter((l) => l.includes('"event":"claim"') && l.includes(`"job_id":${jobId},`)).length;
  assert.ok(claims >= 2, `the job must rotate between slots (claims=${claims})`);
  const c = await assertJobConsistent(pool, jobId, assert);
  assert.equal(c.completed, total);
});
