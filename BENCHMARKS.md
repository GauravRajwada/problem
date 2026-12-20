# Benchmarks

Every number here comes from `reports/05-performance-final.md` (the final round) unless another report is named. Tables give **median (min–max)** over the runs. Raw JSON for each run was written to `scripts/bench/results/final/`, which is git-ignored, so it is not in the repository.

## Summary

Filter: "Large workspace", stage Discovery, status `open` → target Proposal Sent. It matches about 46,000 deals per seed, not exactly 50,000 (see Caveats).

| What the assignment asks for | Result | Runs |
|---|---|---|
| Bulk move, default pacing (2,000 rows/s): wall clock, submit → `completed` | **23.3 s** (23.1–23.3) for 46,098 (45,845–46,129) deals | 3 |
| Same: sustained throughput | **2,049 rows/s** (2,049–2,060) in the batch phase; 1,980 rows/s (1,979–1,989) over the whole job, selection included | 3 |
| Bulk move, pacing off (`BULK_ROWS_PER_SEC=0`): wall clock | **2.37 s** (2.33–2.37) | 3 |
| Same: sustained throughput | **29,375 rows/s** (28,653–29,532) in the batch phase; 19,593 rows/s (19,335–19,742) over the whole job | 3 |
| Interactive p95 / p99 during the paced job, fixed rate 736 + 350 req/s, **same** workspace | **3.2 / 5.6 ms**. Baseline without a job: 3.2 / 6.5 ms. 0 errors | 3 |
| Same, **different** workspace | **3.0 / 5.3 ms**. Baseline: 3.0 / 6.4 ms. 0 errors | 3 |
| Interactive p95 / p99 during the paced job, closed loop (8 + 8 users, about 1,900–2,000 req/s per workspace), same / different workspace | Same: **8.2 / 10.7 ms** (baseline 7.7 / 10.5). Different: **8.1 / 10.7 ms** (baseline 7.7 / 10.5). 0 errors | 3 |
| Kill (SIGKILL the worker at about 61 %, down 5 s) and resume: kill → `completed` | **14.48 s** (14.38–14.56). Restart → `completed` 8.41 s (8.16–8.41). Whole job 28.4 s (28.3–28.6) | 3 |
| Same: proof the result is correct | All checks pass in 3 of 3 runs (section "Kill and resume") | 3 |

Reading it: at the default pace the job is bound by pacing, not by the database. With pacing off, one job runs at about 29,000 rows/s. At a fixed request rate, the paced job has no measurable effect on interactive latency in either workspace.

## Hardware and software

| Item | Value |
|---|---|
| Machine | Apple M3 Pro, 11 cores, 18 GiB (`sysctl`: 19327352832 bytes), macOS 27.2.1 |
| Docker | Docker Desktop, server 29.10.2, Compose v5.8.1. VM: 11 CPUs, 7.75 GiB, kernel 7.0.14-linuxkit. No CPU or memory limits on containers |
| Database | PostgreSQL 16.16 (`postgres:16-alpine`), default settings: `shared_buffers` 128 MB, `work_mem` 4 MB, `max_connections` 100, `fsync` on, `synchronous_commit` on |
| Bench-only Postgres flags | `pg_stat_statements`, `track_io_timing`, `log_lock_waits`, `deadlock_timeout=200ms`, Postgres published on `127.0.0.1:55499` (`scripts/bench/docker-compose.bench.yml`). No product setting changed |
| App | One API process, one worker process (Node 24, image `bulk-stage-move:local` built with `--no-cache` from commit `77ac116`). Code is the same at the current HEAD: only reports were added since |
| App settings | `BATCH_SIZE=500 SLICE_BATCHES=20 WORKER_SLOTS=4 BULK_ROWS_PER_SEC=2000 (or 0) MAX_JOB_ITEMS=50000 MAX_ATTEMPTS=5 API_POOL_SIZE=20 LOCK_TIMEOUT_MS=2000` (compose defaults) |
| Load generator | Node v24.16.0 on the host, sharing the same 11 cores |
| Date | 2026-12-20, 22:42–23:13 IST. Host CPU 83.5–88.3 % idle before each scenario group |

## Method

### Data

