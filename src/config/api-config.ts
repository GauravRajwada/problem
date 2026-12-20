import { int } from './config';

export const apiConfig = {
  port: int('PORT', 3000),
  stuckAfterSec: int('STUCK_AFTER_SEC', 60),
  slowBelowRowsPerSec: int('SLOW_BELOW_ROWS_PER_SEC', 200),
  rateWindowSec: int('RATE_WINDOW_SEC', 30),
  apiPoolSize: int('API_POOL_SIZE', 20),
} as const;
