import { Body, Controller, Get, Inject, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { UserId, WorkspaceId } from '../common/request';
import {
  assertObject,
  isMoney,
  isPositiveIntId,
  parsePaging,
  parsePositiveIntString,
  rejectUnknownFields,
} from '../common/validation';
import { WorkspaceGuard } from '../common/workspace.guard';
import { OpportunitiesService } from './opportunities.service';

const NAME_MAX = 200;

@Controller('opportunities')
@UseGuards(WorkspaceGuard)
export class OpportunitiesController {
  constructor(@Inject(OpportunitiesService) private readonly opportunities: OpportunitiesService) {}

  @Post()
  create(@WorkspaceId() workspaceId: number, @UserId() userId: number, @Body() body: unknown) {
    const b = assertObject(body, 'body');
    rejectUnknownFields(b, ['name', 'value']);
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    // PostgreSQL text cannot hold NUL.
    if (name === '' || name.length > NAME_MAX || name.includes('\u0000')) {
      throw ApiError.validation(`name must be a non-empty string of at most ${NAME_MAX} characters, without NUL`, [
        { field: 'name', issue: 'invalid' },
      ]);
    }
    if (!isMoney(b.value)) {
      throw ApiError.validation('value must be a decimal string >= 0 with at most 2 decimals and 12 integer digits', [
        { field: 'value', issue: 'invalid' },
      ]);
    }
    return this.opportunities.create(workspaceId, userId, name, b.value);
  }

  @Get()
  list(@WorkspaceId() workspaceId: number, @Query() query: Record<string, unknown>) {
    const stageId = typeof query.stage_id === 'string' ? parsePositiveIntString(query.stage_id) : null;
    if (stageId === null) {
      throw ApiError.validation('stage_id is required and must be a positive integer', [
        { field: 'stage_id', issue: 'invalid' },
      ]);
    }
    return this.opportunities.list(workspaceId, stageId, parsePaging(query));
  }

  @Put(':id/stage')
  move(
    @WorkspaceId() workspaceId: number,
    @UserId() userId: number,
    @Param('id') idParam: string,
    @Body() body: unknown,
  ) {
    const id = parsePositiveIntString(idParam);
    if (id === null) throw ApiError.notFound('opportunity not found');
    const b = assertObject(body, 'body');
    rejectUnknownFields(b, ['stage_id']);
    if (!isPositiveIntId(b.stage_id)) {
      throw ApiError.validation('stage_id must be a positive integer', [{ field: 'stage_id', issue: 'invalid' }]);
    }
    return this.opportunities.move(workspaceId, userId, id, b.stage_id);
  }
}
