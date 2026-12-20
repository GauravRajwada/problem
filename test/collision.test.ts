import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool, PoolClient } from 'pg';
import { processBatch } from '../src/worker/batch';
import { runSelection } from '../src/worker/selection';
import { assertJobConsistent, createWorkspace, insertDeals, jobIdOf, prepareDatabase, scalar, Workspace } from './helpers/db';
import { Api, expectStatus } from './helpers/http';
import { killAll, startApi, waitFor } from './helpers/procs';

// No worker process runs in this file: the tests drive selection and batches directly.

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

interface JobRow {
  id: number;
  target_stage_id: number;
  created_by: number;
}

async function submitAndSelect(ws: Workspace, from: number, target: number): Promise<{ ref: string; job: JobRow }> {
  const sub = await api.submitJob(ws.ref, { stage_id: from }, target);
  expectStatus(sub, 202, 'submit');
  const id = await jobIdOf(pool, sub.body.reference_id);
  const client = await pool.connect();
  try {
    assert.equal(await runSelection(client, id, 50000, 2000), 'selected');
  } finally {
    client.release();
  }
  const job = (await pool.query<JobRow>('SELECT id, target_stage_id, created_by FROM jobs WHERE id = $1', [id])).rows[0];
  return { ref: sub.body.reference_id, job };
}

const RETRYABLE = new Set(['55P03', '40P01']); // lock_not_available, deadlock_detected (LLD 5.4: retry the batch)

async function runBatchesUntilDone(client: PoolClient, job: JobRow, batchSize: number): Promise<number> {
  let batches = 0;
  for (let i = 0; i < 10000; i++) {
    try {
      const r = await processBatch(client, job, batchSize, 5000);
      batches++;
      if (r.done) return batches;
    } catch (err) {
      if (!RETRYABLE.has((err as { code?: string }).code ?? '')) throw err;
    }
  }
  throw new Error('processBatch never reported done');
}

async function finish(job: JobRow): Promise<void> {
  const client = await pool.connect();
  try {
    await runBatchesUntilDone(client, job, 50);
  } finally {
    client.release();
  }
}

// Guards: the 'pending' check in the batch (select and update) plus counting RETURNING rows.
// processBatch takes no advisory lock, so two connections really do race on the same job.
test('two workers on one job at once: counters exact, no double history', async () => {
  const ws = await createWorkspace(pool, 'collision-two-workers');
  const total = 1500;
  await insertDeals(pool, ws, ws.stages[0], total);
  const { job } = await submitAndSelect(ws, ws.stages[0], ws.stages[2]);

  const a = await pool.connect();
  const b = await pool.connect();
  try {
    const [na, nb] = await Promise.all([runBatchesUntilDone(a, job, 50), runBatchesUntilDone(b, job, 50)]);
    assert.ok(na > 1 && nb > 1, `both workers must have run batches (a=${na}, b=${nb})`);
  } finally {
    a.release();
    b.release();
  }

  const c = await assertJobConsistent(pool, job.id, assert);
  assert.equal(c.total, total);
  assert.equal(c.completed + c.skipped, total);
  const perDeal = await scalar(
    pool,
    `SELECT coalesce(max(n), 0)::int FROM (
       SELECT count(*) AS n FROM opportunity_history WHERE job_id = $1 GROUP BY opportunity_id) x`,
    [job.id],
  );
  assert.equal(perDeal, 1, 'at most one history row per deal for this job');
});

