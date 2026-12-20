# Performance round 2

Measured on commit `3358638` (branch `feat/bulk-stage-move-impl`), date 2026-12-20, compose project `bsmperf2`. This round re-runs the round 1 scenarios (`reports/03-performance-1.md`) with the same harness, method and parameters on the current HEAD. Since round 1, the HEAD adds `migrations/002_speed_indexes.sql` (4 indexes), a rewritten batch `UPDATE job_items` (`src/worker/batch.ts`), and a paged `GET /jobs/{id}/items` (`src/jobs/jobs.service.ts`).

Every round 2 number comes from a run I did in this round. Round 1 numbers are quoted from `reports/03-performance-1.md` and labelled "R1". Raw JSON is in `scripts/bench/results/round2/` (git-ignored, like round 1's results).

## Headline

| What | R1 (quoted) | Round 2 (measured) | Like-for-like? |
|---|---|---|---|
| Bulk move ~46,000 deals, default pacing (2,000 rows/s), alone | 23.3 / 23.3 s | 23.0 / 23.3 s | Yes |
| Same, pacing off | 2.9 / 3.0 s, 21,045 / 21,367 rows/s | 2.4 / 2.4 s, 27,734 / 27,835 rows/s | Yes |
| Same job after an earlier finished job (stale `job_items` stats), paced / unpaced | 30.2 s / 10.5 s (1 run each) | 23.0, 23.0 s / 2.5, 2.5 s (2 runs each) | Yes |
| Bulk move during closed-loop load, paced / unpaced | 55.7, 54.0 s / 38.1, 38.1 s | 23.2, 23.2 s / 3.2, 3.2 s | No: round 2 served 2.6x to 5.8x more requests in the same window (see B). Round 2 is the harder case |
| Interactive p95 / p99, all requests, during the paced job, at R1's request rate (736 req/s large + 350 req/s small) | Large 22.8 / 32.6 ms, small 39.0 / 52.4 ms (R1 closed loop, run 1) | Large 3.8 / 9.0 and 3.8 / 8.9 ms, small 3.7 / 10.0 and 3.6 / 9.0 ms (open loop, 2 runs) | Same request rate. Different generator: R1 was closed loop, round 2 open loop (stricter, see B.3) |
| Worst manual move (PUT) during the job, large workspace | 2,535 / 1,098 ms paced, 2,291 / 2,307 ms unpaced | 25.5 / 26.8 ms paced, 23.2 / 27.4 ms unpaced | Load is higher in round 2. Lock-wait samples went from 11–70 per run to 0 |
| Kill at ~60 %, worker down 5 s: kill to `completed` | 14.95 / 14.47 s | 14.52 / 14.73 s. Every correctness check passes | Yes |

Top remaining bottlenecks, ranked (section 4):

1. The single API process saturates one CPU core (about 106 % in `docker stats`) at about 3,900 req/s. This is the ceiling of the closed-loop runs. Postgres used about 1.8 of 11 cores at the same time.
2. The selection is one 0.74–0.95 s transaction. 589–620 ms of it is two foreign-key checks per inserted item. It is now about 31 % of the unpaced job.
3. The per-batch `opportunity_history` insert (7.4–9.7 ms mean) is the largest part of the unpaced batch (about 18 ms), and it runs three FK checks per row.
4. The new `UPDATE job_items` still depends on `job_items` statistics. With stale statistics, its plan walks every pending item of the job (`Rows Removed by Filter: 49501`). That is cheap at 50,000 items and grows linearly with job size.
5. Low: deep pages still walk OFFSET rows (about 2 ms at page 200), the token bucket still bursts 4 batches after a restart, and the selection is unchanged at 10x.

## 1. Setup and hardware

### Hardware (commands and raw output)

```
$ sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize
Apple M3 Pro
11
19327352832
$ docker info --format 'CPUs={{.NCPU}} Mem={{.MemTotal}} OS={{.OperatingSystem}} Kernel={{.KernelVersion}} Server={{.ServerVersion}}'
CPUs=11 Mem=8319303680 OS=Docker Desktop Kernel=7.0.14-linuxkit Server=29.10.2
$ node --version
v24.16.0
$ docker compose version
Docker Compose version v5.8.1
```

These match R1 exactly: 11 cores and 18 GiB on the host, 11 CPUs and 7.75 GiB in the Docker Desktop VM, no CPU limits on containers. The load generator runs on the host and shares the same cores. Host load average before the runs: 2.32 / 3.06 / 3.97 (`uptime`). No other compose project was running. One unrelated container (`bsm-dev-pg`, port 55432) was up and idle.

### Database

`PostgreSQL 16.16 on aarch64-unknown-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit`. Settings from `pg_settings` on the round 2 stack are identical to R1: shared_buffers 128 MB, work_mem 4 MB, effective_cache_size 4 GB, max_connections 100, max_parallel_workers_per_gather 2, random_page_cost 4, default_statistics_target 100, autovacuum naptime 60 s / analyze threshold 50 / scale factor 0.1, fsync and synchronous_commit on. The bench override adds the same settings as in R1: pg_stat_statements, track_io_timing, log_lock_waits, deadlock_timeout 200 ms.

### Application settings (worker env, read by the harness on every `fresh`)

```
API_POOL_SIZE=20  BATCH_SIZE=500  BULK_ROWS_PER_SEC=2000 (or 0)  LOCK_RETRY_DELAY_MS=200  LOCK_TIMEOUT_MS=2000
MAX_ATTEMPTS=5  MAX_JOB_ITEMS=50000  NODE_ENV=production  POLL_INTERVAL_MS=5000  RATE_WINDOW_SEC=30
SLICE_BATCHES=20  SLOW_BELOW_ROWS_PER_SEC=200  STUCK_AFTER_SEC=60  WORKER_SLOTS=4
```

These are the same as R1. Product code, migrations, compose files and harness logic were not changed in this round.

### Data and filter

Same as R1: `seed --size large` (500,000 deals in "Large workspace", Small workspaces 1–5 with 2,000–5,000 deals), filter `{stage: Discovery, status: open}`, target `Proposal Sent`. The filter matched between 45,576 and 46,306 deals across round 2 re-seeds. Each run reports its own `total_items`. Every measured run starts from `down -v` + `up` + `seed --size large` (`fresh`, 23.1–23.4 s in this round).

## 2. Commands

```bash
cd /Users/gaurav/Downloads/Personal/se-dev/high
export BENCH_PROJECT=bsmperf2 OUT=scripts/bench/results/round2
scripts/bench/compose.sh build --no-cache          # fresh image from HEAD 3358638
STEPS="c" scripts/bench/run-all.sh                 # C x2
STEPS="a b d" scripts/bench/run-all.sh             # A (paced x2, raw x2, stale x1 each), B x4, D
node scripts/bench/explain-fixes.mjs --repeat 3    # on the d-bulk stack (needs a finished 40k+ job)
# extra runs, same commands (bash):
#   stale x1 more each:  fresh --rows-per-sec {2000|0}; tiny; psql 'ANALYZE job_items'; bulk
#   D x1 more:           fresh; explain; bulk; explain-fixes.mjs --repeat 3; sizes
#   open loop x2:        fresh --rows-per-sec 2000; openloop --mode baseline (30 s); openloop --mode during
#   CPU diagnostic x1:   fresh; load --mode baseline --vus 8 --seconds 30, with `docker stats --no-stream` x8 in parallel
node scripts/bench/summarize.mjs scripts/bench/results/round2
BENCH_PROJECT=bsmperf2 scripts/bench/compose.sh down -v
```

Notes on method:

- `compose.sh` already takes `BENCH_PROJECT`. `fresh` runs `up` without `--build`. Because of that, I built the image once with `--no-cache` at the start, from the clean HEAD. I confirmed that the image carried migration 002: every plan below uses `opportunities_workspace_stage_id` and `job_items_pending`.
- The harness needed no fix. A first try at the extra runs failed at once because zsh does not word-split `$R`. It produced only empty files, which I removed, and I re-ran those steps under bash. No result in this report comes from that try.
- The open-loop generator is not part of the harness, and I did not add it to the repo (scope: report only). It reuses the harness's `workspaceShape`, `MIX`, `runBulk`, `jobMetrics`, `lockSampler` and `topStatements`. Its source is in the appendix. Only the pacing differs from `load.mjs`.

## 3. Results

### A. Bulk move, alone

Output of `summarize.mjs`, plus the two extra stale runs and the two D-step bulk runs in the same format:

| run | BULK_ROWS_PER_SEC | job_items stats | total_items | API wall (s) | client wall (s) | selection (ms) | batch phase (s) | rows/s (batch phase) | batch period first 10 % / middle / last 10 % (ms) | pending read at end (ms) |
|---|---|---|---|---|---|---|---|---|---|---|
| a-paced-1 | 2000 | never analyzed | 45614 | 23.0 | 23.3 | 760 | 22.3 | 2049 | 167.9 / 251.1 / 251.1 | 0.503 |
| a-paced-2 | 2000 | never analyzed | 46306 | 23.3 | 23.5 | 760.4 | 22.5 | 2058 | 167.2 / 250.4 / 251.3 | 0.513 |
| a-raw-1 | 0 | never analyzed | 46320 | 2.4 | 2.5 | 755.2 | 1.7 | 27734.2 | 22 / 18.7 / 15.3 | 0.509 |
| a-raw-2 | 0 | never analyzed | 45670 | 2.4 | 2.5 | 744 | 1.6 | 27835.2 | 21.1 / 18.5 / 17 | 0.427 |
| a-stale-2000 | 2000 | from earlier finished job | 45880 | 23.0 | 23.2 | 779 | 22.3 | 2061.9 | 166.8 / 250.3 / 250.7 | 0.479 |
| a-stale2-2000 | 2000 | from earlier finished job | 45576 | 23.0 | 23.1 | 757.1 | 22.3 | 2048.4 | 167 / 249.3 / 249.2 | 0.466 |
| a-stale-0 | 0 | from earlier finished job | 46306 | 2.5 | 2.7 | 801.8 | 1.7 | 27116.2 | 20.8 / 18.8 / 15.8 | 0.370 |
| a-stale2-0 | 0 | from earlier finished job | 45823 | 2.5 | 2.5 | 768.7 | 1.7 | 27095.3 | 20.3 / 20 / 15.8 | 1.057 |
| d-bulk | 2000 | never analyzed | 46239 | 23.3 | – | 803.4 | 22.5 | 2054 | – | – |
| d-bulk-2 | 2000 | never analyzed | 46101 | 23.4 | 23.4 | 835.2 | 22.5 | 2048.1 | 168 / 250.4 / 250.7 | 0.676 |

Every run ended `completed` with `skipped = 0` and `completed = total_items`.

- Paced, the job is bound by pacing, as in R1: 22.3–22.5 s of batches at 2,048–2,062 rows/s. The first 10 % period is 167 ms because the token bucket starts full (same as R1).
- Unpaced, the batch phase is 1.6–1.7 s, or 27,095–27,835 rows/s, against 21,045–21,367 in R1. Per batch: 20–22 ms early and 15–17 ms late (R1: 27–28 ms and 20–21 ms).
- The stale-statistics case from R1 bottleneck 1 is gone. The first 10 % of batches takes 20.3–20.8 ms unpaced (R1: 885.1 ms). The stale jobs finish in the same time as the fresh ones.
- The pending-item read after the last item is 0.37–1.06 ms (R1: 7.8–13.3 ms). It is now an index scan on `job_items_pending`.

Where the unpaced batch time goes (pg_stat_statements for one job alone, `a-raw-2`; calls / total ms / mean ms / max ms):

```
    1   740.3  740.30  740.3  INSERT INTO job_items ... SELECT ... FROM opportunities         (selection)
   92   679.0    7.38    9.6  INSERT INTO opportunity_history ... FROM unnest(...)              (batch)
91340   358.3    0.00    1.8  SELECT ... FROM ONLY opportunities x ... FOR KEY SHARE            (FK checks: selection + history)
   92   332.1    3.61    6.4  UPDATE job_items SET status = CASE ... WHERE id = ANY($1)         (batch)
91445   317.1    0.00    0.0  SELECT ... FROM ONLY jobs x ... FOR KEY SHARE                     (FK checks: selection + history)
   92   279.3    3.04    4.6  UPDATE opportunities SET stage_id = $1 ... WHERE id = ANY($3)     (batch)
45672    54.0    0.00    0.0  SELECT ... FROM ONLY stages x ... FOR KEY SHARE                   (FK check: history)
   92    41.6    0.45    0.6  SELECT ... FROM opportunities WHERE id = ANY($1) ... FOR NO KEY UPDATE
   93    21.6    0.23    0.4  SELECT ... FROM job_items WHERE job_id=$1 AND status='pending' ... FOR UPDATE
```

R1 for the same job alone (`a-raw-2`, quoted): pending read mean 4.87 ms, `UPDATE job_items` mean 4.86 ms, history insert mean 7.23 ms. Round 2: pending read 0.23 ms, item update 3.61 ms, history insert 7.38 ms. In `a-stale2-0` the item update is 4.18 ms mean, max 6.9 ms. R1 `a-stale-0`: 88.45 ms mean, max 1,978.6 ms.

### B. Interactive requests during the bulk run (closed loop, same as R1)

Same harness and mix as R1: 8 virtual users per workspace, no think time, 60 % list, 25 % move, 10 % create, 5 % job read. Large = "Large workspace", small = "Small workspace 5". The baseline is 30 s without a job, on the same stack, right before the "during" run. Values are n, req/s, error %, and p50 / p95 / p99 / max in ms.

#### B.1 Default pacing, run 1: job 45,739 items (45,277 completed, 462 skipped), job wall 23.2 s, batch phase 2,055.6 rows/s; health seen {"queued":5,"progressing":108,"waiting_for_worker":1,"done":1}; lock-wait samples 0/252

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max | during n | during rps | during err % | during p50 / p95 / p99 / max |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 57982 | 1932.5 | 0 | 3.2 / 8.2 / 11.1 / 52.6 | 45305 | 1943.1 | 0 | 3.2 / 8 / 10.6 / 25.5 |
| large | create | 5815 | 193.8 | 0 | 5.8 / 9.4 / 12.6 / 30.4 | 4486 | 192.4 | 0 | 5.7 / 9.1 / 11.9 / 21.3 |
| large | job | 2959 | 98.6 | 0 | 2.3 / 4.3 / 6.7 / 26.5 | 2302 | 98.7 | 0 | 4 / 6.7 / 8.6 / 11.7 |
| large | list | 34752 | 1158.2 | 0 | 2.6 / 5.1 / 7.2 / 39.6 | 27145 | 1164.3 | 0 | 2.5 / 5 / 6.8 / 17.1 |
| large | move | 14456 | 481.8 | 0 | 6.4 / 10.1 / 13.5 / 52.6 | 11372 | 487.7 | 0 | 6.3 / 9.9 / 12.4 / 25.5 |
| small | ALL | 59573 | 1985.5 | 0 | 3 / 8.2 / 11.1 / 56.4 | 47390 | 2032.6 | 0 | 2.9 / 7.9 / 10.5 / 23.4 |
| small | create | 6127 | 204.2 | 0 | 5.8 / 9.4 / 12.4 / 49.2 | 4810 | 206.3 | 0 | 5.7 / 9.3 / 11.5 / 23.4 |
| small | job | 2918 | 97.3 | 0 | 2.3 / 4.2 / 6.6 / 19.3 | 2304 | 98.8 | 0 | 2.2 / 3.9 / 6.2 / 11.3 |
| small | list | 35811 | 1193.5 | 0 | 2.5 / 4.3 / 6.7 / 40.3 | 28274 | 1212.7 | 0 | 2.4 / 4.1 / 6.5 / 14.3 |
| small | move | 14717 | 490.5 | 0 | 6.4 / 10.1 / 13.2 / 56.4 | 12002 | 514.8 | 0 | 6.2 / 9.7 / 12.3 / 23.4 |

#### B.2 Default pacing, run 2: job 45,704 items (45,265 completed, 439 skipped), job wall 23.2 s, batch phase 2,054 rows/s; health seen {"queued":5,"progressing":109,"done":1}; lock-wait samples 0/253

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max | during n | during rps | during err % | during p50 / p95 / p99 / max |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 58581 | 1952.4 | 0 | 3.1 / 8.2 / 10.9 / 52.9 | 45517 | 1951.8 | 0 | 3.2 / 7.9 / 10.5 / 26.8 |
| large | create | 5823 | 194.1 | 0 | 5.8 / 9.3 / 12.2 / 23.1 | 4488 | 192.4 | 0 | 5.7 / 9.2 / 12.1 / 25.9 |
| large | job | 2963 | 98.8 | 0 | 2.3 / 4.3 / 6.5 / 13.3 | 2272 | 97.4 | 0 | 4 / 6.9 / 8.9 / 13.3 |
| large | list | 35264 | 1175.3 | 0 | 2.6 / 5.1 / 7.2 / 29.3 | 27449 | 1177 | 0 | 2.5 / 5 / 7 / 16.7 |
| large | move | 14531 | 484.3 | 0 | 6.3 / 10 / 13.3 / 52.9 | 11308 | 484.9 | 0 | 6.2 / 9.8 / 12.5 / 26.8 |
| small | ALL | 60136 | 2004.2 | 0 | 2.9 / 8.1 / 10.9 / 50.4 | 47624 | 2042.1 | 0 | 2.9 / 7.8 / 10.6 / 26.9 |
| small | create | 5915 | 197.1 | 0 | 5.8 / 9.3 / 12.5 / 22.3 | 4832 | 207.2 | 0 | 5.7 / 9.1 / 12.1 / 22.2 |
| small | job | 3080 | 102.7 | 0 | 2.3 / 4.3 / 6.6 / 10.1 | 2415 | 103.6 | 0 | 2.2 / 3.8 / 6.3 / 9.2 |
| small | list | 36169 | 1205.4 | 0 | 2.5 / 4.4 / 6.6 / 44.7 | 28521 | 1223 | 0 | 2.4 / 4.1 / 6.5 / 13.4 |
| small | move | 14972 | 499 | 0 | 6.3 / 10.2 / 13.1 / 50.4 | 11856 | 508.4 | 0 | 6.2 / 9.9 / 12.6 / 26.9 |

#### B.3 Pacing off, run 1: job 45,875 items (45,804 completed, 71 skipped), job wall 3.2 s, batch phase 20,614 rows/s; health seen {"queued":5,"progressing":11,"done":1}; lock-wait samples 0/52

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max | during n | during rps | during err % | during p50 / p95 / p99 / max |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 58691 | 1956.1 | 0 | 3.1 / 8.1 / 10.8 / 56.3 | 5702 | 1738.6 | 0 | 3.6 / 9.3 / 13 / 23.7 |
| large | create | 5702 | 190 | 0 | 5.7 / 9.2 / 12.3 / 38.9 | 566 | 172.6 | 0 | 6.4 / 10.7 / 15.1 / 23.7 |
| large | job | 2913 | 97.1 | 0 | 2.3 / 3.8 / 6.5 / 10.6 | 290 | 88.4 | 0 | 4.1 / 7.8 / 11 / 11.8 |
| large | list | 35004 | 1166.6 | 0 | 2.6 / 5.1 / 7.3 / 49.9 | 3390 | 1033.7 | 0 | 2.8 / 5.5 / 7.9 / 20.6 |
| large | move | 15072 | 502.3 | 0 | 6.3 / 9.9 / 13.2 / 56.3 | 1456 | 444 | 0 | 6.9 / 11.6 / 17.2 / 23.2 |
| small | ALL | 60842 | 2027.8 | 0 | 2.9 / 8 / 10.7 / 48.2 | 5991 | 1826.7 | 0 | 3.2 / 9.1 / 12.8 / 25.8 |
| small | create | 5948 | 198.2 | 0 | 5.7 / 9.3 / 12.3 / 48.2 | 545 | 166.2 | 0 | 6.2 / 11.1 / 13.4 / 19.8 |
| small | job | 3061 | 102 | 0 | 2.3 / 4 / 6.5 / 41.1 | 284 | 86.6 | 0 | 2.4 / 4.6 / 6.7 / 13.1 |
| small | list | 36688 | 1222.7 | 0 | 2.4 / 4.2 / 6.6 / 41.1 | 3633 | 1107.8 | 0 | 2.7 / 4.7 / 7 / 12.7 |
| small | move | 15145 | 504.8 | 0 | 6.3 / 9.8 / 13.1 / 47.9 | 1529 | 466.2 | 0 | 6.9 / 11.6 / 17.9 / 25.8 |

#### B.4 Pacing off, run 2: job 45,788 items (45,709 completed, 79 skipped), job wall 3.2 s, batch phase 19,904.7 rows/s; health seen {"queued":5,"progressing":11,"done":1}; lock-wait samples 0/52

| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max | during n | during rps | during err % | during p50 / p95 / p99 / max |
|---|---|---|---|---|---|---|---|---|---|
| large | ALL | 59492 | 1982.5 | 0 | 3.1 / 7.9 / 10.6 / 52.9 | 5707 | 1739.7 | 0 | 3.6 / 9.3 / 13.3 / 27.4 |
| large | create | 6008 | 200.2 | 0 | 5.7 / 9 / 11.3 / 44.7 | 554 | 168.9 | 0 | 6.3 / 10.9 / 15.4 / 21.2 |
| large | job | 2962 | 98.7 | 0 | 2.2 / 4 / 6.3 / 22.2 | 297 | 90.5 | 0 | 4.2 / 7.7 / 10 / 12.9 |
| large | list | 35615 | 1186.8 | 0 | 2.5 / 5.1 / 7.1 / 30.7 | 3418 | 1041.9 | 0 | 2.7 / 5.4 / 7.7 / 14.6 |
| large | move | 14907 | 496.8 | 0 | 6.2 / 9.8 / 12.3 / 52.9 | 1438 | 438.4 | 0 | 6.9 / 11.9 / 17.6 / 27.4 |
| small | ALL | 61640 | 2054.1 | 0 | 2.8 / 7.8 / 10.5 / 44.4 | 5932 | 1808.3 | 0 | 3.2 / 9.3 / 13 / 26.5 |
| small | create | 6177 | 205.8 | 0 | 5.7 / 9.1 / 11.4 / 23.4 | 594 | 181.1 | 0 | 6.5 / 11.7 / 17.9 / 22.2 |
| small | job | 3165 | 105.5 | 0 | 2.2 / 3.6 / 6.5 / 41.9 | 285 | 86.9 | 0 | 2.4 / 4 / 6.2 / 6.8 |
| small | list | 37091 | 1236 | 0 | 2.4 / 4.1 / 6.5 / 44.4 | 3556 | 1084 | 0 | 2.7 / 4.7 / 6.7 / 14.1 |
| small | move | 15207 | 506.8 | 0 | 6.3 / 9.9 / 12.7 / 44 | 1497 | 456.3 | 0 | 7 / 11.6 / 18.9 / 26.5 |

The unpaced "during" window is short: 3.2–3.3 s of job, so about 5,700–6,000 requests per workspace. Its p99 and max rest on about 57–60 samples above p99.

What the closed-loop runs show:

- **Throughput changed, so these latencies are not comparable to R1.** With the same 16 users, round 2 serves about 1,930–2,050 req/s per workspace. R1 served 814–821 (large) and 384–392 (small) at baseline. That is 2.4x more in the large workspace and 5.1x more in the small one. In a closed loop, faster responses mean more requests. Each run therefore pushes much harder load than R1 and still has lower latency.
- **Paced job under load runs on pace.** The job takes 23.2 s with load, the same as alone (23.0–23.3 s). R1 took 54.0–55.7 s. The batch period is 166.6–166.7 / 250 / 250 ms (first / middle / last 10 %). The largest gap between batches is 251 ms. `health` never showed `slow` (R1: 114–120 polls). One poll in run 1 showed `waiting_for_worker`, at a slice end. I did not investigate it further.
- **Unpaced job under load:** 3.2 s and 19,905–20,614 rows/s, against 2.4 s alone. Batches take 26.5–31 ms early and 21–22 ms late (alone: 20–22 and 15–17 ms). R1: 38.1 s.
- **Same workspace, paced:** p95 / p99 during vs baseline are 8.0 / 10.6 vs 8.2 / 11.1 ms (run 1) and 7.9 / 10.5 vs 8.2 / 10.9 ms (run 2). That is no measurable cost. Max 25.5 / 26.8 ms. `GET /jobs/{id}` p50 rises from 2.3 to 4.0 ms, because it now targets a running job and runs the health queries.
- **Same workspace, unpaced:** p95 +1.2 to +1.4 ms, p99 +2.2 to +2.7 ms, at 11 % lower req/s (1,739 vs 1,956–1,983). This is the price of running the job at full speed. It is small and short (3.2 s).
- **Different workspace:** paced, p95 / p99 7.9 / 10.5 and 7.8 / 10.6 ms vs baseline 8.2 / 11.1 and 8.1 / 10.9 ms. That is no measurable effect. Unpaced: p95 +1.1 / +1.5 ms, p99 +2.1 / +2.5 ms. The small workspace's list p50 is now 2.4–2.5 ms at baseline (R1: 24.1–24.8 ms). R1 bottleneck 2, where the small tenant paid for the large one, is fixed.
- **Lock waits:** 0 samples in all 4 "during" runs (R1: 11–70 samples per run, max 2 waiting). The worst PUT is 23–27 ms (R1: 1.1–2.5 s).
- **Selection phase** (about 0.9 s of each "during" window): large p95 / p99 8.7–9.3 / 11–14.3 ms, small 8.7–9.0 / 11.5–13.4 ms. That is about the baseline.
- 0 errors in every run.

#### B.5 Open loop at R1's achieved request rate (the like-for-like latency comparison)

Fixed arrival rate, no coordinated omission: requests are sent on a fixed schedule whatever the latency. Latency is measured from the scheduled send time, and service time is the plain HTTP time. The rates are R1's "during" rates for paced run 1: **736 req/s large + 350 req/s small** (R1: 735.8 and 352.7). Same mix, page choice, id choice and job target as `load.mjs`. Default pacing. Two runs, each on a fresh stack, each with a 30 s baseline then a "during" window from submit to completion. Peak requests in flight: 38–41 at baseline, 17 during.

| run | workspace | phase | n | req/s | err % | p50 / p95 / p99 / max (ms, from schedule) | service p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|---|
| 1 | large | baseline | 22080 | 736 | 0 | 2 / 3.9 / 10.1 / 74 | 1.1 / 2.5 / 5.7 / 73.9 |
| 1 | large | during | 17091 | 736 | 0 | 1.9 / 3.8 / 9 / 20.8 | 1.1 / 2.4 / 4.6 / 20.3 |
| 1 | small | baseline | 10500 | 350 | 0 | 2.1 / 3.8 / 10.9 / 68.4 | 1.2 / 2.2 / 5.6 / 67.1 |
| 1 | small | during | 8127 | 350 | 0 | 2 / 3.7 / 10 / 25.3 | 1.1 / 2.1 / 4.4 / 24.4 |
| 2 | large | baseline | 22080 | 736 | 0 | 2 / 3.9 / 8.7 / 58.9 | 1.2 / 2.5 / 4.9 / 57.9 |
| 2 | large | during | 17200 | 736 | 0 | 1.9 / 3.8 / 8.9 / 20.3 | 1.1 / 2.3 / 4.9 / 16.9 |
| 2 | small | baseline | 10500 | 350 | 0 | 2.1 / 3.9 / 9.1 / 52.8 | 1.2 / 2.3 / 4.9 / 52.1 |
| 2 | small | during | 8179 | 350 | 0 | 2 / 3.6 / 9 / 19.1 | 1.1 / 2 / 4.4 / 15.5 |

Per endpoint, during, run 1 (p95 / p99 from schedule): large list 3.6 / 7.9, move 3.9 / 10.9, create 4.1 / 11.2, job 3.5 / 9.8; small list 3.3 / 8.7, move 4.2 / 11.2. Run 2 has the same shape (raw JSON).

Jobs in these runs: 45,837 and 46,052 items, wall 23.1 and 23.3 s, 2,060 and 2,047 rows/s, batch period 166.6–166.8 / 250–250.3 / 249.9–250 ms, lock-wait samples 0/251 and 0/253. `docker stats` during the job (12 samples, about 2 s apart; 100 % = 1 core): db mean 49 % (max 116–119 %), api 31–32 % (max 36–40 %), worker 1 % (max 3–4 %).

The baseline max values (53–74 ms) are higher than the "during" max values. They come from the first requests after the generator starts (connection setup). I did not trim them.

### C. Kill and resume

`run.mjs kill --at 0.6 --down-ms 5000`, default pacing, no other load. Same method and proof SQL as R1.

| run | total_items | processed when killed | kill->restart (ms) | last commit before -> first batch after (ms) | restart -> completed (ms) | kill -> completed (ms) | job wall (s) | completed + skipped = total | pending | history rows = completed | completed without exactly 1 history row | history for skipped | completed not in target | other deals changed |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 46252 | 28500 | 6104 | 6271 | 8420 | 14524 | 28.6 | true | 0 | true (46252) | 0 | 0 | 0 | 0 |
| 2 | 46065 | 28500 | 6308 | 6282 | 8424 | 14732 | 28.6 | true | 0 | true (46065) | 0 | 0 | 0 | 0 |

Raw proof of run 1:

```
job:   status completed, total_items 46252, completed 46252, skipped 0, counters_add_up true
items: job_items 46252, pending 0, completed 46252, skipped 0
history: history_rows_for_job 46252, distinct_deals 46252
completedWithoutExactlyOneHistory 0   historyForSkipped 0   historyOutsideItems 0
completedNotInTarget 0   completedNotFromSnapshotStage 0
otherDealsChanged 0   dealsAddedOrRemoved 0
```

Run 2 has the same shape with 46,065. While the worker was down: job `in_progress`, completed 28,500, items `completed 28500 / pending 17752` (run 1) and `28500 / 17565` (run 2). The counters equal the committed item rows. `docker compose kill` took 224 / 379 ms. The worker claimed the job 157 / 163 ms after `compose start`. The pending read while down took 0.517 / 0.493 ms (R1 at 60 %: 3.7–5.0 ms).

Commit timeline around the kill (run 1, `job_history`):

```
id 65  processed 28500  14:56:57.002   last batch before the kill
id 66  processed 28500  14:57:03.271   attempts 1 (claim after restart)
id 67  processed 29000  14:57:03.273
id 68  processed 29500  14:57:03.298
id 69  processed 30000  14:57:03.318
id 70  processed 30500  14:57:03.338   4 batches in 65 ms: the bucket starts full (same as R1)
id 71  processed 31000  14:57:03.524   back on pace
```

The time to completion is the same as R1, because it is set by the 5 s planned downtime, container start and pacing. None of those changed. Correctness holds in both runs.

### D. Database view

#### Top statements (pg_stat_statements, B.1: paced job + closed-loop load, about 25 s window)

```
calls   total_ms  mean_ms  max_ms  query
60016   12436.9     0.21    13.4   SELECT d.id, ... FROM stages s LEFT JOIN LATERAL (... opportunities ...)   GET /opportunities
23122    1416.6     0.06     1.1   UPDATE opportunities SET stage_id = $2 ... WHERE id = $1                   PUT
33153    1259.1     0.04     1.2   INSERT INTO opportunity_history ... VALUES (...)                           PUT/POST
    1     889.6   889.59   889.6   INSERT INTO job_items ... SELECT ... FROM opportunities                    selection
   92     847.0     9.21    25.0   INSERT INTO opportunity_history ... FROM unnest(...)                       batch
124169    806.8     0.01     0.6   SELECT 1 FROM ONLY opportunities x ... FOR KEY SHARE                       FK checks (nested)
35274     713.6     0.02     1.4   SELECT o.id, ... (read one deal after create/move)
10031     516.6     0.05     0.4   INSERT INTO opportunities ...                                              POST
25243     513.4     0.02     3.3   SELECT stage_id, status FROM opportunities ... FOR NO KEY UPDATE          PUT (lock)
   92     454.2     4.94     9.3   UPDATE job_items SET status = CASE ... WHERE id = ANY($1)                  batch
```

Compared with R1 B run 1 paced (quoted): the list query was 37,489 calls, 349,590.7 ms total, 9.33 ms mean. It is now 60,016 calls, 12,436.9 ms, 0.21 ms mean. The batch's `UPDATE job_items` was 382.85 ms mean, max 3,234.4 ms. It is now 4.94 ms mean, max 9.3 ms. The API's `FOR NO KEY UPDATE` max was 2,530.4 ms and is now 3.3 ms. In the 30 s closed-loop baseline (`b-baseline-2000-1`), the list query is 12,700 of the 18,542 ms top-15 total (68 %; R1 97.6 %).

Table access in the same window (pg_stat_user_tables): `opportunities seq_scan 0` (idx_scan 357,695). R1 had 32,829 seq scans reading 6.4 billion tuples. `job_items` and `job_history` also have 0 seq scans. The only seq scans left are on `stages` (205,166 scans, about 52 rows each). It is a 72-row table and costs microseconds per scan.

#### Lock waits

0 samples with a waiting session in every round 2 run: 4 closed-loop "during", 4 closed-loop baselines, 2 open-loop "during", 2 open-loop baselines (100 ms sampler). R1 saw the API's `FOR NO KEY UPDATE` wait on a batch in 11–83 samples per "during" run.

#### EXPLAIN (ANALYZE, BUFFERS) of the hot statements

`run.mjs explain` (2 runs on fresh stacks: `d-explain`, `d-explain-2`) and `explain-fixes.mjs --repeat 3` (2 runs, each after a finished 46,000-item job). Every case runs in a transaction that is rolled back. Execution times as printed by Postgres:

| # | Statement | R1 as-is (quoted) | Round 2 as-is | Plan now |
|---|---|---|---|---|
| D.1 | Selection `INSERT INTO job_items … SELECT` (~46,000 rows) | 737 ms, FK triggers 278 + 333 ms | 785.5 / 743.8 ms (explain), 786–853 ms (explain-fixes, 6 runs) | Bitmap scan on `opportunities_workspace_stage_id`, 17.5 ms. FK triggers `job_items_job_id_fkey` 297.8 / 278.8 ms and `job_items_opportunity_id_fkey` 321.2 / 310.2 ms: 589–619 ms of the total |
| D.2 | List, small workspace 5, stage 1, page 1 | 10.1 ms (parallel seq scan) | 0.075 / 0.071 ms | Index scan `opportunities_workspace_stage_id` |
| D.2 | List, large, stage 9 page 100 | 18.1 ms | 2.035 / 2.183 ms | Same index, walks 5,001 entries for OFFSET |
| D.2 | List, large, stage 1 page 200 | 3.8 ms | 2.016 / 1.802 ms | Same index, walks 10,001 entries for OFFSET |
| D.2 | List, large, stage 1 page 1 | 0.054 ms | 0.064 / 0.043 ms | Same index |
| D.3 | Pending-item read at 0 % / 90 % | 0.170 / 8.6 ms | 0.184 / 2.177 ms (explain). Real states: 0.23 ms mean over a job (pg_stat), 0.49–0.52 ms at 60 % (C), 0.37–1.06 ms after the last item (A) | Index scan `job_items_pending`. The 90 % case updates items inside the same transaction, so their old index entries are still visited. That is why the in-transaction case is slower than the real states |
| D.4 | Batch `UPDATE job_items` (new statement), 500 items, stats taken while only finished items existed | Old statement: 3,216 ms | 16.9–20.1 ms (explain-fixes, 6 runs) | `Index Scan using job_items_pending … (rows=1 estimated, 500 actual) … Rows Removed by Filter: 49501`. It walks every pending item of the job and filters on `id = ANY`. The same statement on a stack without migration 002: 8.4–11.0 ms. In real runs: 3.61–5.18 ms mean, max 9.3 ms (pg_stat). The in-transaction case is inflated: its FK triggers fire (3.5–4.6 ms each) only because the items were inserted in the same transaction |
| D.5 | Batch deal lock + update (500 ids) | 0.44 + 2.8 ms | 0.583 + 3.965 ms | pkey. The update now also maintains `opportunities_workspace_stage_id` (`stage_id` changes). Real: 3.03–4.51 ms mean (pg_stat) |
| D.6 | Health rate base with 1,000,000 `job_history` rows | – | 0.082–0.173 ms with `job_history_job_id_id`; 21.8–22.8 ms without | Index scan |
| D.7 | `GET /jobs/{id}/items` page 200, after 300k older items | – | New shape 0.99–1.07 ms; old shape 7.9–8.6 ms (both with 002) | Paged item read before the joins |

#### Table and index sizes

`run.mjs sizes` after one job on a fresh large seed (`d-sizes`; `d-sizes-2` gives the same values within a few kB):

| relation | of table | size |
|---|---|---|
| opportunities | table | 70 MB |
| opportunity_history | table | 42 MB |
| opportunities_workspace_stage_id | opportunities | 38 MB |
| opportunity_history_pkey | opportunity_history | 12 MB |
| opportunities_pkey | opportunities | 11 MB |
| job_items | table | 6664 kB |
| job_items_job_id_opportunity_id_key | job_items | 2872 kB |
| job_items_job_id_id | job_items | 2872 kB |
| job_items_pkey | job_items | 2040 kB |
| opportunity_history_one_per_job | opportunity_history | 1440 kB |
| job_items_pending | job_items | 1440 kB |
| job_history_job_id_id / job_history_pkey | job_history | 16 kB each |

The new list index is 38 MB, 3.5x the primary key, for 3 bigint columns. The seed inserts deals in random stage order, so this index is built by page splits. I expect the fill to be low, but I did not run `pgstattuple` to confirm it. `job_items` now has 4 indexes (R1: 2).

### CPU diagnostic: what saturates in the closed loop

One extra run (`cpu-closed-baseline`): closed-loop baseline, 8 + 8 users, 30 s. It reached 1,926 + 1,976 req/s, with p95 8.2 / 8.2 ms. `docker stats --no-stream` was taken 8 times during it (100 % = 1 core):

```
bsmperf2-api-1     mean 106.5 %   max 115.1 %
bsmperf2-db-1      mean 181.4 %   max 188.3 %
bsmperf2-worker-1  mean   0.0 %
```

The API is one Node.js process, so about 100 % is its ceiling for JavaScript work. A little more shows up from libuv and GC threads. Postgres is at about 1.8 of 11 cores. So the closed-loop rate (about 3,900 req/s) is set by the API process, not by the database or the job. This is one run, so treat it as diagnostic.

## 4. Before / after

R1 values are quoted from `reports/03-performance-1.md`. "LfL" says whether the comparison is like-for-like: same scenario, method, parameters and load.

| metric | R1 | round 2 | change | LfL |
|---|---|---|---|---|
| A paced wall, fresh stats (s) | 23.3 / 23.3 | 23.0 / 23.3 | about 0 (bound by pacing) | yes |
| A paced batch rate (rows/s) | 2,049.5 / 2,054.8 | 2,049 / 2,058 | about 0 | yes |
| A unpaced wall (s) | 2.9 / 3.0 | 2.4 / 2.4 | −0.5 to −0.6 s (−17 to −20 %) | yes |
| A unpaced batch rate (rows/s) | 21,045 / 21,367 | 27,734 / 27,835 | +30 to +32 % | yes |
| A unpaced batch period first / last 10 % (ms) | 27 / 20.5, 27.7 / 19.8 | 22 / 15.3, 21.1 / 17 | −5 to −6 ms early, −3 to −5 ms late | yes |
| A selection alone (ms) | 733.8–790.6 | 744–760 (fresh stats), 757–802 (stale) | about 0 | yes |
| A stale stats, paced wall (s) | 30.2 (1 run) | 23.0 / 23.0 | −7.2 s (−24 %) | yes |
| A stale stats, unpaced wall (s) | 10.5 (1 run) | 2.5 / 2.5 | −8.0 s (−76 %) | yes |
| A stale stats, first-10 % batch period, unpaced (ms) | 885.1 | 20.8 / 20.3 | −98 % | yes |
| A pending read after last item (ms) | 7.8–13.3 | 0.37–1.06 | −86 to −97 % | yes |
| B paced job wall under closed-loop load (s) | 55.7 / 54.0 | 23.2 / 23.2 | −57 to −58 % | no: round 2 load is 2.6x (large) / 5.8x (small) R1's request rate |
| B unpaced job wall under closed-loop load (s) | 38.1 / 38.1 | 3.2 / 3.2 | −92 % | no: same reason |
| B closed-loop baseline throughput, large / small (req/s) | 820.9 / 391.5 (run 1) | 1,932.5 / 1,985.5 (run 1) | +135 % / +407 % | yes (same 16 users), and it is the reason latencies below are not LfL |
| B closed-loop "during" large ALL p95 / p99 (ms), paced | 22.8 / 32.6, 23.0 / 33.1 | 8.0 / 10.6, 7.9 / 10.5 | −65 % / −68 % at 2.6x the rate | no |
| B closed-loop "during" small ALL p95 / p99 (ms), paced | 39.0 / 52.4, 39.4 / 52.4 | 7.9 / 10.5, 7.8 / 10.6 | −80 % at 5.8x the rate | no |
| B at R1's request rate (736 + 350 req/s), "during", large ALL p95 / p99 (ms) | 22.8 / 32.6 (closed loop) | 3.8 / 9.0, 3.8 / 8.9 (open loop) | −83 % / −72 to −73 % | same rate; open loop vs closed loop (open loop is the stricter measure) |
| same, small ALL p95 / p99 (ms) | 39.0 / 52.4 (closed loop) | 3.7 / 10.0, 3.6 / 9.0 (open loop) | −91 % / −81 to −83 % | same as above |
| B small list p50 at baseline (ms) | 24.1–24.8 | 2.4–2.5 (closed loop, 4 runs) | −90 % | no (higher load in round 2) |
| B effect of the paced job on same-workspace p95 (during − baseline, ms) | +1.7, +1.6 | −0.2, −0.3 (closed), −0.1, −0.1 (open) | job cost no longer measurable | within-round comparison, yes |
| B effect of the paced job on other-workspace p95 (ms) | +5.2, +4.6 | −0.3, −0.3 (closed), −0.1, −0.3 (open) | no longer measurable | within-round, yes |
| B max PUT during the job, large (ms) | 2,535 / 1,098 (paced), 2,291 / 2,307 (unpaced) | 25.5 / 26.8 (paced), 23.2 / 27.4 (unpaced) | −99 % | no (higher load in round 2), but the cause (lock waits) is gone |
| B lock-wait samples per "during" run | 70, 11, 63, 41 | 0, 0, 0, 0 (+ 0, 0 open loop) | gone | yes (same sampler) |
| B `health = slow` polls during a paced job | 120 / 114 | 0 / 0 | gone | yes |
| C kill → completed (ms) | 14,951 / 14,468 | 14,524 / 14,732 | about 0 | yes |
| C commit gap (ms) | 6,523 / 6,405 | 6,271 / 6,282 | −0.1 to −0.25 s (docker timing) | yes |
| C job wall (s) | 28.6 / 28.4 | 28.6 / 28.6 | 0 | yes |
| C correctness proof | all pass | all pass | – | yes |
| D list query mean under load (ms) | 9.33 | 0.21 | −98 % | no (different call mix and rate), but per statement |
| D batch `UPDATE job_items` mean / max under load (ms) | 382.85 / 3,234.4 | 4.94 / 9.3 | −99 % | per statement |
| D `opportunities` seq scans in a "during" window | 32,829 (6.4 B tuples) | 0 | gone | yes (same counter) |
| D selection EXPLAIN (ms) | 737 | 785.5 / 743.8 | about 0 to +7 % | yes |

## 5. Remaining bottlenecks, ranked

### 1. One API process is the throughput ceiling

Evidence: the CPU diagnostic shows the api container at 106.5 % mean (max 115 %) while Postgres is at 181 % of 11 cores and the worker is idle. The closed loop flattens at about 3,900 req/s total, and the two workspaces get the same req/s (1,926 vs 1,976). That fits one shared event loop rather than per-tenant database cost. At R1's rate (1,086 req/s, open loop), the API uses about 31–36 % and latency p99 is under 11 ms.

Effect: with more users, every endpoint's latency grows together, whichever workspace sends the load. That is an isolation hole one level above the database. A noisy tenant can fill the event loop, and the bulk job cannot.

Fix: run several API processes. Options are Node `cluster`, or `deploy.replicas` with a small proxy in compose. Then re-run B with more virtual users to find the next limit. Optionally add per-workspace request rate limiting at the API, so one tenant cannot use the whole process. Expected (not measured): throughput scales close to linearly until Postgres CPU (about 1.8 cores at 3,900 req/s) becomes the limit.

### 2. The selection is one transaction of about 0.75–0.95 s, mostly foreign-key checks

Evidence: D.1: 743.8–853 ms, of which `job_items_job_id_fkey` takes 278.8–312.9 ms and `job_items_opportunity_id_fkey` 310.2–339.9 ms, with 46,038–46,101 calls each. The read itself takes 17.5 ms. In A it is 744–835 ms (31 % of the 2.4 s unpaced job). Under load it is 892–947 ms. Migration 002 did not shorten it: the read was never the cost (R1 D.4 already said so). The two new `job_items` indexes add maintenance to every insert (explain-fixes: 786–853 ms with 002 vs 794–808 ms without, which is within noise).

Fix, as R1 bottleneck 3 proposed:

- Drop the FK `job_items.opportunity_id → opportunities`. Deals are never deleted, and the id comes from the same `SELECT` (about −310 ms).
- Keep `job_id`, or validate it once in the statement. Page the selection for the 10x case (`DESIGN.md` §6). At 500,000 items this transaction would be about 8–9 s if it scales linearly (extrapolated, not measured).

### 3. The per-batch history insert is the largest part of an unpaced batch

Evidence: `a-raw-2`: the `INSERT INTO opportunity_history … FROM unnest` takes 7.38 ms mean of an about 18 ms batch (1.6–1.7 s / 92 batches). Under load it is 9.16–9.65 ms. Every row runs three FK checks: `opportunities` and `jobs` (91,340 / 91,445 calls per job, together with the selection) and `stages` (45,672 calls). The next costs are the item update (3.6 ms) and the deal update (3.0 ms, which now maintains `opportunities_workspace_stage_id`).

Fix: consider dropping or deferring the history FKs to `opportunities` and `jobs`. They hold the same ids the batch has just locked or loaded. Or batch the history rows in a single `INSERT … SELECT` from the already-locked deals. Measure before choosing. The paced default uses about 7.5 % of the measured raw capacity, so this only matters for raw speed and the 10x case, not for the default.

### 4. `UPDATE job_items` still depends on `job_items` statistics

Evidence: D.4: with statistics taken while only finished items existed, the planner estimates 1 pending row and uses `job_items_pending` as an index scan with filter `id = ANY(...)`. It walks all 50,001 pending items and removes 49,501 (`Rows Removed by Filter: 49501`). That is 16.9–20.1 ms in the rolled-back case, vs a pkey lookup otherwise. The same statement without migration 002 takes 8.4–11.0 ms. Real runs show it only mildly: 4.18 ms mean (max 6.9 ms) in `a-stale2-0` against 3.61 ms in `a-raw-2`. The walk shrinks as the job proceeds, because finished items leave the partial index after vacuum. Its cost is linear in the job's pending count, so at 500,000 items the first batches would walk 10x more (extrapolated).

R1 bottleneck 1 is fixed in effect (no quadratic plan, no 3 s batches), but the plan is still chosen from a wrong estimate.

Fix: R1's first suggestion, `ANALYZE job_items` at the end of `runSelection` before `COMMIT`. Its cost was not measured in either round. Alternatively, make the pkey path explicit: drive the update from `unnest($1::bigint[])` joined on `id`. That plan depends on the array size, not on the table estimate. Re-check with `explain-fixes.mjs` after the change.

### 5. Low

- **Deep pages still walk OFFSET.** Page 200 of a 107,000-deal stage takes 1.8–2.0 ms, and page 100 of a 9,500-deal stage 2.0–2.2 ms (D.2). The cost is linear in page number. Fix: keyset pagination (`after_id`) alongside `page_no`. Not needed at today's mix (p99 of lists ≤ 8 ms).
- **Burst after restart.** 4 batches in 65 ms after the claim (C timeline), because the bucket starts full. This is the same as R1 and already listed in `DESIGN.md` §5.
- **Index size.** `opportunities_workspace_stage_id` is 38 MB, and every stage change, including 46,000 per bulk job, writes it. Its cost per batch is inside the 3.0–4.5 ms deal update. If the fill factor matters, `REINDEX CONCURRENTLY` after the seed would shrink it (not measured).
- **`stages` seq scans.** About 200,000 per 25 s window, about 52 rows each. The table is tiny. An index on `stages (workspace_id, sort_order)` would remove them, but it is not worth it at this size.

### Not a bottleneck any more

These were R1 problems and are fixed, each with the evidence above:

- R1 #1, stale stats: first-batch period 885 → 20.8 ms, lock waits gone.
- R1 #2, the list index: small-workspace list p50 24 → 2.5 ms, 0 seq scans.
- R1 #4, the pending read: 0.23 ms mean.
- R1 #5, health cost: 0.08–0.17 ms at 1 M history rows.

## 6. Limits of this round

- Same single machine as R1. The load generator, API, worker and Postgres share 11 cores. The CPU numbers come from `docker stats --no-stream` (8–14 samples per run, about 2 s apart). They are coarse.
- The closed-loop B runs push 2.6x to 5.8x R1's request rate, so their latencies are not like-for-like with R1. The like-for-like latency numbers are the open-loop runs at R1's rate. Those use a different generator (open loop, latency from the scheduled time). That generator is stricter than R1's closed loop, so the comparison favours R1, if either. I did not re-run R1's commit with the open-loop generator.
- The open-loop generator is not in the repo. Its full source is in the appendix.
- Two runs per configuration (three for some EXPLAINs). No confidence intervals.
- The unpaced "during" windows are about 3.2 s, so their p99 and max rest on about 60 samples each.
- The EXPLAIN cases are in-transaction reproductions. D.3 (90 %) and D.4 show costs that the real runs do not show, for the reasons stated in the table. Where they disagree, I trust the pg_stat_statements means from real runs.
- Selection on a warm table (R1 limit 5) was again not measured under controlled conditions.

## Appendix: open-loop generator used for B.5

Run as `node openloop.mjs --mode baseline|during --large-rps 736 --small-rps 350 [--seconds 30]` from any directory with `BENCH_PROJECT=bsmperf2` set, after `run.mjs fresh`. Its imports point at this repo's `scripts/bench/`. It writes `scripts/bench/results/<ts>-openloop-<mode>.json`.

```js
// Open-loop (fixed arrival rate) variant of scenario B. Same mix, page and id choice as scripts/bench/load.mjs;
// requests are fired on a fixed schedule whatever the latency. Latency is measured from the scheduled send time.
import { execFile } from 'node:child_process';
const R = '<repo>/scripts/bench/';
const { http, now, sleep, withDb, workspaces, saveResult, uuid, summarize } = await import(R + 'lib.mjs');
const { workspaceShape, MIX } = await import(R + 'load.mjs');
const { runBulk, jobMetrics } = await import(R + 'bulk.mjs');
const { lockSampler, resetStatements, topStatements } = await import(R + 'dbstats.mjs');
// ... args: mode, rates {large, small}, seconds
// context: Large workspace / Small workspace 5, filter {stage sort_order 4, open}, target sort_order 6 (as run.mjs)
// tinyJob(ws) per workspace first, so GET /jobs/{id} has a target (as run.mjs)
// pickOp / pickPage / one(op, ...) copied from load.mjs (pickOp always includes 'job')
// docker stats --no-stream loop in the background, keeps lines of bsmperf2-* containers
await resetStatements();
const stopLocks = lockSampler(100);
const t0 = now();
// generator: for each workspace i, request n is due at t0 + n*1000/rate; a 1 ms timer fires every due request
// without waiting for earlier ones; each sample = [label, op, status, now()-due, r.ms, due]
// baseline: sleep(seconds); during: sleep(2000) then runBulk(...) with onSubmitted -> GET /jobs targets the bulk job
// report: per workspace|endpoint over [t0, t0+seconds) or [tSubmit, tSeen): count, rps, error %,
//         latency-from-schedule p50/p95/p99/max, service-time p50/p95/p99/max; plus locks, top statements,
//         docker-stats CPU mean/max per container inside the window, jobMetrics of the bulk job
```
