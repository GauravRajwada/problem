import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import { runMigrations } from '../scripts/migrate';
import { createWorkspace, prepareDatabase, TEST_DATABASE_URL } from './helpers/db';
import { Api, expectStatus } from './helpers/http';
import { killAll, startApi } from './helpers/procs';

let pool: Pool;
let api: Api;
let locker: Client;
const jobIds: number[] = [];

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi()).base);
  locker = new Client({ connectionString: TEST_DATABASE_URL });
  await locker.connect();
});

after(async () => {
  await killAll();
  await locker?.end();
  if (jobIds.length > 0) {
    await pool.query(
      `UPDATE jobs SET status = 'failed', remark = 'error: test cleanup', updated_at = now() WHERE id = ANY($1::bigint[])`,
      [jobIds],
    );
  }
  await pool?.end();
});

/**
 * An in_progress job with no worker: history rows are [seconds ago, processed], oldest first; the job's
 * counters and updated_at come from the last row. With `locked`, this test holds the job's advisory lock.
 */
async function healthOf(label: string, rows: [number, number][], locked = true): Promise<string> {
  const ws = await createWorkspace(pool, `health-${label}`);
  const [lastAgo, lastProcessed] = rows[rows.length - 1];
  const job = await pool.query<{ id: number; reference_id: string }>(
    `INSERT INTO jobs (workspace_id, idempotency_key, filter_stage_id, target_stage_id, status, total_items,
                       total_items_completed, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'in_progress', 50000, $5, 42, now() - make_interval(secs => $6),
             now() - make_interval(secs => $7))
     RETURNING id, reference_id`,
    [ws.id, randomUUID(), ws.stages[0], ws.stages[1], lastProcessed, rows[0][0] + 1, lastAgo],
  );
  const { id, reference_id } = job.rows[0];
  jobIds.push(id);
  for (const [ago, processed] of rows) {
    await pool.query(
      `INSERT INTO job_history (job_id, status, attempts, total_items, total_items_completed, total_items_skipped, created_at)
       VALUES ($1, 'in_progress', 1, 50000, $2, 0, now() - make_interval(secs => $3))`,
      [id, processed, ago],
    );
  }
  if (locked) await locker.query('SELECT pg_advisory_lock($1)', [id]);
  const r = await api.getJob(ws.ref, reference_id);
  expectStatus(r, 200, `GET /jobs/${reference_id}`);
  return r.body.health;
}

// LLD 6 rule 6, refined: selection rows (processed 0) do not count as the start of the rate once a batch
// has committed, and a rate over less than 10 s is not judged.
test('health: a newly started job is not slow; a job that stops moving is slow, then stuck', async () => {
  assert.equal(await healthOf('selected-3s', [[3, 0], [3, 0]]), 'progressing', 'selected 3 s ago, no batch yet');
  assert.equal(
    await healthOf('long-selection', [[8, 0], [8, 0], [1, 500]]),
    'progressing',
    'selection took 7 s, first batch 1 s ago',
  );
  assert.equal(
    await healthOf('healthy', [[20, 0], [20, 0], [19, 2000], [10, 20000], [0.5, 39000]]),
    'progressing',
    'running at about 2000 rows/s',
  );
  assert.equal(await healthOf('no-batch-15s', [[15, 0], [15, 0]]), 'slow', 'selected 15 s ago, no batch since');
  assert.equal(await healthOf('first-batch-12s', [[13, 0], [13, 0], [12, 500]]), 'slow', 'one batch, then 12 s idle');
  assert.equal(
    await healthOf('stopped-35s', [[50, 0], [50, 0], [49, 500], [35, 8000]]),
    'slow',
    'moved, then no commit for 35 s',
  );
  assert.equal(await healthOf('stuck', [[70, 0], [70, 0], [61, 500]]), 'stuck', 'no commit for 61 s');
  assert.equal(await healthOf('no-lock', [[3, 0], [3, 0]], false), 'waiting_for_worker', 'no worker holds the lock');
});

// Guards: the migrator's advisory lock uses the two-int keyspace. A job lock on id 727274 (a bigint key) must not
// block a migration, and the migrator's lock must not look like a job lock to health (objsubid 2, not 1).
test('a job lock on id 727274 does not block migrate, and the migrate lock is not a job lock', async () => {
  await locker.query('SELECT pg_advisory_lock(727274::bigint)');
  try {
    const run = runMigrations(TEST_DATABASE_URL);
    const r = await Promise.race([run.then(() => 'done'), delay(5000, 'blocked', { ref: false })]);
    assert.equal(r, 'done', 'runMigrations must not wait for a job lock');
  } finally {
    await locker.query('SELECT pg_advisory_unlock(727274::bigint)');
  }
  const holder = new Client({ connectionString: TEST_DATABASE_URL });
  await holder.connect();
  try {
    await holder.query('SELECT pg_advisory_lock(727274, 1)');
    const asJob = await pool.query(
      `SELECT count(*)::int AS n FROM pg_locks
       WHERE locktype = 'advisory' AND granted AND objsubid = 1
         AND classid = (727274::bigint >> 32)::oid AND objid = (727274::bigint & 4294967295)::oid`,
    );
    assert.equal(asJob.rows[0].n, 0, 'the migrate lock must not match job 727274 in the health query');
  } finally {
    await holder.end();
  }
});
