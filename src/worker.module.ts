import { Module } from '@nestjs/common';
import { workerConfig } from './config/worker-config';
import { createPool } from './database/db';
import { WORKER_POOL, WorkerService } from './worker/scheduler';

@Module({
  providers: [
    { provide: WORKER_POOL, useFactory: () => createPool(workerConfig.workerPoolSize, 'bulk-worker') },
    WorkerService,
  ],
})
export class WorkerModule {}
