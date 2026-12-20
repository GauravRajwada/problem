import { PoolClient } from 'pg';

/** One row per write to opportunities, in the caller's transaction. job_id null = manual change. */
export async function writeOpportunityHistory(
  client: PoolClient,
  row: { opportunityId: number; stageId: number; status: string; createdBy: number },
): Promise<void> {
  await client.query(
    `INSERT INTO opportunity_history (opportunity_id, stage_id, status, job_id, created_by)
     VALUES ($1, $2, $3, NULL, $4)`,
    [row.opportunityId, row.stageId, row.status, row.createdBy],
  );
}