// Guards: the from_stage_id check under the deal row lock: the person's later choice wins.
test('manual move after selection: item skipped with stage_changed, person stage kept', async () => {
  const ws = await createWorkspace(pool, 'collision-manual');
  const [from, other, target] = [ws.stages[0], ws.stages[1], ws.stages[2]];
  const ids = await insertDeals(pool, ws, from, 20);
  const { ref, job } = await submitAndSelect(ws, from, target);
  const moved = ids[7];

  expectStatus(await api.moveDeal(ws.ref, moved, other), 200, 'manual move');
  await finish(job);

  const item = (
    await pool.query('SELECT status, remark FROM job_items WHERE job_id = $1 AND opportunity_id = $2', [job.id, moved])
  ).rows[0];
  assert.equal(item.status, 'skipped');
  assert.equal(item.remark, `stage_changed: expected ${from}, found ${other}`);
  assert.equal(await scalar(pool, 'SELECT stage_id FROM opportunities WHERE id = $1', [moved]), other);

  const c = await assertJobConsistent(pool, job.id, assert);
  assert.deepEqual([c.completed, c.skipped], [19, 1]);

  const skipped = await api.allItems(ws.ref, ref, 'skipped');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].opportunity_id, moved);
  assert.equal(skipped[0].remark, `stage_changed: expected ${from}, found ${other}`);
  const detail = await api.getJob(ws.ref, ref);
  assert.equal(detail.body.health, 'done');
  assert.equal(detail.body.total_items_skipped, 1);
});

// Guards: the already-in-target branch: no second move, no job history row.
test('person moves a selected deal into the target first: item skipped already_in_target', async () => {
  const ws = await createWorkspace(pool, 'collision-target');
  const [from, target] = [ws.stages[0], ws.stages[2]];
  const ids = await insertDeals(pool, ws, from, 20);
  const { job } = await submitAndSelect(ws, from, target);
  const moved = ids[3];

  expectStatus(await api.moveDeal(ws.ref, moved, target), 200, 'manual move into target');
  await finish(job);

  const item = (
    await pool.query('SELECT status, remark FROM job_items WHERE job_id = $1 AND opportunity_id = $2', [job.id, moved])
  ).rows[0];
  assert.equal(item.status, 'skipped');
  assert.equal(item.remark, 'already_in_target');
  assert.equal(
    await scalar(pool, 'SELECT count(*)::int FROM opportunity_history WHERE opportunity_id = $1 AND job_id IS NOT NULL', [moved]),
    0,
    'the job wrote no history for a deal the person moved',
  );
  assert.equal(
    await scalar(pool, 'SELECT count(*)::int FROM opportunity_history WHERE opportunity_id = $1 AND job_id IS NULL', [moved]),
    2,
    'create row + the manual move row',
  );
  const c = await assertJobConsistent(pool, job.id, assert);
  assert.deepEqual([c.completed, c.skipped], [19, 1]);
});

// Guards: PUT /opportunities/{id}/stage locks with FOR NO KEY UPDATE, which does not conflict with the
// key-share lock the job_items foreign key holds during an open selection. FOR UPDATE would block here.
test('manual move while a selection transaction is open returns without waiting', async () => {
  const ws = await createWorkspace(pool, 'collision-open-selection');
  const [from, other, target] = [ws.stages[0], ws.stages[1], ws.stages[2]];
  const ids = await insertDeals(pool, ws, from, 50);
  const sub = await api.submitJob(ws.ref, { stage_id: from }, target);
  expectStatus(sub, 202, 'submit');
  const jobId = await jobIdOf(pool, sub.body.reference_id);

  const sel = await pool.connect();
  try {
    await sel.query('BEGIN');
    const inserted = await sel.query(
      `INSERT INTO job_items (job_id, opportunity_id, from_stage_id)
       SELECT $1, o.id, o.stage_id FROM opportunities o
       WHERE o.workspace_id = $2 AND o.stage_id = $3 ORDER BY o.id`,
      [jobId, ws.id, from],
    );
    assert.equal(inserted.rowCount, 50);
    const held = await scalar(
      pool,
      `SELECT count(*)::int FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
       WHERE c.relname = 'opportunities' AND l.pid = $1 AND l.granted`,
      [(await sel.query('SELECT pg_backend_pid() AS pid')).rows[0].pid],
    );
    assert.ok(held > 0, 'the open selection holds a lock on opportunities');

    const r = await api.moveDeal(ws.ref, ids[10], other, 99, 5000).catch((err: Error) => {
      throw new Error(`PUT did not return while the selection was open (blocked?): ${err.message}`);
    });
    expectStatus(r, 200, 'manual move during open selection');
    assert.ok(r.ms < 1000, `PUT took ${Math.round(r.ms)} ms; it must not wait for the selection to commit`);
    assert.equal(r.body.stage_id, other);
  } finally {
    await sel.query('ROLLBACK').catch(() => undefined);
    sel.release();
  }
});