Every measured run starts from a new stack: `down -v`, `up`, `seed --size large` (`run.mjs fresh`). That gives "Large workspace" with 500,000 deals and "Small workspace 1–5" with 2,000 / 2,750 / 3,500 / 4,250 / 5,000 deals. The seed is random, so the filter matches 45,385–46,383 deals depending on the run. Each run reports its own `total_items`.

### Bulk move (A)

`run.mjs bulk` submits the job and polls `GET /jobs/{id}` every 200 ms.

- Wall clock = `jobs.updated_at − jobs.created_at` of the completed job (server clock).
- Batch phase = first batch commit → `completed` (from `job_history`). Throughput = items / batch phase. "Whole job" divides by the full wall clock, selection included.
- "Stale stats" variant: the workspace first runs a small job, then `ANALYZE job_items`, so the planner's statistics describe only finished items. This was the round 1 bottleneck.

### Interactive requests during the job (B)

Mix in both workspaces: 60 % `GET /opportunities` (random stage and page), 25 % `PUT /opportunities/{id}/stage` (random deal, so it collides with the job's deals), 10 % `POST /opportunities`, 5 % `GET /jobs/{id}`. "Same" = Large workspace (the job's). "Different" = Small workspace 5. Baseline = 30 s of the same load with no job, on the same stack, right before the "during" run. The "during" window is submit → `completed`.

Two generators:

| Load | How | What it measures |
|---|---|---|
| Fixed rate (open loop), `run.mjs openloop` | Sends each request on a schedule (736 req/s large + 350 req/s small, the rate round 1 reached), whatever the latency of earlier ones. Latency is measured from the scheduled send time | Job interference at a realistic, constant load. The cleaner measure |
| Closed loop, `run.mjs load --vus 8` | 8 users per workspace, each sends its next request when the last returns, no think time | The API's ceiling. It runs the single API process near one full core, so both workspaces' latencies move together |

### Kill and resume (C)

`run.mjs kill --at 0.6 --down-ms 5000`: default pacing, no other load. The harness takes a snapshot of every deal (`bench_snapshot`), submits the job, runs `docker compose kill worker` (SIGKILL) when progress passes 60 %, waits 5 s, starts the worker again, waits for `completed`, then runs the proof SQL (`PROOF_SQL` in `scripts/bench/run.mjs`).

### Runs

3 runs per configuration. The closed-loop unpaced case has 5 runs: run 2 was far off, so 2 more were added. No run was dropped.

## Results

### 1. Bulk move of about 46,000 deals, alone

| Case | Deals | Wall (s) | Selection (ms) | Batch phase (s) | Rows/s, batch phase | Rows/s, whole job | Batch period, first 10 % / middle / last 10 % (ms) |
|---|---|---|---|---|---|---|---|
| Paced 2,000 rows/s | 46,098 (45,845–46,129) | 23.28 (23.05–23.31) | 787 (766–796) | 22.50 (22.26–22.51) | 2,049 (2,049–2,060) | 1,980 (1,979–1,989) | 167.2 / 250.6 / 250.0 |
| Unpaced | 46,011 (45,847–46,383) | 2.37 (2.33–2.37) | 763 (756–789) | 1.57 (1.57–1.60) | 29,375 (28,653–29,532) | 19,593 (19,335–19,742) | 17.5 / 17.3 / 15.4 |
| Stale stats, paced | 46,014 (45,949–46,045) | 23.28 (22.99–23.32) | 765 (727–805) | 22.51 (22.26–22.51) | 2,045 (2,044–2,064) | 1,978 (1,973–1,999) | 167.5 / 249.7 / 250.2 |
| Stale stats, unpaced | 46,035 (45,723–46,231) | 2.33 (2.30–2.34) | 760 (737–794) | 1.56 (1.54–1.56) | 29,562 (29,465–29,673) | 19,866 (19,557–19,985) | 16.9 / 16.8 / 15.6 |

All 12 jobs ended `completed` with `completed = total_items`. `health` showed only `queued`, `progressing` and `done`.

- Paced, the first 10 % is faster (167 ms per batch) because the token bucket starts full. After that a batch every 250 ms = 2,000 rows/s.
- Unpaced, a 500-deal batch takes 15–18 ms. The 0.76 s selection is 32 % of the 2.37 s job.
- Where an unpaced batch spends its time (pg_stat_statements means): history insert 7.45–7.65 ms, deal update 3.04–3.17 ms, item update 2.30–2.36 ms, pending-item read 0.26–0.27 ms. Selection: 752–785 ms, one statement.

