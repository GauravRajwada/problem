import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { apiConfig } from '../config/api-config';
import { createPool } from '../database/db';

@Injectable()
export class Db implements OnApplicationShutdown {
  readonly pool: Pool = createPool(apiConfig.apiPoolSize, 'bulk-api');

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
