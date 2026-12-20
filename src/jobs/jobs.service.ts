import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../common/db.service';
import { ApiError } from '../common/errors';
import { isUuid, page, Paging } from '../common/validation';
import { filterFromRow } from './job-filter';
import { jobHealth } from './job-health';

const JOB_SELECT = `
  SELECT j.id, j.reference_id, j.status, j.target_stage_id, s.name AS target_stage_name,
         j.total_items, j.total_items_completed, j.total_items_skipped, j.remark,
         j.created_by, j.created_at, j.updated_by, j.updated_at`;

const JOB_FROM = 'FROM jobs j JOIN stages s ON s.id = j.target_stage_id';

function jobShape(row: Record<string, any>) {
  return {
    reference_id: row.reference_id,
    status: row.status,
    target_stage_id: row.target_stage_id,
    target_stage_name: row.target_stage_name,
    total_items: row.total_items,
    total_items_completed: row.total_items_completed,
    total_items_skipped: row.total_items_skipped,
    remark: row.remark,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

@Injectable()
export class JobsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async list(workspaceId: number, paging: Paging) {
    const { rows } = await this.db.pool.query(
      `${JOB_SELECT} ${JOB_FROM}
       WHERE j.workspace_id = $1
       ORDER BY j.id DESC
       LIMIT $2 OFFSET $3`,
      [workspaceId, paging.limit + 1, paging.offset],
    );
    return page(rows.map(jobShape), paging);
  }

  async detail(workspaceId: number, referenceId: string) {
    if (!isUuid(referenceId)) throw ApiError.notFound('job not found');
    const { rows } = await this.db.pool.query(
      `${JOB_SELECT},
         j.filter_stage_id, j.filter_created_by, j.filter_status, j.filter_value_min, j.filter_value_max,
         j.filter_created_from, j.filter_created_to,
         extract(epoch FROM now() - j.updated_at)::float8 AS idle_sec
       ${JOB_FROM}
       WHERE j.reference_id = $1 AND j.workspace_id = $2`,
      [referenceId, workspaceId],
    );
    if (rows.length === 0) throw ApiError.notFound('job not found');
    const row = rows[0];
    const { reference_id, status, ...rest } = jobShape(row);
    return {
      reference_id,
      status,
      health: await jobHealth(this.db.pool, row),
      filter: filterFromRow(row),
      ...rest,
    };
  }

  async items(workspaceId: number, referenceId: string, status: string | null, paging: Paging) {
    if (!isUuid(referenceId)) throw ApiError.notFound('job not found');
    const job = await this.db.pool.query<{ id: number }>(
      'SELECT id FROM jobs WHERE reference_id = $1 AND workspace_id = $2',
      [referenceId, workspaceId],
    );
    if (job.rows.length === 0) throw ApiError.notFound('job not found');
    const { rows } = await this.db.pool.query(
      `SELECT ji.id, ji.opportunity_id, o.name AS opportunity_name, ji.from_stage_id, s.name AS from_stage_name,
              ji.status, ji.remark, ji.updated_at
       FROM (
         SELECT id, opportunity_id, from_stage_id, status, remark, updated_at
         FROM job_items
         WHERE job_id = $1 AND ($2::text IS NULL OR status = $2)
         ORDER BY id
         LIMIT $3 OFFSET $4
       ) ji
       JOIN opportunities o ON o.id = ji.opportunity_id
       JOIN stages s ON s.id = ji.from_stage_id
       ORDER BY ji.id`,
      [job.rows[0].id, status, paging.limit + 1, paging.offset],
    );
    return page(rows, paging);
  }
}
