import { Module } from '@nestjs/common';
import { config } from './config/config';
import { createPool } from './database/db';
import { WORKER_POOL, WorkerService } from './worker/scheduler';

@Module({
  providers: [
    { provide: WORKER_POOL, useFactory: () => createPool(config.workerPoolSize, 'bulk-worker') },
    WorkerService,
  ],
})
export class WorkerModule {}
