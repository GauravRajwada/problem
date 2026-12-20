import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { config } from '../config/config';
import { createPool } from '../database/db';

@Injectable()
export class Db implements OnApplicationShutdown {
  readonly pool: Pool = createPool(config.apiPoolSize, 'bulk-api');

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
