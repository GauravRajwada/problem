import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { ApiError } from './errors';
import { isUuid, parsePositiveIntString } from './validation';

export interface ApiRequest {
  headers: Record<string, string | string[] | undefined>;
  workspaceId?: number;
}

export function header(req: ApiRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Set by WorkspaceGuard. */
export const WorkspaceId = createParamDecorator((_: unknown, ctx: ExecutionContext): number => {
  const id = ctx.switchToHttp().getRequest<ApiRequest>().workspaceId;
  if (id === undefined) throw new Error('WorkspaceGuard did not run');
  return id;
});

// Taken from the auth token later. Auth is out of scope, so the client sends it by hand.
export const UserId = createParamDecorator((_: unknown, ctx: ExecutionContext): number => {
  const raw = header(ctx.switchToHttp().getRequest<ApiRequest>(), 'x-user-id');
  if (raw === undefined || raw === '') throw new ApiError(400, 'MISSING_USER_HEADER', 'X-User-Id header is required');
  const id = parsePositiveIntString(raw.trim());
  if (id === null) {
    throw ApiError.validation('X-User-Id must be a positive integer', [{ field: 'X-User-Id', issue: 'not a positive integer' }]);
  }
  return id;
});

export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const raw = header(ctx.switchToHttp().getRequest<ApiRequest>(), 'idempotency-key');
  if (raw === undefined || raw === '') {
    throw new ApiError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
  }
  if (!isUuid(raw.trim())) {
    throw ApiError.validation('Idempotency-Key must be a UUID', [{ field: 'Idempotency-Key', issue: 'not a UUID' }]);
  }
  return raw.trim().toLowerCase();
});