### 2. Interactive latency during the job

Fixed rate, default pacing, 3 runs. Latency from the scheduled send time:

| Workspace | Phase | Requests | p50 / p95 / p99 / max (ms) | Errors |
|---|---|---|---|---|
| Large (same) | baseline | 22,080 | 1.7 / 3.2 / 6.5 / 88.6 | 0 |
| Large (same) | during | 17,039 (17,035–17,054) | 1.7 / **3.2** (3.1–3.2) / **5.6** (5.2–6.0) / 23.2 | 0 |
| Small (different) | baseline | 10,500 | 1.7 / 3.0 / 6.4 / 77.8 | 0 |
| Small (different) | during | 8,102 (8,101–8,110) | 1.7 / **3.0** (2.9–3.0) / **5.3** (4.9–5.7) / 23.0 | 0 |

The "during" p99 is lower than the baseline p99. The baseline window starts with the generator's first requests (max 74–182 ms across runs), and it was not trimmed. So the honest reading is "no measurable effect of the paced job, in either workspace". `docker stats` during the job: api 33 % of one core (mean), db 43–44 %, worker 1 %.

Closed loop, all endpoints, p95 / p99 (ms):

| Pacing | Runs | Same workspace, baseline → during | Different workspace, baseline → during | Job wall under load |
|---|---|---|---|---|
| 2,000 rows/s | 3 | 7.7 / 10.5 → **8.2 / 10.7** | 7.7 / 10.5 → **8.1 / 10.7** | 23.1 s (22.9–23.2) |
| Off | 5 | 8.2 / 11.0 → **9.3 / 13.3** | 8.2 / 11.0 → **9.3 / 12.7** | 2.98 s (2.83–4.70) |

- Paced, the job's effect is −0.1 to +1.0 ms on p95 and −0.4 to +0.9 ms on p99, the same in both workspaces. Throughput in the window was 4–7 % below baseline (1,891 vs 2,028 req/s, large). With 3 runs that cannot be told apart from noise.
- Unpaced, the cost is about +1 ms p95 and +2 ms p99 for about 3 s, in both workspaces, at 11 % lower req/s (runs 1, 3, 4, 5). Run 2 was about 2× worse on every metric, including the job itself (selection 1,280 ms, 13,464 rows/s), for about 5 s. Its baseline 30 s earlier was normal. I could not attribute it and treat it as host noise. It is included in the medians.
- Lock waits (100 ms sampler on `pg_locks`): 1 of about 250 samples in one paced run, 0 in the others. The same rate appears in no-job baselines (two users moving the same deal). Worst manual move (PUT) during a paced job: 27.2 ms (21.5–29.7).

### 3. Kill and resume

| Run | Deals | Committed when killed | Kill → restart (ms) | Restart → first claim (ms) | Restart → `completed` (ms) | **Kill → `completed` (ms)** | Job wall (s) |
|---|---|---|---|---|---|---|---|
| 1 | 45,999 | 28,500 (62.0 %) | 6,219 | 155 | 8,159 | 14,378 | 28.39 |
| 2 | 45,819 | 28,000 (61.1 %) | 6,071 | 152 | 8,406 | 14,477 | 28.26 |
| 3 | 46,207 | 28,500 (61.7 %) | 6,150 | 155 | 8,413 | 14,563 | 28.56 |

The planned 5 s downtime plus `compose kill` and container start is about 6.1–6.2 s of the 14.5 s. The rest is the remaining ~17,500 deals at 2,000 rows/s. The uninterrupted job takes 23.3 s; the killed one 28.4 s.

While the worker was down, `GET /jobs/{id}` showed `in_progress`, `health = waiting_for_worker`, and `total_items_completed` equal to the committed item rows (run 1: 28,500 completed, 17,499 pending).

Proof (SQL against the pre-job snapshot, `PROOF_SQL` in `scripts/bench/run.mjs`):

