import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseError, Pool, PoolClient } from 'pg';
import { config } from '../config/config';
import { IDLE_SESSION_TIMEOUT_SEC, workerConfig } from '../config/worker-config';
import { BatchJob, processBatch } from './batch';
import { updateJob } from './job-write';
import { JobsListener } from './listener';
import { log } from './log';
import { runSelection } from './selection';
import { TokenBuckets } from './token-bucket';

export const WORKER_POOL = Symbol('WORKER_POOL');

const CANDIDATES_SQL = `
  SELECT j.id
  FROM jobs j
  WHERE j.status = 'in_progress'
     OR (j.status = 'created'
         AND NOT EXISTS (SELECT 1 FROM jobs r
                         WHERE r.workspace_id = j.workspace_id AND r.status = 'in_progress')
         AND NOT EXISTS (SELECT 1 FROM jobs o
                         WHERE o.workspace_id = j.workspace_id AND o.status = 'created' AND o.id < j.id))
  ORDER BY j.updated_at
  LIMIT 20`;

const PROGRESS_EVERY_BATCHES = 10;
// Lock conflicts in a row after which the turn ends, so a row lock held elsewhere cannot hold the slot.
const LOCK_CONFLICTS_PER_TURN = 5;

type Turn = 'ran' | 'next';

interface JobRow extends BatchJob {
  status: string;
  attempts: number;
}

function isLockConflict(err: unknown): boolean {
  return err instanceof DatabaseError && (err.code === '55P03' || err.code === '40P01');
}

