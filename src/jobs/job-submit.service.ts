import { Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { Db } from '../common/db.service';
import { ApiError } from '../common/errors';
import { withTransaction } from '../database/db';
import { FILTER_COLUMN_TYPES, FILTER_FIELDS, JobFilter, SubmitInput } from './job-filter';

export interface SubmitResult {
  httpStatus: 202 | 200;
  body: { reference_id: string; status: string };
}

type JobRef = { reference_id: string; status: string };

/** `filter_<f> IS NOT DISTINCT FROM $n::type ... AND target_stage_id = $m`, placeholders from `first`. */
function sameFilterSql(first: number): string {
  const parts = FILTER_FIELDS.map((f, i) => `filter_${f} IS NOT DISTINCT FROM $${first + i}::${FILTER_COLUMN_TYPES[f]}`);
  parts.push(`target_stage_id = $${first + FILTER_FIELDS.length}::bigint`);
  return parts.join(' AND ');
}

function filterParams(filter: JobFilter, targetStageId: number): unknown[] {
  return [...FILTER_FIELDS.map((f) => filter[f]), targetStageId];
}

const INSERT_SQL = `
  INSERT INTO jobs (workspace_id, idempotency_key, ${FILTER_FIELDS.map((f) => `filter_${f}`).join(', ')},
                    target_stage_id, created_by, updated_by)
  VALUES ($1, $2, ${FILTER_FIELDS.map((f, i) => `$${3 + i}::${FILTER_COLUMN_TYPES[f]}`).join(', ')},
          $${3 + FILTER_FIELDS.length}, $${4 + FILTER_FIELDS.length}, $${4 + FILTER_FIELDS.length})
  ON CONFLICT DO NOTHING
  RETURNING id, reference_id, status, attempts, total_items, total_items_completed, total_items_skipped`;

const BY_KEY_SQL = `
  SELECT reference_id, status, (${sameFilterSql(3)}) AS same
  FROM jobs WHERE workspace_id = $1 AND idempotency_key = $2`;

const ACTIVE_SAME_FILTER_SQL = `
  SELECT reference_id, status
  FROM jobs
  WHERE workspace_id = $1 AND status IN ('created', 'in_progress') AND ${sameFilterSql(2)}`;

@Injectable()
export class JobSubmitService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async submit(workspaceId: number, userId: number, key: string, input: SubmitInput): Promise<SubmitResult> {
    await this.checkStages(workspaceId, input);
    const params = filterParams(input.filter, input.targetStageId);

    return withTransaction(this.db.pool, async (client) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const created = await this.tryInsert(client, workspaceId, userId, key, params);
        if (created) return { httpStatus: 202, body: created };

        const byKey = await client.query<JobRef & { same: boolean }>(BY_KEY_SQL, [workspaceId, key, ...params]);
        if (byKey.rows.length > 0) {
          const { reference_id, status, same } = byKey.rows[0];
          if (!same) {
            throw new ApiError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different request');
          }
          return { httpStatus: 200, body: { reference_id, status } };
        }

        const active = await client.query<JobRef>(ACTIVE_SAME_FILTER_SQL, [workspaceId, ...params]);
        if (active.rows.length > 0) return { httpStatus: 200, body: active.rows[0] };
        // the matching active job finished between the insert and this read: insert once more
      }
      throw new Error('job submit: insert conflicted twice but no matching job was found');
    });
  }

  private async tryInsert(
    client: PoolClient,
    workspaceId: number,
    userId: number,
    key: string,
    params: unknown[],
  ): Promise<JobRef | null> {
    const ins = await client.query(INSERT_SQL, [workspaceId, key, ...params, userId]);
    if (ins.rows.length === 0) return null;
    const job = ins.rows[0];
    await client.query(
      `INSERT INTO job_history (job_id, status, attempts, total_items, total_items_completed, total_items_skipped, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [job.id, job.status, job.attempts, job.total_items, job.total_items_completed, job.total_items_skipped, userId],
    );
    await client.query(`SELECT pg_notify('jobs', $1::bigint::text)`, [job.id]);
    return { reference_id: job.reference_id, status: job.status };
  }

  private async checkStages(workspaceId: number, input: SubmitInput): Promise<void> {
    const ids = [input.targetStageId, ...(input.filter.stage_id !== null ? [input.filter.stage_id] : [])];
    const { rows } = await this.db.pool.query<{ id: number; is_active: boolean }>(
      'SELECT id, is_active FROM stages WHERE workspace_id = $1 AND id = ANY($2::bigint[])',
      [workspaceId, ids],
    );
    const found = new Map(rows.map((r) => [r.id, r.is_active]));
    if (input.filter.stage_id !== null && !found.has(input.filter.stage_id)) {
      throw new ApiError(422, 'STAGE_NOT_IN_WORKSPACE', 'filter.stage_id is not in this workspace', [
        { field: 'filter.stage_id', issue: 'not in workspace' },
      ]);
    }
    if (!found.has(input.targetStageId)) {
      throw new ApiError(422, 'STAGE_NOT_IN_WORKSPACE', 'target_stage_id is not in this workspace', [
        { field: 'target_stage_id', issue: 'not in workspace' },
      ]);
    }
    if (!found.get(input.targetStageId)) {
      throw new ApiError(422, 'STAGE_INACTIVE', 'target stage is inactive', [{ field: 'target_stage_id', issue: 'inactive' }]);
    }
  }
}
