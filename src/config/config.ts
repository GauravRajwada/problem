function int(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}, got "${raw}"`);
  return n;
}

const workerSlots = int('WORKER_SLOTS', 4, 1);

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/bulk',
  port: int('PORT', 3000),
  batchSize: int('BATCH_SIZE', 500, 1),
  sliceBatches: int('SLICE_BATCHES', 20),
  workerSlots,
  bulkRowsPerSec: int('BULK_ROWS_PER_SEC', 2000),
  pollIntervalMs: int('POLL_INTERVAL_MS', 5000, 1),
  stuckAfterSec: int('STUCK_AFTER_SEC', 60),
  slowBelowRowsPerSec: int('SLOW_BELOW_ROWS_PER_SEC', 200),
  lockTimeoutMs: int('LOCK_TIMEOUT_MS', 2000),
  lockRetryDelayMs: int('LOCK_RETRY_DELAY_MS', 200),
  maxJobItems: int('MAX_JOB_ITEMS', 50000, 1),
  maxAttempts: int('MAX_ATTEMPTS', 5, 1),
  rateWindowSec: int('RATE_WINDOW_SEC', 30),
  apiPoolSize: int('API_POOL_SIZE', 20),
  workerPoolSize: int('WORKER_POOL_SIZE', workerSlots + 2),
} as const;

// Worker sessions are closed by the server after this long idle; a rate-limit pause is idle time.
export const IDLE_SESSION_TIMEOUT_SEC = 60;

if (config.bulkRowsPerSec > 0 && config.batchSize >= IDLE_SESSION_TIMEOUT_SEC * config.bulkRowsPerSec) {
  throw new Error(
    `BATCH_SIZE / BULK_ROWS_PER_SEC must be under ${IDLE_SESSION_TIMEOUT_SEC} s (the worker's idle_session_timeout), ` +
      `got ${config.batchSize} / ${config.bulkRowsPerSec}`,
  );
}

export type Config = typeof config;
