import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { WorkspaceId } from '../common/request';
import { WorkspaceGuard } from '../common/workspace.guard';
import { StagesService } from './stages.service';

@Controller('stages')
@UseGuards(WorkspaceGuard)
export class StagesController {
  constructor(@Inject(StagesService) private readonly stages: StagesService) {}

  @Get()
  list(@WorkspaceId() workspaceId: number) {
    return this.stages.list(workspaceId);
  }
}
