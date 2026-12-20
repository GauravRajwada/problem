import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Db } from './db.service';
import { ApiError } from './errors';
import { ApiRequest, header } from './request';
import { isUuid } from './validation';

/** reference_id -> id, per process. The mapping never changes; only found workspaces are cached. */
const cache = new Map<string, number>();

@Injectable()
export class WorkspaceGuard implements CanActivate {
  constructor(@Inject(Db) private readonly db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<ApiRequest>();
    const raw = header(req, 'x-workspace-id');
    if (raw === undefined || raw === '') {
      throw new ApiError(400, 'MISSING_WORKSPACE_HEADER', 'X-Workspace-Id header is required');
    }
    const ref = raw.trim().toLowerCase();
    if (!isUuid(ref)) throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'workspace not found');

    let id = cache.get(ref);
    if (id === undefined) {
      const { rows } = await this.db.pool.query<{ id: number }>('SELECT id FROM workspaces WHERE reference_id = $1', [ref]);
      if (rows.length === 0) throw new ApiError(404, 'WORKSPACE_NOT_FOUND', 'workspace not found');
      id = rows[0].id;
      cache.set(ref, id);
    }
    req.workspaceId = id;
    return true;
  }
}