| Check | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Job status / `completed + skipped = total_items` | completed / true | completed / true | completed / true |
| Items pending / completed / skipped | 0 / 45,999 / 0 | 0 / 45,819 / 0 | 0 / 46,207 / 0 |
| History rows for the job = distinct deals = completed items | 45,999 | 45,819 | 46,207 |
| Completed items without exactly 1 history row | 0 | 0 | 0 |
| History rows for skipped items / for deals outside the job | 0 / 0 | 0 / 0 | 0 / 0 |
| Completed deals not in the target stage | 0 | 0 | 0 |
| Completed items whose `from_stage_id` differs from the snapshot | 0 | 0 | 0 |
| Deals outside the job changed (stage or `updated_at`) | 0 | 0 | 0 |
| Deals added or removed | 0 | 0 | 0 |

Commit timeline around the kill (run 1, `job_history`): last batch before the kill at 28,500; the claim after restart (`attempts` 1); then 4 batches in 55 ms (the token bucket starts full after a restart); then back to one batch per ~250 ms.

## Progression across rounds

R1 = round 1 (`c7dddf3`, `reports/03-performance-1.md`), R2 = round 2 (`3358638`, `reports/04-performance-2.md`), final = `77ac116`. Same hardware, harness, filter and settings in all three. R1 and R2 had 2 runs per case (shown as run 1 / run 2). "Like-for-like" = same scenario, generator and offered load.

| Metric | R1 | R2 | Final | Like-for-like |
|---|---|---|---|---|
| Paced wall, alone (s) | 23.3 / 23.3 | 23.0 / 23.3 | 23.28 (23.05–23.31) | Yes. Bound by pacing in every round |
| Unpaced wall, alone (s) | 2.9 / 3.0 | 2.4 / 2.4 | 2.37 (2.33–2.37) | Yes |
| Unpaced batch rate (rows/s) | 21,045 / 21,367 | 27,734 / 27,835 | 29,375 (28,653–29,532) | Yes |
| Stale stats, paced wall (s) | 30.2 (1 run) | 23.0 / 23.0 | 23.28 (22.99–23.32) | Yes |
| Stale stats, unpaced wall (s) | 10.5 (1 run) | 2.5 / 2.5 | 2.33 (2.30–2.34) | Yes |
| Batch `UPDATE job_items` mean, alone, fresh / stale stats (ms) | 4.86 / 88.45 | 3.61 / 4.18 | 2.36 / 2.34 | Yes (same statement slot; its SQL changed each round) |
| Selection, alone (ms) | 733.8–790.6 | 744–802 | 763 (737–796) | Yes |
| At 736 + 350 req/s, during, same workspace p95 / p99 (ms) | 22.8 / 32.6 (closed loop) | 3.8 / 9.0, 3.8 / 8.9 | 3.2 / 5.6 | R2 → final: yes. R1: same rate, different generator (closed loop) |
| Same, different workspace (ms) | 39.0 / 52.4 (closed loop) | 3.7 / 10.0, 3.6 / 9.0 | 3.0 / 5.3 | Same as above |
| Closed loop, paced, during, same workspace p95 / p99 (ms) | 22.8 / 32.6, 23.0 / 33.1 | 8.0 / 10.6, 7.9 / 10.5 | 8.2 / 10.7 | R2 → final: yes. R1: no (R1 served 2.4× fewer requests with the same 16 users) |
| Paced job wall under closed-loop load (s) | 55.7 / 54.0 | 23.2 / 23.2 | 23.1 (22.9–23.2) | R2 → final: yes. R1: no |
| Worst PUT, large, during paced job (ms) | 2,535 / 1,098 | 25.5 / 26.8 | 27.2 (21.5–29.7) | R2 → final: yes |
| Lock-wait samples per "during" run (closed loop) | 70, 11, 63, 41 | 0, 0, 0, 0 | 1, 0, 0 (paced) | Yes (same sampler) |
| Kill → `completed` (ms) | 14,951 / 14,468 | 14,524 / 14,732 | 14,477 (14,378–14,563) | Yes |
| Kill-and-resume proof | all pass | all pass | all pass (3 of 3) | Yes |

What changed between rounds:

- R1 → R2 (`reports/fixes-perf-1.md`): the batch's item update no longer becomes a nested loop after an earlier job (round 1 measured 2.66–2.81 s per batch under load, with manual moves stalled up to 2.5 s); migration `002_speed_indexes.sql` added 4 indexes (stage list, pending items, item list, health history); the item list pages before it joins names.
- R2 → final (`reports/fixes-perf-2.md`): the item update's cost no longer depends on `job_items` statistics (2.30–2.36 ms whether stats are fresh, stale or missing). Paced results, kill-and-resume and interactive latencies stayed within noise of R2. The lower final open-loop p99 (5.6 vs 8.9–9.0 ms) is not explained by that change, so I count it as session-to-session noise, not an improvement.

