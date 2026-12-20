import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool, PoolClient } from 'pg';
import { assertJobConsistent, createWorkspace, insertDeals, jobIdOf, prepareDatabase } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { killAll, Proc, startApi, startWorker, waitFor } from './helpers/procs';

const MAX_ATTEMPTS = 2;
const STUCK_AFTER_SEC = 5;

let pool: Pool;
let api: Api;
let worker: Proc;

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi({ STUCK_AFTER_SEC: String(STUCK_AFTER_SEC) })).base);
  worker = startWorker({
    WORKER_SLOTS: '1',
    LOCK_TIMEOUT_MS: '200',
    LOCK_RETRY_DELAY_MS: '50',
    MAX_ATTEMPTS: String(MAX_ATTEMPTS),
  });
});

after(async () => {
  await killAll();
  await pool?.end();
});

function claimsOf(jobId: number): number {
  return worker
    .output()
    .split('\n')
    .filter((l) => l.includes('"event":"claim"') && l.includes(`"job_id":${jobId},`)).length;
}

// Guards: the cap on lock conflicts in a row (scheduler runSlice). A row lock held outside the worker must not
// hold the only slot: the turn ends, another workspace's job runs meanwhile, and the waiting turns do not add
// up to attempts_exceeded. The held job completes once the lock is gone.
test('a deal locked elsewhere does not hold the slot: other job runs, held job completes after release', async () => {
  const a = await createWorkspace(pool, 'lock-wait-a');
  const b = await createWorkspace(pool, 'lock-wait-b');
  const aIds = await insertDeals(pool, a, a.stages[0], 120);
  await insertDeals(pool, b, b.stages[0], 120);

  // FOR NO KEY UPDATE blocks the batch's deal lock but not the selection's foreign-key KEY SHARE lock.
  const holder: PoolClient = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM opportunities WHERE id = $1 FOR NO KEY UPDATE', [aIds[0]]);

    const subA = await api.submitJob(a.ref, { stage_id: a.stages[0] }, a.stages[2]);
    expectStatus(subA, 202, 'submit A');
    const jobA = await jobIdOf(pool, subA.body.reference_id);
    await waitFor('job A lock conflict', async () => (worker.output().includes(`"event":"batch_lock_retry","slot":0,"job_id":${jobA},`) ? true : undefined), 20000, 50, [worker]);

    const subB = await api.submitJob(b.ref, { stage_id: b.stages[0] }, b.stages[2]);
    expectStatus(subB, 202, 'submit B');
    const doneB = await waitForJob(api, b.ref, subB.body.reference_id, 'completed while A is blocked', (j) => j.status === 'completed' || j.status === 'failed', 20000, [worker]);
    assert.equal(doneB.status, 'completed');

    // More waiting turns than MAX_ATTEMPTS while the lock is held.
    await waitFor('job A claimed more than MAX_ATTEMPTS times', async () => (claimsOf(jobA) > MAX_ATTEMPTS + 1 ? true : undefined), 30000, 100, [worker]);
    const blocked = await api.getJob(a.ref, subA.body.reference_id);
    assert.equal(blocked.body.status, 'in_progress', `job A must still run, got ${blocked.body.status} ${blocked.body.remark ?? ''}`);
    assert.equal(blocked.body.total_items_completed, 0);

    await holder.query('ROLLBACK');
    const doneA = await waitForJob(api, a.ref, subA.body.reference_id, 'completed after release', (j) => j.status === 'completed' || j.status === 'failed', 30000, [worker]);
    assert.equal(doneA.status, 'completed', `job A must complete, got ${doneA.status} ${doneA.remark ?? ''}`);
    const c = await assertJobConsistent(pool, jobA, assert);
    assert.equal(c.completed, aIds.length);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
});

