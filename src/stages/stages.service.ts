import { Inject, Injectable } from '@nestjs/common';
import { Db } from '../common/db.service';

@Injectable()
export class StagesService {
  constructor(@Inject(Db) private readonly db: Db) {}

  async list(workspaceId: number) {
    const { rows } = await this.db.pool.query(
      'SELECT id, name, sort_order, is_active FROM stages WHERE workspace_id = $1 ORDER BY sort_order',
      [workspaceId],
    );
    return { items: rows };
  }
}
