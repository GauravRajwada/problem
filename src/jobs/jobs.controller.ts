import { Body, Controller, Get, Inject, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { IdempotencyKey, UserId, WorkspaceId } from '../common/request';
import { parsePaging } from '../common/validation';
import { WorkspaceGuard } from '../common/workspace.guard';
import { parseSubmitBody } from './job-filter';
import { JobSubmitService } from './job-submit.service';
import { JobsService } from './jobs.service';

const ITEM_STATUSES = ['pending', 'completed', 'skipped'];

@Controller('jobs')
@UseGuards(WorkspaceGuard)
export class JobsController {
  constructor(
    @Inject(JobSubmitService) private readonly submitter: JobSubmitService,
    @Inject(JobsService) private readonly jobs: JobsService,
  ) {}

  @Post()
  async submit(
    @WorkspaceId() workspaceId: number,
    @UserId() userId: number,
    @IdempotencyKey() key: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const result = await this.submitter.submit(workspaceId, userId, key, parseSubmitBody(body));
    res.status(result.httpStatus);
    return result.body;
  }

  @Get()
  list(@WorkspaceId() workspaceId: number, @Query() query: Record<string, unknown>) {
    return this.jobs.list(workspaceId, parsePaging(query));
  }

  @Get(':reference_id')
  detail(@WorkspaceId() workspaceId: number, @Param('reference_id') referenceId: string) {
    return this.jobs.detail(workspaceId, referenceId);
  }

  @Get(':reference_id/items')
  items(
    @WorkspaceId() workspaceId: number,
    @Param('reference_id') referenceId: string,
    @Query() query: Record<string, unknown>,
  ) {
    const status = query.status;
    if (status !== undefined && !(typeof status === 'string' && ITEM_STATUSES.includes(status))) {
      throw ApiError.validation(`status must be one of ${ITEM_STATUSES.join(', ')}`, [{ field: 'status', issue: 'invalid' }]);
    }
    return this.jobs.items(workspaceId, referenceId, (status as string | undefined) ?? null, parsePaging(query));
  }
}
