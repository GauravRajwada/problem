import { Pool } from 'pg';
import { apiConfig } from '../config/api-config';

export type JobHealth = 'done' | 'failed' | 'queued' | 'waiting_for_worker' | 'stuck' | 'slow' | 'progressing';

const LOCK_HELD_SQL = `
  SELECT EXISTS (
    SELECT 1 FROM pg_locks
    WHERE locktype = 'advisory'
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid  = ($1::bigint >> 32)::oid
      AND objid    = ($1::bigint & 4294967295)::oid
      AND objsubid = 1
      AND granted
  ) AS held`;

// Base row for the recent rate. Rows with processed = 0 are the selection rows (their time includes the
// selection), so they are used only while no batch has committed: newest batch row at least the window
// old, else the first batch row, else the oldest in_progress row.
const RATE_BASE_SQL = `
  SELECT processed, extract(epoch FROM now() - created_at)::float8 AS secs
  FROM (
    (SELECT total_items_completed + total_items_skipped AS processed, created_at, 1 AS pref
     FROM job_history
     WHERE job_id = $1 AND status = 'in_progress' AND total_items_completed + total_items_skipped > 0
       AND created_at <= now() - make_interval(secs => $2)
     ORDER BY created_at DESC, id DESC LIMIT 1)
    UNION ALL
    (SELECT total_items_completed + total_items_skipped, created_at, 2
     FROM job_history
     WHERE job_id = $1 AND status = 'in_progress' AND total_items_completed + total_items_skipped > 0
     ORDER BY id LIMIT 1)
    UNION ALL
    (SELECT total_items_completed + total_items_skipped, created_at, 3
     FROM job_history
     WHERE job_id = $1 AND status = 'in_progress'
     ORDER BY id LIMIT 1)
  ) base
  ORDER BY pref LIMIT 1`;

// Seconds since the processed count reached its current value: the first in_progress row after the newest row
// with another count (the selection row while no batch has committed). Claims and give-aways keep the count, so
// they do not reset it. No row: a batch committed after the jobs row was read, so the job just progressed.
// Both bounds are row comparisons so the scan starts and stops on job_history_job_id_id (job_id, id).
const IDLE_SQL = `
  SELECT extract(epoch FROM now() - created_at)::float8 AS secs
  FROM job_history
  WHERE (job_id, id) > ($1, COALESCE((SELECT id FROM job_history
                                      WHERE job_id = $1 AND total_items_completed + total_items_skipped <> $2
                                      ORDER BY id DESC LIMIT 1), 0))
    AND (job_id, id) <= ($1, 9223372036854775807)
    AND status = 'in_progress'
  ORDER BY job_id, id LIMIT 1`;

// A rate over a shorter span is noise (one batch more or less), so it is not judged yet.
const MIN_RATE_SPAN_SEC = Math.min(10, apiConfig.rateWindowSec);

export interface HealthInput {
  id: number;
  status: string;
  total_items_completed: number;
  total_items_skipped: number;
}

/** LLD section 6: first matching rule wins. */
export async function jobHealth(pool: Pool, job: HealthInput): Promise<JobHealth> {
  if (job.status === 'completed') return 'done';
  if (job.status === 'failed') return 'failed';
  if (job.status === 'created') return 'queued';

  const lock = await pool.query<{ held: boolean }>(LOCK_HELD_SQL, [job.id]);
  if (!lock.rows[0].held) return 'waiting_for_worker';
  const processedNow = job.total_items_completed + job.total_items_skipped;
  const idle = await pool.query<{ secs: number }>(IDLE_SQL, [job.id, processedNow]);
  if (idle.rows.length > 0 && idle.rows[0].secs > apiConfig.stuckAfterSec) return 'stuck';

  const base = await pool.query<{ processed: number; secs: number }>(RATE_BASE_SQL, [job.id, apiConfig.rateWindowSec]);
  if (base.rows.length > 0 && base.rows[0].secs >= MIN_RATE_SPAN_SEC && base.rows[0].secs > 0) {
    const rate = (processedNow - base.rows[0].processed) / base.rows[0].secs;
    if (rate < apiConfig.slowBelowRowsPerSec) return 'slow';
  }
  return 'progressing';
}