/** Scheduler, claim and run loop (LLD 5.1, 5.4). One slot works one job at a time on its own connection. */
@Injectable()
export class WorkerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private stopping = false;
  private readonly stop = new AbortController();
  private wakeGeneration = 0;
  private waiters: Array<() => void> = [];
  private slots: Promise<void>[] = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly configured = new WeakSet<PoolClient>();
  private readonly buckets = new TokenBuckets(workerConfig.bulkRowsPerSec, Math.max(workerConfig.bulkRowsPerSec, workerConfig.batchSize));
  private readonly listener = new JobsListener(config.databaseUrl, () => this.wake());

  constructor(@Inject(WORKER_POOL) private readonly pool: Pool) {}

  onApplicationBootstrap(): void {
    void this.listener.start();
    this.pollTimer = setInterval(() => this.wake(), workerConfig.pollIntervalMs);
    for (let slot = 0; slot < workerConfig.workerSlots; slot++) this.slots.push(this.slotLoop(slot));
    log('worker_started', {
      slots: workerConfig.workerSlots,
      batch_size: workerConfig.batchSize,
      slice_batches: workerConfig.sliceBatches,
      bulk_rows_per_sec: workerConfig.bulkRowsPerSec,
      poll_interval_ms: workerConfig.pollIntervalMs,
    });
  }

  async beforeApplicationShutdown(): Promise<void> {
    log('worker_stopping');
    this.stopping = true;
    this.stop.abort();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.wake();
    await Promise.all(this.slots);
    await this.listener.stop();
    await this.pool.end();
    log('worker_stopped');
  }

  private wake(): void {
    this.wakeGeneration++;
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private async pause(ms: number): Promise<void> {
    try {
      await sleep(ms, undefined, { signal: this.stop.signal });
    } catch {
      // aborted by shutdown
    }
  }

  private async slotLoop(slot: number): Promise<void> {
    while (!this.stopping) {
      const generation = this.wakeGeneration;
      const ran = await this.runTurn(slot);
      // A wake-up that arrived during the turn may be for a job the turn's candidate read missed.
      if (!ran && generation === this.wakeGeneration && !this.stopping) {
        await new Promise<void>((resolve) => this.waiters.push(resolve));
      }
    }
  }

  /** Returns true when a job was worked on, so the slot claims again at once. */
  private async runTurn(slot: number): Promise<boolean> {
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (err) {
      log('connect_error', { slot, error: (err as Error).message });
      return false;
    }
    const turn: { error?: Error; jobId?: number } = {};
    try {
      if (!this.configured.has(client)) {
        await client.query(
          `SET idle_in_transaction_session_timeout = '60s'; SET idle_session_timeout = '${IDLE_SESSION_TIMEOUT_SEC}s'`,
        );
        this.configured.add(client);
      }
      const { rows } = await client.query<{ id: number }>(CANDIDATES_SQL);
      for (const { id } of rows) {
        if (this.stopping) break;
        const locked = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [id]);
        if (!locked.rows[0].ok) continue;
        turn.jobId = id;
        if ((await this.runJob(client, slot, id, turn)) === 'ran') return true;
      }
      return false;
    } catch (err) {
      turn.error = err as Error;
      log('job_error', { slot, job_id: turn.jobId, error: (err as Error).message, code: (err as DatabaseError).code });
      return false;
    } finally {
      // Any error, even a retried lock timeout, destroys the connection (LLD 5.1 step 7).
      client.release(turn.error);
    }
  }

  /** Called holding the job's advisory lock. Every non-throwing path releases it. */
  private async runJob(client: PoolClient, slot: number, id: number, turn: { error?: Error }): Promise<Turn> {
    const unlock = () => client.query('SELECT pg_advisory_unlock($1)', [id]);
    const found = await client.query<JobRow>(
      'SELECT id, status, attempts, target_stage_id, created_by FROM jobs WHERE id = $1',
      [id],
    );
    const job = found.rows[0];
    if (!job || job.status === 'completed' || job.status === 'failed') {
      await unlock();
      return 'next';
    }

    await client.query('BEGIN');
    let claimed = await updateJob(client, id, 'attempts = attempts + 1');
    if (claimed && claimed.attempts > workerConfig.maxAttempts) {
      claimed = await updateJob(client, id, `status = 'failed', remark = $2`, [
        `attempts_exceeded: ${claimed.attempts - 1}`,
      ]);
    }
    await client.query('COMMIT');
    log('claim', { slot, job_id: id, status: job.status, attempts: claimed?.attempts });
    if (claimed?.status === 'failed') {
      log('job_failed', { slot, job_id: id, remark: 'attempts_exceeded' });
      this.buckets.forget(id);
      await unlock();
      return 'ran';
    }

    if (job.status === 'created') {
      const started = Date.now();
      let result;
      try {
        result = await runSelection(client, id, workerConfig.maxJobItems, workerConfig.lockTimeoutMs);
      } catch (err) {
        if (!isLockConflict(err)) throw err;
        // Same as a batch's lock wait: nothing was selected; give the slot away without using up an attempt.
        turn.error = err as Error;
        await this.giveAway(client, id, 'created');
        log('selection', { slot, job_id: id, result: 'lock_wait', code: (err as DatabaseError).code, ms: Date.now() - started });
        await unlock();
        return 'ran';
      }
      const total = await client.query<{ total_items: number | null }>('SELECT total_items FROM jobs WHERE id = $1', [id]);
      log('selection', { slot, job_id: id, result, total_items: total.rows[0]?.total_items, ms: Date.now() - started });
      if (result !== 'selected') {
        await unlock();
        return result === 'busy_workspace' ? 'next' : 'ran';
      }
    }

    await this.runSlice(client, slot, job, turn);
    await unlock();
    return 'ran';
  }

  private async runSlice(client: PoolClient, slot: number, job: BatchJob, turn: { error?: Error }): Promise<void> {
    const sliceBatches = Math.max(1, workerConfig.sliceBatches);
    const started = Date.now();
    let batches = 0;
    let completed = 0;
    let skipped = 0;
    let lockConflicts = 0;
    while (batches < sliceBatches && !this.stopping && lockConflicts < LOCK_CONFLICTS_PER_TURN) {
      const waitMs = this.buckets.take(job.id, workerConfig.batchSize);
      if (waitMs > 0) {
        await this.pause(waitMs);
        if (this.stopping) break;
      }
      let result;
      try {
        result = await processBatch(client, job, workerConfig.batchSize, workerConfig.lockTimeoutMs);
      } catch (err) {
        if (!isLockConflict(err)) throw err;
        turn.error = err as Error;
        lockConflicts++;
        log('batch_lock_retry', { slot, job_id: job.id, code: (err as DatabaseError).code, in_a_row: lockConflicts });
        if (lockConflicts < LOCK_CONFLICTS_PER_TURN) await this.pause(workerConfig.lockRetryDelayMs);
        continue;
      }
      lockConflicts = 0;
      if (result.done) {
        this.buckets.forget(job.id);
        log('job_completed', { slot, job_id: job.id, batches, completed, skipped, ms: Date.now() - started });
        return;
      }
      batches++;
      completed += result.completed;
      skipped += result.skipped;
      if (batches % PROGRESS_EVERY_BATCHES === 0) {
        log('progress', { slot, job_id: job.id, batches, completed, skipped, ms: Date.now() - started });
      }
    }
    // Clean end of a turn: slice used up, shutdown after the current batch, or too many lock conflicts in a row.
    // Waiting on a lock is not a crash: that turn takes back its own claim instead of clearing earlier ones.
    const lockWait = lockConflicts >= LOCK_CONFLICTS_PER_TURN;
    if (lockWait) {
      await this.giveAway(client, job.id, 'in_progress');
    } else {
      await client.query('BEGIN');
      await updateJob(client, job.id, 'attempts = 0', [], `AND status = 'in_progress'`);
      await client.query('COMMIT');
    }
    log('slice_end', {
      slot, job_id: job.id, batches, completed, skipped, ms: Date.now() - started, stopping: this.stopping, lock_wait: lockWait,
    });
  }

  /** Ends a turn spent waiting on a row lock: takes back this turn's claim instead of clearing earlier ones. */
  private async giveAway(client: PoolClient, id: number, status: 'created' | 'in_progress'): Promise<void> {
    await client.query('BEGIN');
    await updateJob(client, id, 'attempts = GREATEST(attempts - 1, 0)', [status], 'AND status = $2');
    await client.query('COMMIT');
  }
}
