# Build — worker and runtime

Owner files: `src/worker.ts`, `src/worker.module.ts`, `src/worker/*`, `Dockerfile`, `.dockerignore`, `docker-compose.yml`.

## Layout

| File | Role |
|---|---|
| `src/worker.ts` | Nest application context (no HTTP); own SIGTERM/SIGINT handler |
| `src/worker.module.ts` | Provides the worker pool (`createPool(config.workerPoolSize, 'bulk-worker')`) and `WorkerService` |
| `src/worker/scheduler.ts` | `WorkerService`: wake-up, slots, claim (5.1), slice loop, retries, rotation, pacing (5.4) |
| `src/worker/selection.ts` | `runSelection(client, jobId, maxJobItems)` (5.2) |
| `src/worker/batch.ts` | `processBatch(client, job, batchSize, lockTimeoutMs)` + `BatchJob`, `BatchResult` (5.3) |
| `src/worker/job-write.ts` | `updateJob`: one `WITH … UPDATE jobs … RETURNING` + `INSERT INTO job_history` statement |
| `src/worker/listener.ts` | Dedicated `LISTEN jobs` client, `idle_session_timeout = 0`, reconnect 1 s → 30 s backoff |
| `src/worker/token-bucket.ts` | Per-job bucket in memory |
| `src/worker/log.ts` | One JSON line per event to stdout |

## Decisions beyond the LLD

1. **Job write + history in one statement.** Every `jobs` update goes through `updateJob`, a CTE that updates the job and inserts the `job_history` row from the `RETURNING` values (`created_by` NULL, `updated_by` NULL). So no worker write can skip its history row. The selection's first statement is still the `UPDATE … status = 'in_progress'` (the CTE is one statement).
2. **Filter timestamps passed as text.** `runSelection` reads `created_at` and the filter columns as `::text` and casts back in SQL. A JS `Date` keeps milliseconds only; the job's `created_at` has microseconds, so a Date round trip could drop a deal created in the same millisecond before the submit.
3. **Guards on terminal writes.** Selection's update has `AND status = 'created'`; batch completion and the slice-end `attempts = 0` have `AND status = 'in_progress'`. A second worker that slips through cannot write a second `completed` row.
4. **`attempts_exceeded: <n>`** uses n = `attempts - 1` (the number of bad claims in a row, equals `MAX_ATTEMPTS`). The failing claim and the `failed` write are in the same transaction (two history rows).
5. **Any error destroys the connection**, including a retried lock timeout (released with the error at the end of the turn). Strict reading of LLD 5.1 step 7.
6. **Missed wake-ups.** A wake generation counter: if a NOTIFY arrives while a slot is scanning, the slot scans again instead of waiting for the next poll.
7. **After a non-lock error** the slot waits for the next wake (notify or poll) before claiming again, so a crashing job is not retried in a hot loop. With the defaults a poisoned job fails after about 5 polls (~25 s).
8. **Token bucket**: capacity `max(BULK_ROWS_PER_SEC, BATCH_SIZE)`, starts full, `take` reserves and returns the wait. The wait is aborted on shutdown. Bucket is dropped when the job ends.
9. **Shutdown**: not `enableShutdownHooks()` — Nest re-raises the signal after close, so the exit code would be 143. The handler calls `app.close()` (runs `beforeApplicationShutdown`: stop claiming, abort waits, wait for slots, close listener, `pool.end()`), then `exit(0)`. A repeated signal is ignored, so a wrapper that relays SIGTERM does not kill the process mid-batch.
10. `SLICE_BATCHES = 0` is treated as 1 (0 would make every turn do no work).
11. **Compose**: Postgres is **not published** to the host (use `docker compose exec db psql -U postgres -d bulk`). App services share one image `bulk-stage-move:local`, built once. API healthcheck uses `node -e fetch(...)` (alpine has no curl). Worker `stop_grace_period: 30s`. Image runs as user `node`; runtime has prod `node_modules`, `dist/` (src, scripts, compiled tests), `migrations/`.

## Verification (dev DB `bulk_worker`, worker via `npx tsx src/worker.ts`)

