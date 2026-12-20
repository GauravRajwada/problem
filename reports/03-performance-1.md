# Performance round 1

Measured on commit `c7dddf3` (branch `feat/bulk-stage-move-impl`), date 2026-12-20. Every number below comes from a run of the harness in `scripts/bench/`. The tables are the output of `node scripts/bench/summarize.mjs` over the raw JSON of those runs, or are copied from the raw JSON. Nothing is estimated unless it says "expected".

## Headline

| What | Result |
|---|---|
| Bulk move, about 46,000 deals, default pacing (2,000 rows/s), alone | 23.3 s from submit to `completed` (2 runs: 23.3 / 23.3 s). Selection 0.74–0.75 s. Batch phase 2,050–2,055 rows/s |
| Same, pacing off (raw capacity) | 2.9 / 3.0 s. Batch phase 21,045 / 21,367 rows/s, 20–28 ms per 500-deal batch |
| Same job when the workspace already ran an earlier job | 30.2 s paced, 10.5 s unpaced. The first ~10 % of batches take 0.9 s each instead of 20–25 ms (bottleneck 1) |
| Bulk move during interactive load (8 + 8 virtual users) | 55.7 / 54.0 s paced, 38.1 / 38.1 s unpaced |
| Same workspace, all requests, p95 / p99 | baseline 21.1 / 29.3 ms → during the job 22.8 / 32.6 ms (run 1), 23.0 / 33.1 ms (run 2). Max 2,535 ms (a manual move that waited on a batch's row lock) |
| Different (small) workspace, all requests, p95 / p99 | baseline 33.8 / 44.3 ms → during the job 39.0 / 52.4 ms (run 1), 39.4 / 52.4 ms (run 2). Max 98.9 / 109.5 ms. 0 errors |
| Kill at ~60 %, worker down 5 s | From kill to `completed`: 14.95 / 14.47 s. Commit gap 6.52 / 6.41 s. Total job 28.6 / 28.4 s. Every correctness check passes (section C) |

Top bottlenecks, ranked:

1. Stale planner statistics on `job_items` make the batch's `UPDATE job_items` a nested loop: 2.66–2.81 s per batch on average (max 3.27 s) under load, while the batch holds row locks on 500 deals. The job is 2.3× slower and manual moves stall up to 2.5 s. Fix: `ANALYZE job_items` right after the selection insert (what-if: 3,216 ms → 10.3 ms).
2. No index for `GET /opportunities` (`workspace_id, stage_id, id`). In the small workspace every list request is a parallel sequential scan of all 517,500 deals. The list query is 97.6 % of the statement time of the top 15 statements. Fix: `CREATE INDEX CONCURRENTLY … ON opportunities (workspace_id, stage_id, id)` (what-if: 10.1 ms → 0.047 ms).
3. The selection spends 611 of its 737 ms on two foreign-key checks per inserted item.
4. The batch's pending-item read walks every finished item of the job: 0.17 ms at 0 % → 8.6 ms at 90 %. The index that `DESIGN.md` names does not exist, and in that shape it would not be used.

## 1. Setup and hardware

### Hardware (command and raw output)

```
$ sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize
Apple M3 Pro
11
19327352832
$ docker info --format 'CPUs={{.NCPU}} Mem={{.MemTotal}} OS={{.OperatingSystem}} Kernel={{.KernelVersion}} Server={{.ServerVersion}}'
CPUs=11 Mem=8319303680 OS=Docker Desktop Kernel=7.0.14-linuxkit Server=29.10.2
$ node --version          # host, runs the harness
v24.16.0
$ docker compose version
Docker Compose version v5.8.1
```

So: 11 cores, 18 GiB RAM on the host. The Docker Desktop VM has 11 CPUs and 7.75 GiB. The API, worker, Postgres and the load generator (on the host) all share these 11 cores. No CPU limits are set on the containers.

### Database

`PostgreSQL 16.16 on aarch64-unknown-linux-musl` (image `postgres:16-alpine`). Settings in effect (from `pg_settings`; all are image defaults except the ones marked "bench"):

| setting | value |
|---|---|
| shared_buffers | 16384 × 8 kB = 128 MB |
| work_mem | 4 MB |
| effective_cache_size | 4 GB (524288 × 8 kB) |
| max_connections | 100 |
| max_parallel_workers_per_gather | 2 |
| random_page_cost | 4 |
| default_statistics_target | 100 |
| autovacuum_naptime / analyze threshold / analyze scale factor | 60 s / 50 / 0.1 |
| fsync, synchronous_commit | on, on |
| shared_preload_libraries | pg_stat_statements (bench) |
| track_io_timing, log_lock_waits | on, on (bench) |
| deadlock_timeout | 200 ms (bench; default 1 s. It only makes lock waits over 200 ms get logged sooner. No product lock timeout depends on it) |

### Application settings (env of api and worker, from `docker compose exec worker env`)

```
API_POOL_SIZE=20  BATCH_SIZE=500  BULK_ROWS_PER_SEC=2000 (or 0 for "pacing off")  LOCK_RETRY_DELAY_MS=200
LOCK_TIMEOUT_MS=2000  MAX_ATTEMPTS=5  MAX_JOB_ITEMS=50000  NODE_ENV=production  POLL_INTERVAL_MS=5000
RATE_WINDOW_SEC=30  SLICE_BATCHES=20  SLOW_BELOW_ROWS_PER_SEC=200  STUCK_AFTER_SEC=60  WORKER_SLOTS=4
```

`WORKER_POOL_SIZE` is not set, so it is `WORKER_SLOTS + 2 = 6` (`src/config/config.ts`). Product code, migrations and `docker-compose.yml` are unchanged. The only override is `scripts/bench/docker-compose.bench.yml`: Postgres flags plus Postgres published on `127.0.0.1:55499`.

### Data

`docker compose run --rm seed --size large`: "Large workspace" with 500,000 deals and Small workspaces 1–5 with 2,000 / 2,750 / 3,500 / 4,250 / 5,000 deals. Seeding takes about 11.6 s. The seed draws stages at random, so the exact count per stage differs on every re-seed.

### The bulk filter

The large workspace's stages, counted with SQL on the first seed:

```
 id | sort_order |      name      | total  |  open
  3 |          3 | Qualified      |  65041 |  59746
  4 |          4 | Discovery      |  50409 |  46393
  5 |          5 | Demo Scheduled |  39998 |  36756
```

Filter `{"stage_id": <Discovery>, "status": "open"}`, target `Proposal Sent` (sort_order 6). It matched between 45,745 and 46,473 deals across all re-seeds. Each run reports its exact `total_items` and the count that `countMatches()` (same predicate as `src/worker/selection.ts`) found just before submit (`matchesBefore`). Stage `Discovery` alone (about 50,400) would exceed the 50,000 cap.

### Fresh data per run

Every measured run starts from `docker compose down -v` + `up` + `seed --size large` (`run.mjs fresh`, about 22 s). Nothing is "moved back".

## 2. The harness: how to run it

Files (all under `scripts/bench/`, plain Node ESM with `pg` and built-ins only, no build step; `tsc` does not compile `.mjs`, and `npx tsc -p . --noEmit` still passes):

| File | What |
|---|---|
| `docker-compose.bench.yml` | Override: pg_stat_statements, track_io_timing, log_lock_waits, Postgres on 127.0.0.1:55499 |
| `docker-compose.autoexplain.yml` | Diagnostic-only extra override (auto_explain for statements > 500 ms). Not used for any reported number |
| `compose.sh` | `docker compose -p bsmperf1 -f docker-compose.yml -f scripts/bench/docker-compose.bench.yml "$@"` (`BENCH_EXTRA_COMPOSE` adds a third file, `BENCH_PROJECT` changes the project) |
| `run.mjs` | Scenarios: `fresh`, `bulk` (A), `load --mode baseline\|during` (B), `kill` (C), `explain` (D), `sizes`, `tiny` |
| `bulk.mjs`, `load.mjs`, `dbstats.mjs`, `lib.mjs` | Job submit/poll/metrics, closed-loop load generator, pg_stat_statements/locks/EXPLAIN, helpers |
| `run-all.sh` | Every run in this report, in order, one JSON per step |
| `summarize.mjs` | Markdown tables from the JSON |

Requirements: Docker; Node 24 on the host; `npm ci` once in the repo (for `pg`); host ports 3000 and 55499 free.

```bash
npm ci                                                     # once, for pg
OUT=scripts/bench/results/raw scripts/bench/run-all.sh     # everything, about 25 min
STEPS="c" OUT=/tmp/x scripts/bench/run-all.sh              # one scenario: a | b | c | d
node scripts/bench/summarize.mjs scripts/bench/results/raw # tables as in this report
scripts/bench/compose.sh down -v                           # clean up
```

Single steps, for example:

```bash
node scripts/bench/run.mjs fresh --rows-per-sec 0     # re-create, seed large, worker with BULK_ROWS_PER_SEC=0
node scripts/bench/run.mjs bulk
node scripts/bench/run.mjs load --mode during --vus 8
node scripts/bench/run.mjs kill --at 0.6 --down-ms 5000
```

`scripts/bench/results/` is git-ignored. The numbers below were produced by `STEPS="c"` and then `STEPS="a b d"` of `run-all.sh`, with `OUT=/tmp/bsm/raw`. The `d-bulk` and `d-sizes` steps were re-run once by hand after the D step was reordered (see D).

### How each number is measured

- API wall clock = `jobs.updated_at − jobs.created_at` of the completed job (server clock).
- Client wall clock = from just before `POST /jobs` to the poll that first sees `completed`. The harness polls `GET /jobs/{id}` every 200 ms, so it reads up to about 200 ms high.
- `job_history` gets one row per state change and per committed batch. Its `created_at` is `now()`, the transaction start. So: selection time = first batch row − `in_progress` row (the claim, the selection transaction, and the first batch start back to back); batch phase = `completed` row − first batch row; rows/s = processed items / batch phase.
- Batch period = time between two consecutive batch rows, inside one slice (rows with a claim or slice-end row between them are left out). It is reported for the first 10 %, middle 10 % (45–55 %) and last 10 % of the items. With pacing on it is the pacing period (250 ms for 500 rows at 2,000/s). With pacing off it is the batch's own cost.
- B: closed loop, 8 virtual users per workspace, no think time. Each user sends its next request when the previous one returns. Mix per request: 60 % `GET /opportunities?stage_id=<random of 12>&page_no=<70 % 1–5, 25 % 6–50, 5 % 51–200, capped at the stage's last page>&limit=50`; 25 % `PUT /opportunities/{random deal of that workspace}/stage` to a random stage of the workspace (this collides with the job's deals); 10 % `POST /opportunities`; 5 % `GET /jobs/{id}`. Before the load, one small job per workspace (filter `stage = On Hold, created_by = 1`, 1–218 deals) is run to completion, so `GET /jobs/{id}` has a target. In the large workspace, while the bulk job runs, `GET /jobs/{id}` targets the running bulk job. Large = "Large workspace", small = "Small workspace 5". The "during" window runs from `POST /jobs` to the poll that sees `completed`. The load starts 2 s before the submit, and those 2 s are not counted. Baseline = the same load for 30 s with no job running, on the same stack, just before the "during" run.
- Error = any status outside 2xx, or a network error.
- D: `pg_stat_statements` and `pg_stat_reset()` are reset at the start of each B run and read at its end. A sampler reads `pg_stat_activity` every 100 ms for sessions with `wait_event_type = 'Lock'`. The EXPLAINs run inside transactions that are rolled back, including the "what-if" indexes and `ANALYZE`, so nothing persists.

## 3. Results

### A. Bulk move

Raw output of `summarize.mjs`. "never analyzed" = fresh stack, `job_items` was empty and had no statistics. "from earlier finished job" = one small job ran first and `ANALYZE job_items` was run after it (`run.mjs tiny` + `psql -c 'ANALYZE job_items'`). This is the state autovacuum reaches by itself within about a minute after any job.

| run | BULK_ROWS_PER_SEC | job_items stats | total_items | API wall (s) | client wall (s) | selection (ms) | batch phase (s) | rows/s (batch phase) | batch period first 10 % / middle / last 10 % (ms) | pending read at end (ms) |
|---|---|---|---|---|---|---|---|---|---|---|
| a-paced-1 | 2000 | never analyzed | 46126 | 23.3 | 23.4 | 744.3 | 22.5 | 2049.5 | 167.4 / 249.8 / 250.2 | 8.297 |
| a-paced-2 | 2000 | never analyzed | 46240 | 23.3 | 23.5 | 750.7 | 22.5 | 2054.8 | 167.4 / 250 / 249.6 | 9.618 |
| a-raw-1 | 0 | never analyzed | 46258 | 2.9 | 3.1 | 733.8 | 2.2 | 21045.4 | 27 / 24.6 / 20.5 | 9.479 |
| a-raw-2 | 0 | never analyzed | 46093 | 3.0 | 3.1 | 790.6 | 2.2 | 21366.9 | 27.7 / 23.1 / 19.8 | 7.835 |
| a-stale-2000 | 2000 | from earlier finished job | 46221 | 30.2 | 30.5 | 768.7 | 29.5 | 1568.1 | 941.6 / 249.7 / 250.6 | 7.834 |
| a-stale-0 | 0 | from earlier finished job | 45995 | 10.5 | 10.7 | 801.7 | 9.6 | 4767 | 885.1 / 20.9 / 20.2 | 13.310 |
| d-bulk | 2000 | never analyzed | 46473 | 23.3 | – | 738.6 | 22.5 | 2064.5 | 167.2 / 249.8 / 248.9 | – |

Every run ended `completed` with `skipped = 0` and `completed = total_items`. Paced runs: the first 10 % period is 167 ms, not 250 ms, because the token bucket starts full (capacity 2,000 rows = 4 batches). Each paced job had 5 slices: 4 × 20 batches + 12–13, and a re-claim (one `claim` log line) every 20 batches.

Worker log of an earlier run with the same commands (first session, not in the table; total_items 45,796, API wall 22.98 s): `selection ms=724`, then `slice_end ms=4065/4961/5033/5000 batches=20`, then `job_completed ms=3202 batches=12`.

Where the unpaced batch time goes (pg_stat_statements during one job alone, run `a-raw-2`; total ms over the job / mean ms per call):

```
calls  total_ms  mean_ms  max_ms  query
    1     785.5   785.50   785.5  INSERT INTO job_items ... SELECT ... FROM opportunities ...     (selection)
   93     672.7     7.23     9.6  INSERT INTO opportunity_history ... FROM unnest(...)          (batch)
   94     457.4     4.87     7.0  SELECT ... FROM job_items WHERE job_id=$1 AND status=$3 ... FOR UPDATE (batch)
   93     451.6     4.86     7.1  UPDATE job_items ji SET status = u.status ... FROM unnest(...) (batch)
92186     392.0     0.00     0.7  SELECT 1 FROM ONLY opportunities x WHERE id = $1 FOR KEY SHARE (FK checks, nested)
92292     337.2     0.00     7.3  SELECT 1 FROM ONLY jobs x WHERE id = $1 FOR KEY SHARE         (FK checks, nested)
```

The batch period does not grow during the job (27 → 20 ms, pacing off), even though the pending-item read grows (D.3). The read adds about 8 ms at the end, and some other per-batch cost shrinks by more over the job. I did not isolate which one, so "batch cost does not grow end to end" is a measured fact and its cause is not.

The job that follows an earlier finished job (`a-stale-*`) is the real-world case and is slower. pg_stat_statements for `a-stale-0`:

```
calls  total_ms  mean_ms   max_ms  query
   92    8137.3    88.45   1978.6  UPDATE job_items ji SET status = u.status, ... FROM unnest(...)
```

For comparison, the same statement took 4.86 ms mean in `a-raw-2`. Cause and fix: bottleneck 1.

### B. Interactive requests during the bulk run

8 virtual users on the large workspace and 8 on the small one, at the same time. Values are request count, requests/s, error %, and p50 / p95 / p99 / max in ms. The baseline for each run was measured on the same stack just before it. The bulk job's own numbers are in each heading.

#### Default pacing (BULK_ROWS_PER_SEC=2000), run 1: job 46,044 items (45,422 completed, 622 skipped), job wall 55.7 s, batch phase 843.7 rows/s; health seen {"queued":6,"progressing":140,"slow":120,"done":1}; lock-wait samples 70/578 (max 2 waiting)

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max (ms) | during n | during rps | during err % | during p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 24643 | 820.9 | 0 | 7.9 / 21.1 / 29.3 / 71.9 | 41131 | 735.8 | 0 | 8.9 / 22.8 / 32.6 / 2535.2 |
| large | create | 2463 | 82 | 0 | 13.5 / 22.7 / 28.6 / 43.8 | 4106 | 73.5 | 0 | 13.8 / 23.7 / 29.1 / 45.3 |
| large | job | 1239 | 41.3 | 0 | 4.5 / 9.5 / 12.5 / 44.9 | 2163 | 38.7 | 0 | 8.8 / 16.2 / 21.1 / 63.1 |
| large | list | 14821 | 493.7 | 0 | 6 / 15.1 / 28.9 / 71.9 | 24596 | 440 | 0 | 6.5 / 18.5 / 35.7 / 112.8 |
| large | move | 6120 | 203.9 | 0 | 14.6 / 24.2 / 30.4 / 56.1 | 10266 | 183.7 | 0 | 14.8 / 25.6 / 31.6 / 2535.2 |
| small | ALL | 11752 | 391.5 | 0 | 20.5 / 33.8 / 44.3 / 76.6 | 19713 | 352.7 | 0 | 22.8 / 39 / 52.4 / 98.9 |
| small | create | 1209 | 40.3 | 0 | 13.4 / 22.4 / 27.7 / 35.1 | 1972 | 35.3 | 0 | 13.7 / 22.9 / 27.5 / 76 |
| small | job | 559 | 18.6 | 0 | 4.4 / 9.5 / 12.7 / 38.2 | 1030 | 18.4 | 0 | 4.7 / 9.8 / 12.5 / 16.5 |
| small | list | 7045 | 234.7 | 0 | 24.1 / 36.7 / 48.6 / 76.6 | 11677 | 208.9 | 0 | 27.4 / 42.4 / 57 / 98.9 |
| small | move | 2939 | 97.9 | 0 | 14.2 / 23.6 / 29.1 / 75.5 | 5034 | 90.1 | 0 | 14.7 / 24.7 / 30.1 / 74.5 |

#### Default pacing, run 2: job 45,851 items (45,215 completed, 636 skipped), job wall 54.0 s, batch phase 867.2 rows/s; health seen {"queued":6,"progressing":137,"slow":114,"done":1}; lock-wait samples 11/559 (max 1 waiting)

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max (ms) | during n | during rps | during err % | during p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 24425 | 813.7 | 0 | 7.9 / 21.4 / 30.9 / 71.2 | 39825 | 736.6 | 0 | 9 / 23 / 33.1 / 1098.5 |
| large | create | 2398 | 79.9 | 0 | 13.5 / 23.1 / 29.9 / 56.5 | 3910 | 72.3 | 0 | 14.1 / 24.2 / 29.5 / 44.2 |
| large | job | 1198 | 39.9 | 0 | 4.6 / 9.7 / 13.8 / 18.2 | 1962 | 36.3 | 0 | 8.7 / 15.4 / 20.3 / 35.9 |
| large | list | 14688 | 489.3 | 0 | 6 / 15.5 / 29.3 / 71.2 | 23921 | 442.5 | 0 | 6.5 / 19.1 / 36.6 / 107.8 |
| large | move | 6141 | 204.6 | 0 | 14.4 / 24.7 / 33.4 / 65.2 | 10032 | 185.6 | 0 | 15 / 25.3 / 31.1 / 1098.5 |
| small | ALL | 11549 | 384.7 | 0 | 20.9 / 34.8 / 47.8 / 78.3 | 18740 | 346.6 | 0 | 23.3 / 39.4 / 52.4 / 109.5 |
| small | create | 1190 | 39.6 | 0 | 13.2 / 22.7 / 28.7 / 61.8 | 1806 | 33.4 | 0 | 14.1 / 23.7 / 30 / 40.5 |
| small | job | 589 | 19.6 | 0 | 4.5 / 10.5 / 15.8 / 30 | 943 | 17.4 | 0 | 4.7 / 10.2 / 13.7 / 27.2 |
| small | list | 6869 | 228.8 | 0 | 24.5 / 37.7 / 52.3 / 78.3 | 11337 | 209.7 | 0 | 27.6 / 42.9 / 56.7 / 109.5 |
| small | move | 2901 | 96.6 | 0 | 14.2 / 24.5 / 32.9 / 68 | 4654 | 86.1 | 0 | 14.8 / 25.8 / 31.6 / 50.1 |

#### Pacing off (BULK_ROWS_PER_SEC=0), run 1: job 46,063 items (45,554 completed, 509 skipped), job wall 38.1 s, batch phase 1249.1 rows/s; health seen {"queued":6,"progressing":64,"slow":112,"done":1}; lock-wait samples 63/402 (max 1 waiting)

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max (ms) | during n | during rps | during err % | during p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 24451 | 814.6 | 0 | 8 / 21.3 / 29.4 / 97.7 | 27196 | 709.9 | 0 | 9.2 / 23.5 / 31.7 / 2290.5 |
| large | create | 2403 | 80.1 | 0 | 13.5 / 23.2 / 29.1 / 97.7 | 2716 | 70.9 | 0 | 14.6 / 25.2 / 30.8 / 44.9 |
| large | job | 1212 | 40.4 | 0 | 4.6 / 9.7 / 12.9 / 19.5 | 1300 | 33.9 | 0 | 9 / 16.5 / 20.9 / 46 |
| large | list | 14759 | 491.7 | 0 | 6 / 15.6 / 28.4 / 68.3 | 16448 | 429.3 | 0 | 6.7 / 18.6 / 32.9 / 106.8 |
| large | move | 6077 | 202.4 | 0 | 14.5 / 24.5 / 30.8 / 83.4 | 6732 | 175.7 | 0 | 15.7 / 26.3 / 31.9 / 2290.5 |
| small | ALL | 11514 | 383.6 | 0 | 21 / 34.6 / 47.3 / 98.1 | 13138 | 342.9 | 0 | 23.5 / 39.6 / 53.8 / 93.2 |
| small | create | 1125 | 37.5 | 0 | 13.2 / 22.7 / 28.4 / 63.3 | 1293 | 33.7 | 0 | 14.5 / 24.2 / 30.6 / 38.7 |
| small | job | 575 | 19.2 | 0 | 4.8 / 10.9 / 15 / 24.1 | 675 | 17.6 | 0 | 5 / 10.9 / 14.5 / 21.6 |
| small | list | 6979 | 232.5 | 0 | 24.6 / 37.5 / 51.7 / 73.9 | 7816 | 204 | 0 | 27.8 / 43.4 / 58.3 / 93.2 |
| small | move | 2835 | 94.4 | 0 | 14 / 24 / 30.5 / 98.1 | 3354 | 87.5 | 0 | 15.9 / 26.3 / 31.3 / 47.8 |

#### Pacing off, run 2: job 45,564 items (45,063 completed, 501 skipped), job wall 38.1 s, batch phase 1230.4 rows/s; health seen {"queued":6,"progressing":62,"slow":113,"done":1}; lock-wait samples 41/400 (max 2 waiting)

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max (ms) | during n | during rps | during err % | during p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 24477 | 815.5 | 0 | 7.9 / 21.3 / 29.7 / 68.3 | 27361 | 717.6 | 0 | 9.2 / 23.1 / 33 / 2306.9 |
| large | create | 2551 | 85 | 0 | 13.3 / 23.2 / 29.1 / 59.5 | 2720 | 71.3 | 0 | 14.5 / 23.7 / 28.8 / 81.5 |
| large | job | 1174 | 39.1 | 0 | 4.5 / 9.6 / 13.1 / 47.3 | 1367 | 35.9 | 0 | 8.6 / 15.2 / 20 / 56.8 |
| large | list | 14651 | 488.1 | 0 | 6 / 15.7 / 28.4 / 68.3 | 16466 | 431.8 | 0 | 6.7 / 19 / 35.1 / 83.8 |
| large | move | 6101 | 203.3 | 0 | 14.3 / 24.4 / 31 / 60 | 6808 | 178.6 | 0 | 15.5 / 25.8 / 31.2 / 2306.9 |
| small | ALL | 11551 | 384.9 | 0 | 20.9 / 34.8 / 46.2 / 85.8 | 12834 | 336.6 | 0 | 23.8 / 41.2 / 56.5 / 93.5 |
| small | create | 1163 | 38.7 | 0 | 13 / 22.2 / 27.9 / 37.2 | 1268 | 33.3 | 0 | 14.4 / 23.9 / 31.6 / 41.5 |
| small | job | 576 | 19.2 | 0 | 4.7 / 9.7 / 13.8 / 37.3 | 629 | 16.5 | 0 | 4.9 / 10.4 / 13.9 / 20.7 |
| small | list | 6913 | 230.3 | 0 | 24.8 / 38.2 / 50.6 / 82.8 | 7735 | 202.9 | 0 | 28.4 / 45 / 60.5 / 93.5 |
| small | move | 2899 | 96.6 | 0 | 14.1 / 23.4 / 30.5 / 85.8 | 3202 | 84 | 0 | 15.3 / 25.3 / 30.6 / 88.7 |

What B shows:

- The job is slower under load: 54–56 s paced against 23.3 s alone, and 38 s unpaced against 3 s alone. In all four runs the first ~10 % of batches took 2,661–2,806 ms each (mean per run). The rest ran on pace: about 250 ms paced, and 37–46 ms per batch unpaced (20–25 ms alone). The baseline's small setup job had already left `job_items` statistics behind, so this is bottleneck 1 again, and worse here because the CPU is shared. pg_stat_statements for run 1 paced: `UPDATE job_items … FROM unnest` 93 calls, total 35,605 ms, mean 382.85 ms, max 3,234 ms.
- Same workspace: the p95 and p99 of all requests rise 1–4 ms. The maximum is 1.1–2.5 s, always on `PUT …/stage`. The lock sampler saw only `bulk-api | transactionid | SELECT stage_id, status FROM opportunities WHERE id = $1 AND workspace_id = $2 FOR NO KEY UPDATE`: the manual move waits for a batch transaction that holds that deal's row lock. `SELECT … FOR NO KEY UPDATE` in the API had max 2,530 ms (run 1 paced, pg_stat_statements).
- Different workspace: p95 +4.6 to +6.4 ms, p99 +4.6 to +10.3 ms, max ≤ 110 ms, 0 errors. That workspace's lists are slow even without a job (p50 24 ms against 6 ms in the large workspace). This is bottleneck 2, not the job.
- `GET /jobs/{id}` in the large workspace: p50 4.5 ms → 8.6–9.0 ms. During the job it targets a running job, so the API also runs the health queries (pg_locks lookup 0.18 ms mean, rate-base query 0.10 ms mean, 1,942 calls each; pg_stat_statements read after an earlier paced B run with the same harness, before the final runs). The rest is shared load.
- Throughput with a fixed 16 users drops about 10 % during the job (large 821 → 736 req/s, small 392 → 353 req/s, paced run 1).
- `health` was `slow` in 112–120 polls of each run, during the stalled first batches: the progress endpoint showed that state correctly.
- The selection phase (1.1–1.3 s, a separate window in the raw JSON) did not move the p95 by itself. For example run 1 paced: large list p95 19.4 ms, small list p95 42.2 ms.

An earlier B attempt (discarded) had 27 % `404` on small-workspace moves. The harness picked deal ids from the workspace's min..max id range, and that range contains other workspaces' new deals. It now picks from the workspace's own id list. All runs above have 0 errors.

### C. Kill and resume

`run.mjs kill --at 0.6 --down-ms 5000`, default pacing, no other load. Steps: a snapshot table `bench_snapshot(id, workspace_id, stage_id, updated_at)` of every deal → submit → when the poll sees processed ≥ 60 %, `docker compose kill -s SIGKILL worker` → while it is down, read job state + EXPLAIN → 5 s after the kill, `docker compose start worker` → poll until `completed` → proof SQL (`PROOF_SQL` in `run.mjs`).

| run | total_items | processed when killed | kill->restart (ms) | last commit before -> first batch after (ms) | restart -> completed (ms) | kill -> completed (ms) | job wall (s) | completed + skipped = total | pending | history rows = completed | completed without exactly 1 history row | history for skipped | completed not in target | other deals changed |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 45781 | 27500 | 6289 | 6523 | 8662 | 14951 | 28.6 | true | 0 | true (45781) | 0 | 0 | 0 | 0 |
| 2 | 46000 | 28500 | 6314 | 6405 | 8154 | 14468 | 28.4 | true | 0 | true (46000) | 0 | 0 | 0 | 0 |

Raw proof of run 1 (`proof` in the JSON):

```
job:   status completed, total_items 45781, completed 45781, skipped 0, counters_add_up true
items: job_items 45781, pending 0, completed 45781, skipped 0
history: history_rows_for_job 45781, distinct_deals 45781
completedWithoutExactlyOneHistory 0   historyForSkipped 0   historyOutsideItems 0
completedNotInTarget 0   completedNotFromSnapshotStage 0
otherDealsChanged 0      (any deal whose stage or updated_at differs from the snapshot and is not a completed item)
dealsAddedOrRemoved 0
```

Run 2 has the same shape with 46000. While the worker was down (run 1): job `in_progress`, completed 27,500, items `completed 27500 / pending 18281`. That is exactly the half-applied state, and the counters equal the committed item rows. The container stayed down after SIGKILL (`worker exited Exited (137)`), so `restart: unless-stopped` did not restart it, and the harness started it.

Commit timeline around the kill (run 1, `job_history`):

```
id 63  processed 27500  13:54:45.908   last batch before the kill
id 64  processed 27500  13:54:52.428   attempts 1 (claim after restart)
id 65  processed 28000  13:54:52.430
id 66  processed 28500  13:54:52.458
id 67  processed 29000  13:54:52.481
id 68  processed 29500  13:54:52.503   4 batches in 73 ms: the new process starts with a full token bucket
id 69  processed 30000  13:54:52.682   back on pace (~250 ms)
```

The downtime is 6.4–6.5 s of commit gap: the 5 s planned wait, plus `docker compose kill` itself (324 / 395 ms), plus starting the container. After `compose start` returned, the worker claimed the job 157 / 147 ms later, without waiting for the 5 s poll, because the listener calls `onWake()` on connect. The batch that was open at the kill rolled back. Nothing was lost or repeated, as the proof shows.

### D. Database view

#### Top statements during A+B

pg_stat_statements over B run 1 paced (window: 30 s baseline excluded, reset just before the 2 s warm-up; covers the 55.7 s job + load). Columns: calls, total_ms, mean_ms, max_ms, query (truncated).

```
 37489  349590.7    9.33   107.4  SELECT d.id, d.name, ... FROM stages s LEFT JOIN LATERAL (... opportunities ...)   GET /opportunities
    93   35605.4  382.85  3234.4  UPDATE job_items ji SET status = u.status ... FROM unnest(...)                      batch
 15856    8962.9    0.57  2530.4  SELECT stage_id, status FROM opportunities WHERE id=$1 AND workspace_id=$2 FOR NO KEY UPDATE  PUT (lock waits)
 20834    1725.1    0.08     8.9  INSERT INTO opportunity_history ... VALUES (...)                                  PUT/POST
 14559    1480.2    0.10     7.0  UPDATE opportunities SET stage_id = $2 ... WHERE id = $1                          PUT
    93    1332.6   14.33    36.6  INSERT INTO opportunity_history ... FROM unnest(...)                              batch
112300    1225.4    0.01     9.0  SELECT 1 FROM ONLY opportunities x WHERE id = $1 FOR KEY SHARE                    FK checks (nested)
     1    1111.6 1111.56  1111.6  INSERT INTO job_items ... SELECT ... FROM opportunities                           selection
```

Baseline (30 s, no job, `b-baseline-2000-1`): the list query was 21,866 calls, total 166,708 ms, mean 7.62 ms. That is 97.6 % of the 170,764 ms total of the top 15 statements. The next statement (`INSERT INTO opportunity_history … VALUES`) was 962.8 ms.

Table access (pg_stat_user_tables, the same B run 1 paced window): `opportunities seq_scan 32,829, seq_tup_read 6,418,004,227`; `job_items seq_scan 97, seq_tup_read 4,208,507`; `job_history seq_scan 7,092`. Baseline 30 s: `opportunities seq_scan 18,711, seq_tup_read 3,657,690,784`.

#### Lock waits

Only one kind was seen in any run: the API's `SELECT … FOR NO KEY UPDATE` (manual move) waiting on a batch transaction (`wait_event = transactionid`). It showed in 11–83 of about 400–580 samples per "during" run, with at most 2 sessions waiting at once, and in 0 samples in every baseline. The worker never waited on a lock that the sampler saw.

#### EXPLAIN (ANALYZE, BUFFERS) of the hot statements

`run.mjs explain` on a fresh stack (`d-explain`). Each case runs in a transaction that is rolled back. "What-if" = the index is created, or `ANALYZE` run, inside that transaction. Execution times as printed by Postgres:

| # | Statement | As is | What-if | Note |
|---|---|---|---|---|
| D.1 | Batch `UPDATE job_items … FROM unnest` for 500 items, with `job_items` statistics gathered while only finished items existed (300 old items → `ANALYZE` → selection of 50,001 pending items) | **3,216.0 ms**: `Nested Loop … Rows Removed by Join Filter: 25000000`; `Seq Scan on job_items (rows=1 estimated, 50001 actual)` | `ANALYZE job_items` after the selection: **10.3 ms** (index scan on `job_items_pkey`). Rewrite with `AND ji.id = ANY($1)`: 45.9 ms | The same plan appeared in production-like runs (auto_explain, diagnostic run): `duration: 2856.110 ms … Rows Removed by Join Filter: 23072500 … Seq Scan on job_items ji (cost=0.00..731.67 rows=1) (actual rows=46146)` |
| D.2 | `GET /opportunities`, Small workspace 5, stage 1, page 1 | **10.1 ms**: `Parallel Seq Scan on opportunities … Rows Removed by Filter: 172130` (× 3 workers) | index `(workspace_id, stage_id, id)`: **0.047 ms** | Every small-workspace list reads the whole table |
| D.2 | same, large workspace, stage 9 (≈10,000 deals) page 100 | 18.1 ms (Parallel Index Scan on pkey, filter) | 1.8 ms | |
| D.2 | same, large workspace, stage 1 (≈110,000 deals) page 200 | 3.8 ms | 2.0 ms | OFFSET still walks 10,000 rows |
| D.2 | same, large workspace, stage 1 page 1 | 0.054 ms | 0.070 ms | Already cheap: pkey order, early stop |
| D.3 | Batch pending-item read (`… WHERE job_id AND status='pending' ORDER BY opportunity_id LIMIT 500 FOR UPDATE`) at 0 % | 0.170 ms | – | |
| D.3 | same at 90 % (41,462 finished items before the first pending) | **8.6 ms**, `Rows Removed by Filter: 41462`, 83,752 buffers | partial index `(job_id, opportunity_id) WHERE status='pending'`: **1.9 ms**. The index from DESIGN.md, `(job_id, id) WHERE status='pending'`: 8.8 ms, not used (the planner keeps the unique index because the query orders by `opportunity_id`) | Real states: 3.7–5.0 ms at 60 % (C, worker down); 7.8–13.3 ms after the last item (A, "pending read at end") |
| D.4 | Selection `INSERT INTO job_items … SELECT … ORDER BY id LIMIT 50001` (46,070 rows) | **737 ms**: Seq Scan on opportunities 35 ms; `Trigger for constraint job_items_job_id_fkey: time=278.106 calls=46070`; `Trigger for constraint job_items_opportunity_id_fkey: time=333.032 calls=46070` | index `(workspace_id, stage_id, id)`: 701 ms (Bitmap scan 13 ms; the FK triggers stay 290 + 321 ms) | 611 ms of the 737 are FK checks |
| D.5 | Batch deal lock + update (500 ids) | 0.44 ms + 2.8 ms (pkey) | – | Fine |
| D.6 | Health rate base query (`job_history`) | 0.118 ms (Seq Scan on job_history) | index `(job_id, id)`: 0.098 ms | Small today. `job_history` grows by ~105 rows per job and is never trimmed |

#### Table and index sizes

`run.mjs sizes` after one 46,473-item job on a fresh large seed (`d-sizes`):

| relation | of table | size |
|---|---|---|
| opportunities | table | 70 MB |
| opportunity_history | table | 42 MB |
| opportunity_history_pkey | opportunity_history | 12 MB |
| opportunities_pkey | opportunities | 11 MB |
| job_items | table | 6504 kB |
| job_items_job_id_opportunity_id_key | job_items | 2888 kB |
| job_items_pkey | job_items | 2056 kB |
| opportunity_history_one_per_job | opportunity_history | 1440 kB |
| jobs / job_history / stages / workspaces (each index) | | 16 kB |

`opportunities` has no secondary index at all. Its only index is the primary key.

## 4. Bottlenecks, ranked, with evidence and fix

### 1. Stale `job_items` statistics make the batch's job_items UPDATE quadratic (highest impact)

Evidence: A `a-stale-*`: the first 10 % of batches take 942 / 885 ms instead of 20–27 ms. The job takes 30.2 s instead of 23.3 s paced, and 10.5 s instead of 3.0 s unpaced. B: 2.66–2.81 s per batch for the first ~10 % in all four runs; the job takes 54–56 s paced (23 s alone) and 38 s unpaced (3 s alone); the API's manual move waits up to 2.5 s (max of `PUT`; `FOR NO KEY UPDATE` max 2,530 ms; lock sampler). D.1: `Nested Loop … Rows Removed by Join Filter: 25000000`, 3,216 ms.

Mechanism: after any finished job, autoanalyze records `job_items.status` with no `pending` values. For the next job, the planner estimates 1 pending row and joins `unnest(500 ids)` × a sequential scan of all pending items (≈46,000 × 500 comparisons). It recovers only when autovacuum analyzes `job_items` again (naptime 60 s, after 10 % of rows changed). In B that took about 10 % of the job. The bad plan runs inside the batch transaction, which already holds `FOR NO KEY UPDATE` locks on its 500 deals, so manual moves on those deals wait the full 2–3 s. `LOCK_TIMEOUT_MS` applies only to the worker, and the API sets no lock timeout.

This is the normal production state: every workspace after its first job. The fresh-stack runs in A are the optimistic case.

Fix: in `runSelection`, after the `INSERT INTO job_items … SELECT` and before the `COMMIT`, run `ANALYZE job_items`. ANALYZE is allowed in a transaction, and the statistics commit with the selection. What-if: 3,216 ms → 10.3 ms for the UPDATE. Extra cost per job: one ANALYZE of `job_items`. I did not time it in this round; it samples at most 30,000 rows (default_statistics_target 100). Belt and braces: write the UPDATE so its plan does not depend on that estimate, e.g. `WHERE ji.id = u.id AND ji.id = ANY($1::bigint[])` (45.9 ms in the same what-if), or lower `autovacuum_analyze_scale_factor` for `job_items`. Expected effect: under the B load, batches near the 250 ms pace from the first batch, the job near the 23 s seen alone (not measured), and manual-move waits bounded by a normal batch (20–45 ms in these runs). Optionally add `SET LOCAL lock_timeout` to the API's move so that a slow batch can never hold a user for seconds.

### 2. No index for listing a stage: the small workspace pays for the large one (isolation hole)

Evidence: the list query is 97.6 % of the top-15 statement time (B baseline: 166,708 of 170,764 ms). 3.66 billion `seq_tup_read` on `opportunities` in a 30 s baseline. Small workspace list p50 24.1–24.8 ms against 6.0 ms in the large workspace, with no job running. D.2: `Parallel Seq Scan … Rows Removed by Filter: 172130` × 3 workers, 10.1 ms → 0.047 ms with the index. Deep pages in the large workspace: 18.1 ms → 1.8 ms.

Mechanism: `opportunities` has only its primary key. The large workspace has the lowest ids, so its lists can walk the pkey and stop early. A small workspace's rows sit at the end of the id range, so the planner reads the whole table in parallel. A small tenant's list time grows with the size of the biggest tenant, which is the "different workspace" isolation goal. The same scan load also takes CPU from the bulk job (unpaced batches 37–46 ms under load against 20–25 ms alone).

Fix (a new migration):

```sql
CREATE INDEX CONCURRENTLY opportunities_workspace_stage_id ON opportunities (workspace_id, stage_id, id);
```

Expected effect: small-workspace list p50 from ~24 ms to the ~6 ms of the cheap large-workspace pages, or lower. Most of the database CPU used by lists is freed, which should also lower every other latency under load (not measured). The cost is one more index to update on every insert and on every `stage_id` change, including all 46,000 in a bulk job. `DESIGN.md` names this index only as a 10× fix for the selection. It is needed now for listing. Separately, the selection gains little from it (D.4: 737 → 701 ms), because the selection is dominated by FK checks (bottleneck 3).

### 3. Selection cost is mostly foreign-key checks

Evidence: D.4: of 737 ms, `job_items_job_id_fkey` takes 278 ms and `job_items_opportunity_id_fkey` takes 333 ms, both with 46,070 calls. Selection in A: 734–802 ms. In B: 1,051–1,194 ms (the reads take part of the shared CPU).

Mechanism: every inserted item runs two FK lookups with a `FOR KEY SHARE` lock: one on the same `jobs` row 46,070 times, one on each deal.

Fix options, by expected effect:
- Drop the FK `job_items.opportunity_id → opportunities`. Deals are never deleted (no delete API, `README` assumptions), and the item's deal id comes from the same `SELECT`. This removes about 333 ms. Keep the key-share lock behaviour only if it is needed. `DESIGN.md` describes it as a side effect, not a requirement.
- The `job_id` FK on a row inserted by the same statement is unavoidable per row as written. An alternative is to insert items with a deferrable FK, but deferred checks still run per row. Measure before choosing.

At 10× (500,000 items) the same costs scale linearly to about 7 s in one transaction (extrapolated, not measured). Paging the selection (already planned in `DESIGN.md` §6) bounds it.

### 4. The pending-item read walks finished items; the index named in DESIGN.md does not exist

Evidence: D.3: 0.17 ms at 0 % → 8.6 ms at 90 % (`Rows Removed by Filter: 41462`, 83,752 buffers). Real states: 3.7–5.0 ms at 60 % (C), 7.8–13.3 ms after the last item (A). pg_stat_statements mean over a job: 4.87 ms (alone, `a-raw-2`), 5.60–7.03 ms (under load, B). `DESIGN.md` §1 says the cheap-chunking index is `job_items (job_id, id) WHERE status = 'pending'`. `migrations/001_init.sql` does not create it (`LLD.md` §3.5: "No speed indexes yet"). In that shape it would not be used: the query orders by `opportunity_id` (what-if 8.8 ms, plan unchanged).

Fix:

```sql
CREATE INDEX CONCURRENTLY job_items_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending';
```

What-if at 90 %: 8.6 → 1.9 ms. Expected effect: about −3 to −6 ms per batch on average (15–25 % of the unpaced batch cost), nothing visible at the default pacing. It also makes `DESIGN.md` true. It matters more at 500,000 items, where the walk grows ten-fold (extrapolated).

### 5. Health and history growth (low)

`GET /jobs/{id}` on a running job adds a `pg_locks` check (0.18 ms mean) and a `job_history` query (0.10 ms mean, Seq Scan on `job_history`, 4,230–7,092 seq scans per B run). Fine today. `job_history` gains about 105 rows per 46,000-item job and is never trimmed, so the seq scan grows without bound. Fix: `CREATE INDEX job_history_job_id ON job_history (job_id, id)`. Expected effect: constant cost per health check, since the plan reads only the job's rows.

### 6. Burst after restart (known, low)

C timeline: after the restart, 4 batches (2,000 rows) commit in 73 ms, because the token bucket starts full. `DESIGN.md` §5 already lists this hole. Bucket state in the database (its "another week" item 3) fixes it.

### Not a bottleneck at this size

Batch deal lock and update (0.44 + 2.8 ms per 500), `opportunity_history` insert per batch (7.2 ms alone, 12.4–15.7 ms under load), the selection's read part (35 ms), POST and PUT paths (p95 ≈ 23–26 ms under 16 users, dominated by shared CPU). Pacing at 2,000 rows/s uses about 10 % of the measured raw capacity (21,000 rows/s alone).

## 5. Limits of this round

- Everything runs on one machine: the load generator on the host, and API, worker and Postgres in one Docker VM, sharing 11 cores. Latencies include the load generator's own CPU use. I did not record per-container CPU (`docker stats`), so I cannot say whether the API process or Postgres saturates first.
- B uses closed-loop users with no think time: it measures latency at saturation for 16 users, not at a fixed arrival rate.
- One machine, two runs per configuration. The spread between runs is in the tables. I did not compute confidence intervals.
- The fixes in section 4 are measured only as EXPLAIN what-ifs on a single statement. Their end-to-end effect on the job and on p95/p99 is expected, not measured. Round 2 should apply them and re-run `run-all.sh`.
- The selection's 0.73–0.80 s is measured on a freshly seeded table, seconds after the seed and before autovacuum. An earlier exploratory EXPLAIN on a table that had stood for some minutes gave 137 ms for the same selection. I did not repeat that under controlled conditions, so treat the warm-table selection time as unknown.
- A diagnostic stack with `auto_explain` (`docker-compose.autoexplain.yml`) was used only to capture the bad plan in bottleneck 1. Its timings are not in any table.
