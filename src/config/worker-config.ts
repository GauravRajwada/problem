import { int } from './config';

const workerSlots = int('WORKER_SLOTS', 4, 1);

export const workerConfig = {
  batchSize: int('BATCH_SIZE', 500, 1),
  sliceBatches: int('SLICE_BATCHES', 20),
  workerSlots,
  bulkRowsPerSec: int('BULK_ROWS_PER_SEC', 2000),
  pollIntervalMs: int('POLL_INTERVAL_MS', 5000, 1),
  lockTimeoutMs: int('LOCK_TIMEOUT_MS', 2000),
  lockRetryDelayMs: int('LOCK_RETRY_DELAY_MS', 200),
  maxJobItems: int('MAX_JOB_ITEMS', 50000, 1),
  maxAttempts: int('MAX_ATTEMPTS', 5, 1),
  workerPoolSize: int('WORKER_POOL_SIZE', workerSlots + 2),
} as const;

// Worker sessions are closed by the server after this long idle; a rate-limit pause is idle time.
export const IDLE_SESSION_TIMEOUT_SEC = 60;

if (workerConfig.bulkRowsPerSec > 0 && workerConfig.batchSize >= IDLE_SESSION_TIMEOUT_SEC * workerConfig.bulkRowsPerSec) {
  throw new Error(
    `BATCH_SIZE / BULK_ROWS_PER_SEC must be under ${IDLE_SESSION_TIMEOUT_SEC} s (the worker's idle_session_timeout), ` +
      `got ${workerConfig.batchSize} / ${workerConfig.bulkRowsPerSec}`,
  );
}
