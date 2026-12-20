import { PoolClient } from 'pg';

/**
 * Updates one job and writes its job_history row in the same statement (LLD 3.3).
 * `set` may reference params from $2 on; $1 is the job id. updated_by is always NULL (worker).
 * Returns the new status and attempts, or null when no row matched `extraWhere`.
 */
export async function updateJob(
  client: PoolClient,
  jobId: number,
  set: string,
  params: unknown[] = [],
  extraWhere = '',
): Promise<{ status: string; attempts: number } | null> {
  const res = await client.query(
    `WITH j AS (
       UPDATE jobs SET ${set}, updated_by = NULL, updated_at = now()
       WHERE id = $1 ${extraWhere}
       RETURNING id, status, attempts, total_items, total_items_completed, total_items_skipped
     )
     INSERT INTO job_history (job_id, status, attempts, total_items, total_items_completed, total_items_skipped, created_by)
     SELECT id, status, attempts, total_items, total_items_completed, total_items_skipped, NULL FROM j
     RETURNING status, attempts`,
    [jobId, ...params],
  );
  return res.rows[0] ?? null;
}

export async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // connection is broken; the caller destroys it
  }
}
