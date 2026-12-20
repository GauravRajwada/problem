import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool, PoolClient } from 'pg';
import { assertJobConsistent, createWorkspace, insertDeals, jobIdOf, prepareDatabase } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { killAll, Proc, startApi, startWorker, waitFor } from './helpers/procs';

const MAX_ATTEMPTS = 2;

let pool: Pool;
let api: Api;
let worker: Proc;

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi()).base);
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
