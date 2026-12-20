import { Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { Db } from '../common/db.service';
import { ApiError } from '../common/errors';
import { page, Paging } from '../common/validation';
import { withTransaction } from '../database/db';
import { writeOpportunityHistory } from './opportunity-history';

const DEAL_SELECT = `
  SELECT o.id, o.name, o.value, o.stage_id, s.name AS stage_name, o.status,
         o.created_by, o.updated_by, o.created_at, o.updated_at
  FROM opportunities o
  JOIN stages s ON s.id = o.stage_id`;

@Injectable()
export class OpportunitiesService {
  constructor(@Inject(Db) private readonly db: Db) {}

  create(workspaceId: number, userId: number, name: string, value: string) {
    return withTransaction(this.db.pool, async (client) => {
      const stage = await client.query<{ id: number }>(
        `SELECT id FROM stages WHERE workspace_id = $1 AND is_active ORDER BY sort_order LIMIT 1`,
        [workspaceId],
      );
      if (stage.rows.length === 0) throw new ApiError(422, 'STAGE_INACTIVE', 'workspace has no active stage');
      const stageId = stage.rows[0].id;
      const ins = await client.query<{ id: number; status: string }>(
        `INSERT INTO opportunities (workspace_id, stage_id, name, value, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING id, status`,
        [workspaceId, stageId, name, value, userId],
      );
      const { id, status } = ins.rows[0];
      await writeOpportunityHistory(client, { opportunityId: id, stageId, status, createdBy: userId });
      return this.readDeal(client, id);
    });
  }

  // One query: no row = stage not in this workspace (404); one null row = stage exists, page is empty.
  async list(workspaceId: number, stageId: number, paging: Paging) {
    const { rows } = await this.db.pool.query(
      `SELECT d.id, d.name, d.value, d.stage_id, s.name AS stage_name, d.status,
              d.created_by, d.updated_by, d.created_at, d.updated_at
       FROM stages s
       LEFT JOIN LATERAL (
         SELECT o.id, o.name, o.value, o.stage_id, o.status, o.created_by, o.updated_by, o.created_at, o.updated_at
         FROM opportunities o
         WHERE o.workspace_id = $1 AND o.stage_id = $2
         ORDER BY o.id
         LIMIT $3 OFFSET $4
       ) d ON true
       WHERE s.id = $2 AND s.workspace_id = $1`,
      [workspaceId, stageId, paging.limit + 1, paging.offset],
    );
    if (rows.length === 0) throw ApiError.notFound('stage not found');
    return page(
      rows.filter((r) => r.id !== null),
      paging,
    );
  }

  move(workspaceId: number, userId: number, id: number, stageId: number) {
    return withTransaction(this.db.pool, async (client) => {
      const deal = await client.query<{ stage_id: number; status: string }>(
        `SELECT stage_id, status FROM opportunities WHERE id = $1 AND workspace_id = $2 FOR NO KEY UPDATE`,
        [id, workspaceId],
      );
      if (deal.rows.length === 0) throw ApiError.notFound('opportunity not found');

      const stage = await client.query<{ is_active: boolean }>(
        'SELECT is_active FROM stages WHERE id = $1 AND workspace_id = $2',
        [stageId, workspaceId],
      );
      if (stage.rows.length === 0) {
        throw new ApiError(422, 'STAGE_NOT_IN_WORKSPACE', 'stage is not in this workspace', [
          { field: 'stage_id', issue: 'not in workspace' },
        ]);
      }
      if (!stage.rows[0].is_active) {
        throw new ApiError(422, 'STAGE_INACTIVE', 'stage is inactive', [{ field: 'stage_id', issue: 'inactive' }]);
      }

      if (deal.rows[0].stage_id !== stageId) {
        await client.query(
          'UPDATE opportunities SET stage_id = $2, updated_by = $3, updated_at = now() WHERE id = $1',
          [id, stageId, userId],
        );
        await writeOpportunityHistory(client, {
          opportunityId: id,
          stageId,
          status: deal.rows[0].status,
          createdBy: userId,
        });
      }
      return this.readDeal(client, id);
    });
  }

  private async readDeal(client: PoolClient, id: number) {
    const { rows } = await client.query(`${DEAL_SELECT} WHERE o.id = $1`, [id]);
    return rows[0];
  }
}
