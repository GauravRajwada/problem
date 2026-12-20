import { Module } from '@nestjs/common';
import { Db } from './common/db.service';
import { HealthController } from './common/health.controller';
import { WorkspaceGuard } from './common/workspace.guard';
import { JobSubmitService } from './jobs/job-submit.service';
import { JobsController } from './jobs/jobs.controller';
import { JobsService } from './jobs/jobs.service';
import { OpportunitiesController } from './opportunities/opportunities.controller';
import { OpportunitiesService } from './opportunities/opportunities.service';
import { StagesController } from './stages/stages.controller';
import { StagesService } from './stages/stages.service';

@Module({
  controllers: [HealthController, StagesController, OpportunitiesController, JobsController],
  providers: [Db, WorkspaceGuard, StagesService, OpportunitiesService, JobSubmitService, JobsService],
})
export class AppModule {}
