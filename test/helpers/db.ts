import { randomUUID } from 'node:crypto';
import { Client, Pool, types } from 'pg';
import { runMigrations } from '../../scripts/migrate';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/bulk_test';

// Worker modules imported in-process read DATABASE_URL from config at load time.
process.env.DATABASE_URL = TEST_DATABASE_URL;

types.setTypeParser(20, (v) => Number(v));

export interface Workspace {
  id: number;
  ref: string;
  stages: number[]; // stage ids in sort_order 1..12; stages[0] is the first stage
}

let prepared = false;

/** Creates the test database if missing, migrates it, and fails jobs left active by earlier runs. */
export async function prepareDatabase(): Promise<Pool> {
  if (!prepared) {
    const url = new URL(TEST_DATABASE_URL);
    const dbName = decodeURIComponent(url.pathname.slice(1));
    url.pathname = '/postgres';
    const admin = new Client({ connectionString: url.toString() });
    await admin.connect();
    try {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
      if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
    } finally {
      await admin.end();
    }
    await runMigrations(TEST_DATABASE_URL);
    prepared = true;
  }
  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 10 });
  // Workers claim jobs of any workspace; leftovers from earlier files or runs would steal slots.
  await pool.query(
    `UPDATE jobs SET status = 'failed', remark = 'error: test cleanup', updated_at = now()
     WHERE status IN ('created', 'in_progress')`,
  );
  return pool;
}

export async function createWorkspace(pool: Pool, label: string): Promise<Workspace> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ws = await client.query<{ id: number; reference_id: string }>(
      'INSERT INTO workspaces (name) VALUES ($1) RETURNING id, reference_id',
      [`test-${label}-${randomUUID()}`],
    );
    const id = ws.rows[0].id;
    await client.query(
      `INSERT INTO stages (workspace_id, name, sort_order)
       SELECT $1, 'Stage ' || g, g FROM generate_series(1, 12) g`,
      [id],
    );
    const stages = await client.query<{ id: number }>(
      'SELECT id FROM stages WHERE workspace_id = $1 ORDER BY sort_order',
      [id],
    );
    await client.query('COMMIT');
    return { id, ref: ws.rows[0].reference_id, stages: stages.rows.map((r) => r.id) };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/** Inserts n deals in one stage, with their create history rows. Returns their ids in id order. */
export async function insertDeals(
  pool: Pool,
  ws: Workspace,
  stageId: number,
  n: number,
  opts: { createdBy?: number; value?: string; status?: string } = {},
): Promise<number[]> {
  const res = await pool.query<{ id: number }>(
    `WITH d AS (
       INSERT INTO opportunities (workspace_id, stage_id, name, value, status, created_by, updated_by, created_at, updated_at)
       SELECT $1, $2, 'deal ' || g, $4::numeric, $5, $6, $6, now() - interval '1 minute', now() - interval '1 minute'
       FROM generate_series(1, $3::int) g
       RETURNING id, stage_id, status, created_by
     ), h AS (
       INSERT INTO opportunity_history (opportunity_id, stage_id, status, created_by)
       SELECT id, stage_id, status, created_by FROM d
     )
     SELECT id FROM d ORDER BY id`,
    [ws.id, stageId, n, opts.value ?? '1000.00', opts.status ?? 'open', opts.createdBy ?? 7],
  );
  return res.rows.map((r) => r.id);
}

export async function jobIdOf(pool: Pool, referenceId: string): Promise<number> {
  const res = await pool.query<{ id: number }>('SELECT id FROM jobs WHERE reference_id = $1', [referenceId]);
  if (res.rowCount !== 1) throw new Error(`job ${referenceId} not found in jobs table`);
  return res.rows[0].id;
}

export async function scalar<T = number>(pool: Pool, sql: string, params: unknown[] = []): Promise<T> {
  const res = await pool.query(sql, params);
  return Object.values(res.rows[0])[0] as T;
}

/**
 * Checks the resume/collision invariants of one finished job and returns the item counts.
 * - every item final; counters equal item counts and add up to total_items = count(job_items)
 * - exactly one history row per completed item, none for skipped items
 * - every completed item's deal is in the target stage
 */
export async function assertJobConsistent(
  pool: Pool,
  jobId: number,
  assert: typeof import('node:assert/strict'),
): Promise<{ completed: number; skipped: number; total: number }> {
  const job = (
    await pool.query(
      'SELECT status, total_items, total_items_completed, total_items_skipped, target_stage_id FROM jobs WHERE id = $1',
      [jobId],
    )
  ).rows[0];
  const counts = (
    await pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'completed')::int AS completed,
              count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
              count(*) FILTER (WHERE status = 'pending')::int AS pending
       FROM job_items WHERE job_id = $1`,
      [jobId],
    )
  ).rows[0];
  assert.equal(job.status, 'completed', 'job status');
  assert.equal(counts.pending, 0, 'no job_items row may stay pending');
  assert.equal(job.total_items, counts.total, 'total_items = count(job_items)');
  assert.equal(job.total_items_completed, counts.completed, 'total_items_completed = completed items');
  assert.equal(job.total_items_skipped, counts.skipped, 'total_items_skipped = skipped items');
  assert.equal(
    job.total_items_completed + job.total_items_skipped,
    job.total_items,
    'completed + skipped = total_items',
  );

  const dupHistory = await scalar(
    pool,
    `SELECT count(*)::int FROM (
       SELECT opportunity_id FROM opportunity_history WHERE job_id = $1
       GROUP BY opportunity_id HAVING count(*) > 1) x`,
    [jobId],
  );
  assert.equal(dupHistory, 0, 'no deal may have two history rows for one job');
  const historyRows = await scalar(pool, 'SELECT count(*)::int FROM opportunity_history WHERE job_id = $1', [jobId]);
  assert.equal(historyRows, counts.completed, 'one history row per completed item');
  const completedWithHistory = await scalar(
    pool,
    `SELECT count(*)::int FROM job_items ji
     JOIN opportunity_history h ON h.job_id = ji.job_id AND h.opportunity_id = ji.opportunity_id
     WHERE ji.job_id = $1 AND ji.status = 'completed'`,
    [jobId],
  );
  assert.equal(completedWithHistory, counts.completed, 'every completed item has its history row');
  const skippedWithHistory = await scalar(
    pool,
    `SELECT count(*)::int FROM job_items ji
     JOIN opportunity_history h ON h.job_id = ji.job_id AND h.opportunity_id = ji.opportunity_id
     WHERE ji.job_id = $1 AND ji.status = 'skipped'`,
    [jobId],
  );
  assert.equal(skippedWithHistory, 0, 'skipped items have no history row for this job');
  const completedNotInTarget = await scalar(
    pool,
    `SELECT count(*)::int FROM job_items ji JOIN opportunities o ON o.id = ji.opportunity_id
     WHERE ji.job_id = $1 AND ji.status = 'completed' AND o.stage_id <> $2`,
    [jobId, job.target_stage_id],
  );
  assert.equal(completedNotInTarget, 0, "every completed item's deal is in the target stage");
  return { completed: counts.completed, skipped: counts.skipped, total: counts.total };
}
