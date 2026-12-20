import { Controller, Get, Inject } from '@nestjs/common';
import { Db } from './db.service';
import { ApiError } from './errors';

@Controller('health')
export class HealthController {
  constructor(@Inject(Db) private readonly db: Db) {}

  @Get()
  async health(): Promise<{ status: string }> {
    try {
      await this.db.pool.query('SELECT 1');
    } catch {
      throw new ApiError(503, 'INTERNAL_ERROR', 'database unavailable');
    }
    return { status: 'ok' };
  }
}