// Guards: `stuck` is judged from committed progress in job_history (job-health.ts), not from jobs.updated_at.
// Each lock-wait turn writes jobs (claim, give-away) about every second here; those writes must not keep a
// blocked job out of `stuck`.
test('a job blocked by a row lock shows stuck after STUCK_AFTER_SEC, and completes after release', async () => {
  const ws = await createWorkspace(pool, 'stuck-lock');
  const ids = await insertDeals(pool, ws, ws.stages[0], 120);
  const last = ids[ids.length - 1];

  const holder: PoolClient = await pool.connect();
  try {
    // NO KEY UPDATE lets the selection insert its items; once it has committed, the lock becomes FOR UPDATE.
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM opportunities WHERE id = $1 FOR NO KEY UPDATE', [last]);
    const sub = await api.submitJob(ws.ref, { stage_id: ws.stages[0] }, ws.stages[2]);
    expectStatus(sub, 202, 'submit');
    const jobId = await jobIdOf(pool, sub.body.reference_id);
    await waitFor('selection committed', async () => {
      const r = await pool.query<{ total_items: number | null }>('SELECT total_items FROM jobs WHERE id = $1', [jobId]);
      return r.rows[0].total_items !== null ? true : undefined;
    }, 20000, 50, [worker]);
    await holder.query('SELECT id FROM opportunities WHERE id = $1 FOR UPDATE', [last]);

    await waitFor('lock conflict', async () => (worker.output().includes(`"event":"batch_lock_retry","slot":0,"job_id":${jobId},`) ? true : undefined), 20000, 50, [worker]);
    const blockedAt = Date.now();
    const blocked = await api.getJob(ws.ref, sub.body.reference_id);
    assert.equal(blocked.body.total_items_completed, 100, 'the first batch committed, the second is blocked');

    const stuckAt = await waitFor('health stuck while the lock is held', async () => {
      const r = await api.getJob(ws.ref, sub.body.reference_id);
      return r.body.health === 'stuck' ? Date.now() : undefined;
    }, (STUCK_AFTER_SEC + 10) * 1000, 100, [worker]);
    assert.ok(stuckAt - blockedAt >= (STUCK_AFTER_SEC - 1) * 1000, `stuck after ${stuckAt - blockedAt} ms, before STUCK_AFTER_SEC`);

    await holder.query('ROLLBACK');
    const done = await waitForJob(api, ws.ref, sub.body.reference_id, 'completed after release', (j) => j.status === 'completed' || j.status === 'failed', 30000, [worker]);
    assert.equal(done.status, 'completed', `job must complete, got ${done.status} ${done.remark ?? ''}`);
    const c = await assertJobConsistent(pool, jobId, assert);
    assert.equal(c.completed, ids.length);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
});

// Guards: lock_timeout in the selection (selection.ts) and its give-away (scheduler). A FOR UPDATE taken before
// submit blocks the selection's foreign-key KEY SHARE lock; it must not hold the only slot or use up attempts.
test('a deal locked FOR UPDATE before submit does not hold the slot during selection', async () => {
  const a = await createWorkspace(pool, 'select-lock-a');
  const b = await createWorkspace(pool, 'select-lock-b');
  const aIds = await insertDeals(pool, a, a.stages[0], 120);
  await insertDeals(pool, b, b.stages[0], 120);

  const holder: PoolClient = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM opportunities WHERE id = $1 FOR UPDATE', [aIds[50]]);

    const subA = await api.submitJob(a.ref, { stage_id: a.stages[0] }, a.stages[2]);
    expectStatus(subA, 202, 'submit A');
    const jobA = await jobIdOf(pool, subA.body.reference_id);
    await waitFor('job A claimed', async () => (claimsOf(jobA) > 0 ? true : undefined), 20000, 50, [worker]);

    const subB = await api.submitJob(b.ref, { stage_id: b.stages[0] }, b.stages[2]);
    expectStatus(subB, 202, 'submit B');
    const doneB = await waitForJob(api, b.ref, subB.body.reference_id, 'completed while A waits', (j) => j.status === 'completed' || j.status === 'failed', 20000, [worker]);
    assert.equal(doneB.status, 'completed');

    await waitFor('job A claimed more than MAX_ATTEMPTS times', async () => (claimsOf(jobA) > MAX_ATTEMPTS + 1 ? true : undefined), 30000, 100, [worker]);
    const waiting = await api.getJob(a.ref, subA.body.reference_id);
    assert.equal(waiting.body.status, 'created', `job A must still wait, got ${waiting.body.status} ${waiting.body.remark ?? ''}`);
    assert.equal(waiting.body.total_items, null, 'nothing selected while the lock is held');

    await holder.query('ROLLBACK');
    const doneA = await waitForJob(api, a.ref, subA.body.reference_id, 'completed after release', (j) => j.status === 'completed' || j.status === 'failed', 30000, [worker]);
    assert.equal(doneA.status, 'completed', `job A must complete, got ${doneA.status} ${doneA.remark ?? ''}`);
    const c = await assertJobConsistent(pool, jobA, assert);
    assert.equal(c.completed, aIds.length);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }
});