## How to reproduce

Needs Docker, Node 24 on the host, `npm ci` once (the harness uses `pg`), ports 3000 and 55499 free, and **bash** for `run-all.sh`. The harness never builds images, so build first. `fresh` runs `down -v` on its compose project, so use a project name that is not your working stack.

```bash
npm ci
export BENCH_PROJECT=bsmbench
scripts/bench/compose.sh build --no-cache          # image bulk-stage-move:local

# 2 runs per configuration: A, B (closed loop), C, D (EXPLAIN, sizes), O (open loop).
# Steps a-d took about 25 min in report 03; step o adds 2 more fresh stacks.
OUT=scripts/bench/results/mine STEPS="a b c d o" bash scripts/bench/run-all.sh
node scripts/bench/summarize.mjs scripts/bench/results/mine   # tables (reads runs 1 and 2)

scripts/bench/compose.sh down -v
```

Single scenarios (each `fresh` re-creates the stack and seeds 500,000 deals, about 23 s):

```bash
node scripts/bench/run.mjs fresh --rows-per-sec 2000   # or 0 for pacing off
node scripts/bench/run.mjs bulk                         # A: one bulk move, prints JSON
node scripts/bench/run.mjs openloop --mode baseline --seconds 30
node scripts/bench/run.mjs openloop --mode during       # B, fixed rate (default 736 + 350 req/s)
node scripts/bench/run.mjs load --mode baseline --vus 8 --seconds 30
node scripts/bench/run.mjs load --mode during --vus 8   # B, closed loop
node scripts/bench/run.mjs kill --at 0.6 --down-ms 5000 # C, with the SQL proof
```

Run `fresh` before each scenario, as `run-all.sh` does: `bulk` and `kill` expect the filter's deals still in their stage.

The final round used `run-all.sh` with its loop counts raised from 2 to 3 (the exact driver is in `reports/05-performance-final.md` section 2). Its median-and-range tables came from a small script that is not in the repository; every value can be checked in the raw JSON fields (`server.*`, `load.byEndpoint.*`, `kill.*`, `proof.*`).

## Caveats

- **One laptop, one Docker VM.** The API, worker, Postgres and the load generator share 11 cores of an M3 Pro through Docker Desktop. Nothing here predicts server numbers. It shows relative behaviour: job against no job, this workspace against the other.
- **About 46,000, not 50,000.** The filter matches 45,385–46,383 deals per seed. Rates are per row, so 50,000 at 2,000 rows/s would take about 25 s plus selection (extrapolated, not measured). Independent QA runs closer to 50,000 agree (`reports/06-final-accuracy.md`): 49,950 deals in 25.02 s (1,996 items/s), and a kill at 30,500 of 49,803 that completed about 10.1 s after restart, with every check passing. A job of exactly 50,000 completed correctly in `reports/02-accuracy.md` (R2-B5); it was not timed.
- **Host noise is visible.** Closed-loop unpaced run 2 was about 2× worse on every metric for about 5 s; the 1-minute load average was 6.77 about a minute later, against 2.0–2.3 at other checks. The host had about 7 GB in memory compression throughout. Every run is reported, none dropped.
- **3 runs is few.** Medians and ranges, no confidence intervals. The unpaced "during" windows are about 3 s (about 5,000 requests per workspace), so their p99 rests on about 50 samples.
- **The closed loop measures the API process, not the job.** At about 2,000 req/s per workspace, the single Node.js API process is the limit (about 106 % of one core in round 2's CPU diagnostic, quoted, not re-run). The fixed-rate runs are the cleaner measure of job interference.
- **Open-loop baselines include generator start-up**, visible in the baseline max (74–182 ms) and one baseline p99 (25.8 ms). Not trimmed.
- **EXPLAIN coverage is partial.** `run.mjs explain` still tests round 1's item-update shapes. The current item update is measured by pg_stat_statements in real runs, and its plans by `scripts/bench/explain-fixes-2.mjs` (run in `reports/fixes-perf-2.md`, not in the final round).
- **CPU per container** comes from `docker stats --no-stream`, about 12 samples per window. Coarse.