// Guards: FOR UPDATE on the batch's pending-item read. While another batch of the same job holds its items
// (open transaction), a second batch waits for them, then skips them and takes the next pending items.
// Without the item lock it would read the same items, wait on their deals, and commit an empty batch.
test('second batch waits for the items an open batch holds, then takes the next ones', async () => {
  const ws = await createWorkspace(pool, 'collision-item-lock');
  const [from, target] = [ws.stages[0], ws.stages[2]];
  await insertDeals(pool, ws, from, 100);
  const { job } = await submitAndSelect(ws, from, target);

  const x = await pool.connect();
  const b = await pool.connect();
  try {
    // An in-flight batch on x: the same steps as processBatch, not committed yet.
    await x.query('BEGIN');
    const held = await x.query<{ id: number; opportunity_id: number }>(
      `SELECT id, opportunity_id FROM job_items WHERE job_id = $1 AND status = 'pending'
       ORDER BY opportunity_id LIMIT 50 FOR UPDATE`,
      [job.id],
    );
    const dealIds = held.rows.map((r) => r.opportunity_id);
    await x.query('SELECT id FROM opportunities WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE', [dealIds]);
    await x.query('UPDATE opportunities SET stage_id = $1, updated_by = $2, updated_at = now() WHERE id = ANY($3::bigint[])', [
      target, job.created_by, dealIds,
    ]);
    await x.query(
      `INSERT INTO opportunity_history (opportunity_id, stage_id, status, job_id, created_by)
       SELECT id, $1, 'open', $2, $3 FROM unnest($4::bigint[]) AS id`,
      [target, job.id, job.created_by, dealIds],
    );
    await x.query(`UPDATE job_items SET status = 'completed', updated_at = now() WHERE id = ANY($1::bigint[])`, [
      held.rows.map((r) => r.id),
    ]);
    await x.query('UPDATE jobs SET total_items_completed = total_items_completed + $2 WHERE id = $1', [job.id, dealIds.length]);

    const bPid = (await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const second = processBatch(b, job, 50, 10000);
    await waitFor('second batch to wait on a lock', async () =>
      (await scalar(pool, `SELECT count(*)::int FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'`, [bPid])) === 1
        ? true
        : undefined,
    10000, 20);
    await x.query('COMMIT');
    const r = await second;
    assert.deepEqual(r, { completed: 50, skipped: 0, done: false }, 'the second batch must take the next 50 items');
  } finally {
    await x.query('ROLLBACK').catch(() => undefined);
    x.release();
    b.release();
  }
  await finish(job);
  const c = await assertJobConsistent(pool, job.id, assert);
  assert.deepEqual([c.completed, c.skipped], [100, 0]);
});

// Guards: the batch turns seq scans off for the item update only and then restores the value in force before,
// so a session or database that runs with enable_seqscan = off keeps it for the job counter update.
test('batch restores the previous enable_seqscan after the item update', async () => {
  const ws = await createWorkspace(pool, 'collision-seqscan');
  await insertDeals(pool, ws, ws.stages[0], 10);
  const { job } = await submitAndSelect(ws, ws.stages[0], ws.stages[2]);

  const client = await pool.connect();
  const seen: string[] = [];
  const spy = new Proxy(client, {
    get(target, prop) {
      if (prop !== 'query') return Reflect.get(target, prop);
      return async (sql: string, params?: unknown[]) => {
        if (typeof sql === 'string' && sql.includes('UPDATE jobs')) {
          seen.push((await target.query('SHOW enable_seqscan')).rows[0].enable_seqscan);
        }
        return target.query(sql, params);
      };
    },
  });
  try {
    await client.query('SET enable_seqscan = off');
    const r = await processBatch(spy, job, 50, 5000);
    assert.equal(r.completed, 10);
    assert.deepEqual(seen, ['off'], 'enable_seqscan during the job counter update');
  } finally {
    await client.query('RESET enable_seqscan');
    client.release();
  }
  await finish(job);
  await assertJobConsistent(pool, job.id, assert);
});
