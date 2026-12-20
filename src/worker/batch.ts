import { PoolClient } from 'pg';
import { rollbackQuietly, updateJob } from './job-write';

export interface BatchJob {
  id: number;
  target_stage_id: number;
  created_by: number;
}

export interface BatchResult {
  completed: number;
  skipped: number;
  done: boolean;
}

/**
 * LLD 5.3: one batch in one transaction, or (no pending items) marks the job completed.
 * Does not take or release the advisory lock. On error it rolls back and rethrows.
 */
export async function processBatch(
  client: PoolClient,
  job: BatchJob,
  batchSize: number,
  lockTimeoutMs: number,
): Promise<BatchResult> {
  await client.query('BEGIN');
  try {
    const settings = await client.query<{ seqscan: string }>(
      `SELECT set_config('lock_timeout', $1, true), current_setting('enable_seqscan') AS seqscan`,
      [`${lockTimeoutMs}ms`],
    );

    const items = await client.query<{ id: number; opportunity_id: number; from_stage_id: number }>(
      `SELECT id, opportunity_id, from_stage_id
       FROM job_items
       WHERE job_id = $1 AND status = 'pending'
       ORDER BY opportunity_id
       LIMIT $2
       FOR UPDATE`,
      [job.id, batchSize],
    );

    if (items.rows.length === 0) {
      await updateJob(client, job.id, `status = 'completed', attempts = 0`, [], `AND status = 'in_progress'`);
      await client.query('COMMIT');
      return { completed: 0, skipped: 0, done: true };
    }

    const deals = await client.query<{ id: number; stage_id: number; status: string }>(
      `SELECT id, stage_id, status FROM opportunities WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE`,
      [items.rows.map((i) => i.opportunity_id)],
    );
    const dealById = new Map(deals.rows.map((d) => [d.id, d]));

    const moveIds: number[] = [];
    const moveStatuses: string[] = [];
    const itemIds: number[] = [];
    const skippedIds: number[] = [];
    const skippedRemarks: string[] = [];
    for (const item of items.rows) {
      const deal = dealById.get(item.opportunity_id);
      if (!deal) throw new Error(`opportunity ${item.opportunity_id} of job ${job.id} not found`);
      itemIds.push(item.id);
      if (deal.stage_id === item.from_stage_id) {
        moveIds.push(deal.id);
        moveStatuses.push(deal.status);
      } else {
        skippedIds.push(item.id);
        skippedRemarks.push(
          deal.stage_id === job.target_stage_id
            ? 'already_in_target'
            : `stage_changed: expected ${item.from_stage_id}, found ${deal.stage_id}`,
        );
      }
    }

    if (moveIds.length > 0) {
      await client.query(
        `UPDATE opportunities SET stage_id = $1, updated_by = $2, updated_at = now() WHERE id = ANY($3::bigint[])`,
        [job.target_stage_id, job.created_by, moveIds],
      );
      await client.query(
        `INSERT INTO opportunity_history (opportunity_id, stage_id, status, job_id, created_by)
         SELECT m.id, $1, m.status, $2, $3
         FROM unnest($4::bigint[], $5::text[]) AS m(id, status)`,
        [job.target_stage_id, job.id, job.created_by, moveIds, moveStatuses],
      );
    }

    // One table, reached by primary key, no join. The pending guard is written as "not final" (same rows under
    // the CHECK on status) so it cannot match the partial index job_items_pending: with stale statistics the
    // planner would otherwise walk every pending item of the job. Without statistics (a new database) it takes
    // job_items for tiny and scans all of it, so seq scans are off for this one statement. The cost stays
    // O(batch) at any job size and with any statistics. Only here: foreign-key checks on the tiny stages table
    // are cached per connection with the plan chosen under the setting in force at first use.
    await client.query(`SELECT set_config('enable_seqscan', 'off', true)`);
    const marked = await client.query<{ status: string }>(
      `UPDATE job_items
       SET status = CASE WHEN id = ANY($2::bigint[]) THEN 'skipped' ELSE 'completed' END,
           remark = ($3::text[])[array_position($2::bigint[], id)],
           updated_at = now()
       WHERE id = ANY($1::bigint[]) AND status NOT IN ('completed', 'skipped')
       RETURNING status`,
      [itemIds, skippedIds, skippedRemarks],
    );
    await client.query(`SELECT set_config('enable_seqscan', $1, true)`, [settings.rows[0].seqscan]);
    const completed = marked.rows.filter((r) => r.status === 'completed').length;
    const skipped = marked.rows.length - completed;

    await updateJob(
      client,
      job.id,
      // A committed batch is progress: crashes after it do not count towards MAX_ATTEMPTS.
      'total_items_completed = total_items_completed + $2, total_items_skipped = total_items_skipped + $3, attempts = 0',
      [completed, skipped],
    );
    await client.query('COMMIT');
    return { completed, skipped, done: false };
  } catch (err) {
    await rollbackQuietly(client);
    throw err;
  }
}
