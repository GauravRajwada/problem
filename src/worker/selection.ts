import { DatabaseError, PoolClient } from 'pg';
import { rollbackQuietly, updateJob } from './job-write';

export type SelectionResult = 'selected' | 'completed_empty' | 'too_many' | 'busy_workspace';

// Timestamps travel as text so microseconds survive (a JS Date keeps only milliseconds).
// created_to names a millisecond (the API's precision) and covers all of it.
const FILTERS: Array<[column: string, clause: string]> = [
  ['filter_stage_id', 'o.stage_id = $?::bigint'],
  ['filter_created_by', 'o.created_by = $?::bigint'],
  ['filter_status', 'o.status = $?::text'],
  ['filter_value_min', 'o.value >= $?::numeric'],
  ['filter_value_max', 'o.value <= $?::numeric'],
  ['filter_created_from', 'o.created_at >= $?::timestamptz'],
  ['filter_created_to', `o.created_at < $?::timestamptz + interval '1 millisecond'`],
];

/**
 * Copies the job's matching deals into job_items in one transaction. Does not take or release the advisory lock. On any other error, a lock timeout included, it rolls back
 * and rethrows.
 */
export async function runSelection(
  client: PoolClient,
  jobId: number,
  maxJobItems: number,
  lockTimeoutMs: number,
): Promise<SelectionResult> {
  const { rows } = await client.query(
    `SELECT workspace_id, target_stage_id, created_at::text AS created_at,
            ${FILTERS.map(([c]) => `${c}::text AS ${c}`).join(', ')}
     FROM jobs WHERE id = $1`,
    [jobId],
  );
  if (rows.length === 0) throw new Error(`job ${jobId} not found`);
  const job = rows[0];

  const params: unknown[] = [jobId, job.workspace_id, job.created_at, job.target_stage_id];
  const clauses: string[] = [];
  for (const [column, clause] of FILTERS) {
    if (job[column] === null) continue;
    params.push(job[column]);
    clauses.push(clause.replace('$?', `$${params.length}`));
  }
  params.push(maxJobItems + 1);
  const limitParam = `$${params.length}`;

  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockTimeoutMs}ms`]);
    try {
      const started = await updateJob(client, jobId, `status = 'in_progress'`, [], `AND status = 'created'`);
      if (started === null) throw new Error(`job ${jobId} is not created`);
    } catch (err) {
      if (err instanceof DatabaseError && err.code === '23505' && err.constraint === 'jobs_one_in_progress_per_workspace') {
        await client.query('ROLLBACK');
        await inTransaction(client, () => updateJob(client, jobId, 'attempts = 0'));
        return 'busy_workspace';
      }
      throw err;
    }

    const inserted = await client.query(
      `INSERT INTO job_items (job_id, opportunity_id, from_stage_id)
       SELECT $1, o.id, o.stage_id
       FROM opportunities o
       WHERE o.workspace_id = $2
         AND o.created_at <= $3::timestamptz
         AND o.stage_id <> $4
         ${clauses.map((c) => `AND ${c}`).join('\n         ')}
       ORDER BY o.id
       LIMIT ${limitParam}`,
      params,
    );
    const count = inserted.rowCount ?? 0;

    if (count > maxJobItems) {
      await client.query('ROLLBACK');
      await inTransaction(client, () =>
        updateJob(client, jobId, `status = 'failed', remark = $2, attempts = 0`, [
          `too_many_matches: more than ${maxJobItems}`,
        ]),
      );
      return 'too_many';
    }
    if (count === 0) {
      await updateJob(client, jobId, `status = 'completed', total_items = 0, attempts = 0`);
      await client.query('COMMIT');
      return 'completed_empty';
    }
    await updateJob(client, jobId, 'total_items = $2, attempts = 0', [count]);
    await client.query('COMMIT');
    return 'selected';
  } catch (err) {
    await rollbackQuietly(client);
    throw err;
  }
}

async function inTransaction(client: PoolClient, fn: () => Promise<unknown>): Promise<void> {
  await client.query('BEGIN');
  await fn();
  await client.query('COMMIT');
}