Data: workspace 1 has stages 1,4,7,10 and 20,000 deals; workspace 2 has 3,000 deals in stage 2. Jobs inserted by SQL + `pg_notify('jobs', …)`.

**1. Job completes, counters add up** (filter stage 1 + created_by 1 → stage 10):
```
claim job 1 attempts 1; selection selected total_items 1333 ms 27; job_completed batches 3 ms 67
 status=completed attempts=0 total_items=1333 completed=1333 skipped=0
 job_items: completed 1333 | opportunity_history job 1: 1333 rows, 1333 distinct deals, created_by 42
 job_history: created(claim) → in_progress → in_progress(total 1333) → 500 → 1000 → 1333 → completed attempts 0
```
**2. SIGKILL mid-job, restart** (`BULK_ROWS_PER_SEC=1000`, 6,667 items; while dead, one pending deal moved by hand to stage 7, one into the target):
```
after kill: in_progress attempts 1, completed 4000, pending 2667, advisory lock held: 0
restart: claim attempts 2 → job_completed in 2516 ms
 status=completed attempts=0 total 6667 = 6665 completed + 2 skipped (adds_up t)
 skipped: already_in_target 1, "stage_changed: expected 4, found 7" 1
 history rows 6665 = distinct deals 6665; completed items not in target: 0; manual stages kept (updated_by 99)
```
**3. Too many matches** (`MAX_JOB_ITEMS=10`, 3,000 matches):
```
selection too_many ms 11 → status failed, attempts 0, remark "too_many_matches: more than 10"
job_items 0, opportunity_history 0, workspace deals unchanged (max updated_at before the job)
```
**4. Two jobs in one workspace** (job 4 stage 1→7, job 5 stage 7→10, inserted together):
```
at +0.7 s: job 4 in_progress 3000/5333, job 5 created
job 4 completed 11:47:54.0706; job 5 first in_progress 11:47:54.0962 (after)
job 5 slice_end after 20 batches, reclaimed, completed; both adds_up t; history 5333 and 12001 rows, no duplicates
```
**5. SIGTERM mid-job** (20,000 items, `BULK_ROWS_PER_SEC=1000`):
```
signal SIGTERM → slice_end batches 5 stopping true → worker_stopped; exit_code=0
 status in_progress, attempts 0, completed 5000, lock_held 0, worker connections 0
```
**Extra**: batch error injected by a trigger on `opportunities` (`POLL_INTERVAL_MS=300`): claims 1..5 each `job_error P0001`, claim 6 → `failed`, `attempts_exceeded: 5`, 5000 completed items kept, 15000 pending.

**Docker**: `docker compose build` succeeded. Stack started under project `bsm-verify` (torn down after): migrate exit 0, seed small exit 0, api healthy, worker started. A `POST /jobs` via the API ran to `completed` (4,222 items, `health: done`); `docker compose stop worker` → `Exited (0)`.

`docker compose run --rm test node --test --test-concurrency=1 'dist/test/*.test.js'` → **16 pass, 0 fail** (15.8 s).

`npx tsc --noEmit -p .` → clean (whole repo, at the time of writing).

## Open issues

1. **`npm test` fails in the container**: `node --test dist/test/` → `Cannot find module '/app/dist/test'` (Node 24 does not take a directory argument here). Fix in `package.json` (not my file): `"test": "node --test --test-concurrency=1 \"dist/test/*.test.js\""`. Verified working with that glob (above). Until then `docker compose up` shows the test service failing.
2. **Selection has no `lock_timeout`** (LLD 5.2 sets none). Observed: a session holding `FOR UPDATE` (not `FOR NO KEY UPDATE`) on one matching deal blocked the selection ~1.8 s, because the `job_items` FK key-share lock conflicts with it. The API uses `FOR NO KEY UPDATE`, so only foreign sessions can cause this.
3. **One slow run, cause unconfirmed**: right after a 3,000-row selection, batches took ~750 ms each; the same job's next batch on a fresh run took 29 ms. Likely stale planner stats on freshly inserted `job_items` (no speed indexes yet, LLD 3.5). For the DB stream to measure.
4. `scripts/migrate.ts` failed under `npx tsx` when I started (path resolved for `dist/` only); I applied `migrations/001_init.sql` with psql. Coordinator reports it is fixed since.
