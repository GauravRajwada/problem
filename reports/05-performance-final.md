# Performance, final measurement

Measured on commit `77ac116` (`77ac116fd41a357698673dce682f3a8c625ff4b1`, branch `feat/bulk-stage-move-impl`, clean tree), 2026-12-20, 22:42–23:13 IST, compose project `bsmfinal`. Image `bulk-stage-move:local` = `sha256:9ec690f6a14463b6700bc868331b3eef49831307eae7dad69c2e2306d0a1b6c2`, built with `--no-cache` from that commit at the start of this session. Postgres image `postgres:16-alpine` = `sha256:e7642ac3e515e24afb33f63eb6a21f3326e4c0ae6110129f5ef206ee48502c93`.

This round re-runs round 2's scenarios and parameters (`reports/04-performance-2.md`) on the final HEAD, 3 runs or more per configuration instead of 2. Since round 2 (`3358638`), the product change is one file, `src/worker/batch.ts`: the batch's `UPDATE job_items` now filters on `status NOT IN ('completed','skipped')` and runs with `enable_seqscan` off for that one statement (commits `46b1a20`, `34280f7`, `1c539d7`). The harness gained `openloop.mjs` (commit `11401b1`), which is round 2's open-loop generator moved into the repo.

Every "final" number below comes from a run I did in this round. Round 1 (R1) and round 2 (R2) numbers are quoted from `reports/03-performance-1.md` and `reports/04-performance-2.md`. Tables give **median (min–max)** over the runs. Raw JSON is in `scripts/bench/results/final/` (git-ignored, like the earlier rounds).

## Summary: what the assignment asks for

Filter: "Large workspace", stage Discovery, status open → Proposal Sent. It matches about 46,000 deals per seed (45,385–46,383 in this round), not exactly 50,000. That is the same filter as R1 and R2. The cap `MAX_JOB_ITEMS` is 50,000.

| What | Final result | Runs |
|---|---|---|
| Bulk move, default pacing (2,000 rows/s), alone: wall clock (submit → `completed`) | **23.3 s** (23.1–23.3) for 46,098 (45,845–46,129) deals | 3 |
| Same: sustained throughput | **2,049 rows/s** (2,049–2,060) in the batch phase; 1,980 rows/s (1,979–1,989) over the whole job, selection included | 3 |
| Bulk move, pacing off (`BULK_ROWS_PER_SEC=0`), alone: wall clock | **2.37 s** (2.33–2.37) | 3 |
| Same: sustained throughput | **29,375 rows/s** (28,653–29,532) in the batch phase; 19,593 rows/s (19,335–19,742) over the whole job | 3 |
| Interactive p95 / p99 during the paced job, at R1's request rate (736 + 350 req/s, open loop), **same** workspace | **3.2 / 5.6 ms** (p95 3.1–3.2, p99 5.2–6.0). Baseline without a job: 3.2 / 6.5 ms. 0 errors | 3 |
| Same, **different** (small) workspace | **3.0 / 5.3 ms** (p95 2.9–3.0, p99 4.9–5.7). Baseline: 3.0 / 6.4 ms. 0 errors | 3 |
| Interactive p95 / p99 during the paced job, closed loop (8 + 8 users, ~1,900–2,000 req/s per workspace), same / different workspace | Same: **8.2 / 10.7 ms** (baseline 7.7 / 10.5). Different: **8.1 / 10.7 ms** (baseline 7.7 / 10.5). 0 errors | 3 |
| Kill (SIGKILL worker at ~61 %, down 5 s) and resume: time from kill to `completed` | **14.48 s** (14.38–14.56). Restart → `completed` 8.41 s (8.16–8.41). Whole job 28.4 s (28.3–28.6) | 3 |
| Same: proof | All checks pass in 3 of 3 runs: every item final, history rows = completed items (1 per deal), 0 history for skipped items, 0 completed deals outside the target stage, 0 deals outside the job changed, 0 deals added or removed (section C) | 3 |

## 1. Host, hardware and settings

### Host state before measuring

`top -l 2 -n 12 -o cpu` at 22:42: 84.9 % idle, load average 2.09 / 3.09 / 3.86. The top CPU users were macOS background processes: `corebrightnessd` 31.7 %, iTerm2 28.2 %, ControlCenter 14.4 %, PerfPowerService 12.7 %, WindowServer 12.2 % (each % is of one core). Nothing heavy, so I did not wait. Host memory was tight: `top` showed 17 GB used, 267 MB unused, 7.3 GB in the compressor. `memory_pressure` reported 46 % free. Docker's VM has its own 7.75 GiB. The same check was taken before each scenario group (`results/final/host-load.txt`): 83.5–88.3 % idle each time, load average 2.0–2.3, except 6.77 (1 min) at 23:00:10, right after the closed-loop unpaced runs. Only one other container was running: `bsm-dev-pg` (unrelated, idle). No other compose project was up.

### Hardware (commands and raw output)

```
$ sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize
Apple M3 Pro
11
19327352832
$ docker info --format 'CPUs={{.NCPU}} Mem={{.MemTotal}} OS={{.OperatingSystem}} Kernel={{.KernelVersion}} Server={{.ServerVersion}}'
CPUs=11 Mem=8319303680 OS=Docker Desktop Kernel=7.0.14-linuxkit Server=29.10.2
$ node --version            # host, runs the load generator
v24.16.0
$ docker compose version
Docker Compose version v5.8.1
$ sw_vers -productVersion
27.2.1
```

11 cores and 18 GiB on the host. 11 CPUs and 7.75 GiB in the Docker Desktop VM. No CPU or memory limits on containers. The load generator runs on the host and shares the cores. Same hardware as R1 and R2.

### Database

`PostgreSQL 16.16 on aarch64-unknown-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit`. From `pg_settings` on the `bsmfinal` stack (`results/final/pg-settings.txt`):

```
shared_buffers=16384 8kB (128 MB)  work_mem=4096 kB  effective_cache_size=524288 8kB (4 GB)  max_connections=100
max_parallel_workers_per_gather=2  random_page_cost=4  default_statistics_target=100
autovacuum_naptime=60 s  autovacuum_analyze_threshold=50  autovacuum_analyze_scale_factor=0.1
fsync=on  synchronous_commit=on
shared_preload_libraries=pg_stat_statements  track_io_timing=on  log_lock_waits=on  deadlock_timeout=200 ms   (bench override)
```

Identical to R1 and R2. The bench override (`scripts/bench/docker-compose.bench.yml`) only adds those Postgres flags and publishes Postgres on `127.0.0.1:55499`.

### Application settings (worker env, recorded by the harness on every `fresh`)

```
API_POOL_SIZE=20  BATCH_SIZE=500  BULK_ROWS_PER_SEC=2000 (or 0)  LOCK_RETRY_DELAY_MS=200  LOCK_TIMEOUT_MS=2000
MAX_ATTEMPTS=5  MAX_JOB_ITEMS=50000  NODE_ENV=production  POLL_INTERVAL_MS=5000  RATE_WINDOW_SEC=30
SLICE_BATCHES=20  SLOW_BELOW_ROWS_PER_SEC=200  STUCK_AFTER_SEC=60  WORKER_SLOTS=4
```

Same as R1 and R2. I changed no product code, migrations, compose files or harness logic.

### Data

Every measured run starts from `down -v` + `up` + `seed --size large` (`run.mjs fresh`, 23.0–23.5 s each). Seed output: Large workspace 500,000 deals; Small workspaces 1–5 with 2,000 / 2,750 / 3,500 / 4,250 / 5,000. The seed is random, so the filter's match count differs per run. Every run reports its own `total_items`.

## 2. How to reproduce

```bash
cd <repo>                                   # commit 77ac116
docker compose -p bsmfinal build --no-cache # image bulk-stage-move:local; the harness never builds (fresh = up -d --wait, no --build)
mkdir -p scripts/bench/results/final
bash /path/to/driver.sh                     # the driver below; about 23 min
# 2 extra closed-loop unpaced runs (section B.2), same commands with i = 4 5:
#   R fresh --rows-per-sec 0; R load --mode baseline --vus 8 --seconds 30; R load --mode during --vus 8
docker compose -p bsmfinal down -v
```

The driver is `scripts/bench/run-all.sh` with the loop counts raised from 2 to 3. I did not edit `run-all.sh` (scope), so I ran this copy from `/tmp`. Run it with **bash**: under zsh `$R` is not word-split and every step fails at once (I hit this once during the extra runs; it produced no data and I re-ran under bash).

```bash
#!/usr/bin/env bash
set -euo pipefail
cd <repo>
export BENCH_PROJECT=bsmfinal
OUT=scripts/bench/results/final
R="node scripts/bench/run.mjs"
analyze_job_items() { scripts/bench/compose.sh exec -T db psql -U postgres -d bulk -qc 'ANALYZE job_items'; }
step() { local name="$1"; shift; echo "== $(date +%T) $name"; "$@" > "$OUT/$name.json"; }
hostload() { { date; uptime; top -l 1 -n 8 -o cpu | sed -n '1,30p'; } >> "$OUT/host-load.txt"; }
for grp in c a b o d; do hostload; case "$grp" in
  c) for i in 1 2 3; do step "fresh-c-$i" $R fresh --rows-per-sec 2000; step "c-kill-$i" $R kill --at 0.6 --down-ms 5000; done ;;
  a) for i in 1 2 3; do
       step "fresh-a-paced-$i" $R fresh --rows-per-sec 2000; step "a-paced-$i" $R bulk
       step "fresh-a-raw-$i" $R fresh --rows-per-sec 0; step "a-raw-$i" $R bulk
       for rps in 2000 0; do
         step "fresh-a-stale-$rps-$i" $R fresh --rows-per-sec $rps; step "tiny-a-stale-$rps-$i" $R tiny; analyze_job_items
         step "a-stale-$rps-$i" $R bulk
       done
     done ;;
  b) for rps in 2000 0; do for i in 1 2 3; do
       step "fresh-b-$rps-$i" $R fresh --rows-per-sec $rps
       step "b-baseline-$rps-$i" $R load --mode baseline --vus 8 --seconds 30
       step "b-during-$rps-$i" $R load --mode during --vus 8
     done; done ;;
  o) for i in 1 2 3; do
       step "fresh-o-$i" $R fresh --rows-per-sec 2000
       step "o-baseline-$i" $R openloop --mode baseline --seconds 30
       step "o-during-$i" $R openloop --mode during          # default 736 + 350 req/s = R1's achieved rate
     done ;;
  d) step "fresh-d" $R fresh --rows-per-sec 2000
     scripts/bench/compose.sh exec -T db psql -U postgres -d bulk -Atc "select version()" > "$OUT/pg-version.txt"
     step "d-explain" $R explain
     step "fresh-d2" $R fresh --rows-per-sec 2000; step "d-bulk" $R bulk; step "d-sizes" $R sizes ;;
esac; done
```

`scripts/bench/summarize.mjs` only reads runs 1 and 2. The median and range tables below come from a small script that reads the same JSON fields (`server.*`, `load.byEndpoint.*`, `kill.*`, `proof.*`). It is not in the repo. Every value can be checked in the raw JSON.

## 3. Results

### A. Bulk move, alone (no other load)

"Stale stats" = the workspace ran a small earlier job, then `ANALYZE job_items`. So the planner's statistics describe only finished items (R1's bottleneck 1).

| case | runs | total_items | API wall (s) | client wall (s) | selection (ms) | batch phase (s) | rows/s, batch phase | rows/s, whole job | batch period first 10 % / middle / last 10 % (ms) | pending read after last item (ms) |
|---|---|---|---|---|---|---|---|---|---|---|
| paced 2,000 | 3 | 46,098 (45,845–46,129) | 23.28 (23.05–23.31) | 23.43 (23.29–23.49) | 787 (766–796) | 22.50 (22.26–22.51) | 2,049 (2,049–2,060) | 1,980 (1,979–1,989) | 167.2 / 250.6 / 250.0 | 0.38 (0.33–0.75) |
| unpaced | 3 | 46,011 (45,847–46,383) | 2.37 (2.33–2.37) | 2.51 (2.50–2.51) | 763 (756–789) | 1.57 (1.57–1.60) | 29,375 (28,653–29,532) | 19,593 (19,335–19,742) | 17.5 / 17.3 / 15.4 | 0.56 (0.40–0.63) |
| stale stats, paced | 3 | 46,014 (45,949–46,045) | 23.28 (22.99–23.32) | 23.47 (23.05–23.48) | 765 (727–805) | 22.51 (22.26–22.51) | 2,045 (2,044–2,064) | 1,978 (1,973–1,999) | 167.5 / 249.7 / 250.2 | 0.51 (0.48–0.53) |
| stale stats, unpaced | 3 | 46,035 (45,723–46,231) | 2.33 (2.30–2.34) | 2.50 (2.49–2.50) | 760 (737–794) | 1.56 (1.54–1.56) | 29,562 (29,465–29,673) | 19,866 (19,557–19,985) | 16.9 / 16.8 / 15.6 | 0.63 (0.42–0.90) |

All 12 jobs ended `completed`, `skipped = 0`, `completed = total_items`. The largest gap between two batches was 256.6–272.6 ms paced and 27.3–32.8 ms unpaced. `health` showed only `queued`, `progressing` and `done` (never `slow`, `stuck` or `failed`).

- Paced, the job is bound by pacing: about 22.5 s of batches at 2,045–2,064 rows/s. The first 10 % is faster (167 ms per batch) because the token bucket starts full.
- Unpaced, a 500-deal batch takes 15–18 ms. The 0.76 s selection is 32 % of the 2.37 s job.
- Stale statistics make no difference any more: 2.33 vs 2.37 s unpaced, first-10 % batch period 16.9 vs 17.5 ms.

Statement means for one job alone (pg_stat_statements, 3 unpaced runs and 3 stale unpaced runs; calls / mean ms / max ms):

| statement | unpaced (a-raw-1..3) | stale stats unpaced (a-stale-0-1..3) |
|---|---|---|
| selection `INSERT INTO job_items … SELECT` | 1 / 752–785 | 1 / 734–791 |
| `INSERT INTO opportunity_history … unnest` (batch) | 92–93 / 7.45–7.65 / max 13.2–16.0 | 92–93 / 7.34–7.51 / max 10.1–12.8 |
| `UPDATE opportunities … id = ANY` (batch) | 3.04–3.17 / max 4.5–9.7 | 3.05–3.13 / max 4.6–8.0 |
| `UPDATE job_items …` (batch) | 2.30–2.36 / max 3.1–6.5 | 2.32–2.35 / max 3.0–4.3 |
| pending-item read (batch) | 0.26–0.27 / max 0.5–0.6 | 0.26–0.27 / max 0.4–0.8 |

R2 for the same item update: 3.61 ms mean fresh and 4.18 ms mean (max 6.9) with stale statistics. Now it is 2.30–2.36 ms in both cases.

### B. Interactive requests during the bulk run

Mix as in R1 and R2: 60 % list, 25 % move (PUT), 10 % create, 5 % job read. Large = "Large workspace" (the job's workspace), small = "Small workspace 5". Baseline = 30 s without a job on the same stack, right before the "during" run. The "during" window runs from submit to the moment the poller sees `completed`.

#### B.1 Closed loop, default pacing (8 virtual users per workspace, no think time), 3 runs

Jobs: 45,528 items (45,298–45,545), 484 (392–489) skipped because users moved those deals first. Job wall 23.1 s (22.9–23.2), batch phase 2,047 rows/s (2,046–2,059), batch period 166.7 / 250.0 / 250.0 ms, largest gap 251.4–251.9 ms. `health`: one poll in run 1 showed `waiting_for_worker` (at a slice end, as in R2), otherwise only `progressing`.

| workspace | endpoint | baseline req/s | baseline p50 / p95 / p99 / max (ms) | during n | during req/s | during err % | during p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|---|
| large | ALL | 2,028 (2,009–2,035) | 3.0 / 7.7 / 10.5 / 55.5 | 44,173 (40,438–46,506) | 1,891 (1,762–1,998) | 0 | 3.4 (3.2–3.6) / **8.2 (7.6–8.7) / 10.7 (10.2–11.2)** / 27.2 (21.5–29.7) |
| large | list | 1,224 | 2.5 / 5.0 / 6.9 / 35.8 | 26,408 | 1,130 | 0 | 2.6 / 5.0 (4.9–5.3) / 7.0 (6.7–7.4) / 16.2 (16.0–18.1) |
| large | move | 501 | 6.1 / 9.7 / 12.5 / 55.5 | 11,079 | 474 | 0 | 6.4 / 9.9 (9.4–10.4) / 12.5 (12.0–13.1) / 27.2 (21.5–29.7) |
| large | create | 205 | 5.6 / 8.9 / 11.6 / 38.6 | 4,456 | 191 | 0 | 5.8 / 9.1 (8.9–9.8) / 11.4 (10.9–12.3) / 21.5 (21.1–25.8) |
| large | job | 100 | 2.2 / 3.8 / 6.2 / 12.6 | 2,230 | 95 | 0 | 4.2 / 6.8 (6.5–7.3) / 9.0 (8.3–9.5) / 13.7 (12.6–14.9) |
| small | ALL | 2,079 (2,068–2,088) | 2.8 / 7.7 / 10.5 / 52.6 | 46,490 (42,464–48,975) | 1,990 (1,851–2,104) | 0 | 3.0 (2.8–3.2) / **8.1 (7.6–8.6) / 10.7 (10.2–11.3)** / 24.7 (21.8–27.7) |
| small | list | 1,247 | 2.4 / 4.0 / 6.4 / 39.8 | 27,935 | 1,196 | 0 | 2.5 / 4.2 (3.9–4.4) / 6.5 (6.2–6.9) / 12.6 (12.3–20.8) |
| small | move | 521 | 6.1 / 9.7 / 12.6 / 52.6 | 11,582 | 496 | 0 | 6.4 / 10.0 (9.5–10.6) / 12.4 (11.9–13.4) / 24.7 (21.8–27.7) |
| small | create | 208 | 5.6 / 9.0 / 11.7 / 29.1 | 4,638 | 199 | 0 | 5.8 / 9.2 (8.7–9.6) / 11.3 (11.2–12.0) / 23.0 (18.6–27.2) |
| small | job | 103 | 2.2 / 3.8 / 6.2 / 15.0 | 2,335 | 100 | 0 | 2.3 / 3.9 (3.6–3.9) / 6.3 (6.0–6.7) / 9.0 (8.4–12.4) |

Baseline percentiles are medians of the 3 runs. Their ranges are within ±0.2 ms for p50 / p95 / p99. Per run, ALL p95 / p99, baseline → during:

| run | large | small |
|---|---|---|
| 1 | 7.7 / 10.6 → 7.6 / 10.2 | 7.7 / 10.5 → 7.6 / 10.2 |
| 2 | 7.7 / 10.4 → 8.7 / 11.2 | 7.7 / 10.4 → 8.6 / 11.3 |
| 3 | 7.8 / 10.5 → 8.2 / 10.7 | 7.8 / 10.6 → 8.1 / 10.7 |

The paced job's effect on p95 is −0.1 to +1.0 ms, and on p99 −0.4 to +0.9 ms, in both workspaces. The two workspaces move together. That fits a shared API process (section 4), not a per-tenant database effect. In-window throughput is 4–7 % below baseline (median 1,891 vs 2,028 large). R2 showed no throughput drop. With 3 runs I cannot say whether this is the job or run-to-run noise. The range (1,762–1,998) is wide.

#### B.2 Closed loop, pacing off, 5 runs

I ran 3 runs as planned. Run 2 was far off the other two, so I ran 2 more (runs 4 and 5) on fresh stacks. All 5 are reported.

| run | job wall (s) | batch rows/s | selection (ms) | large req/s | large ALL p95 / p99 (ms) | small ALL p95 / p99 (ms) |
|---|---|---|---|---|---|---|
| 1 | 2.83 | 23,121 | 864 | 1,833 | 8.6 / 12.0 | 8.4 / 12.4 |
| 2 | **4.70** | **13,464** | **1,280** | **1,011** | **21.5 / 44.4** | **20.7 / 47.7** |
| 3 | 2.91 | 22,676 | 890 | 1,685 | 9.5 / 13.3 | 9.3 / 12.7 |
| 4 | 2.98 | 21,890 | 883 | 1,719 | 9.3 / 13.4 | 9.3 / 12.8 |
| 5 | 2.98 | 22,216 | 915 | 1,725 | 9.3 / 12.4 | 8.9 / 11.6 |
| median (5) | 2.98 | 22,216 | 890 | 1,719 | 9.3 / 13.3 | 9.3 / 12.7 |
| baseline median (5) | – | – | – | 1,934 | 8.2 / 11.0 | 8.2 / 11.0 |

In run 2, the job, the selection and both workspaces' latency all got worse together, and its baseline 30 s earlier was normal (8.3 / 11.4 ms). Something slowed the whole stack for those ~5 s. I did not capture CPU for that window, so I cannot say what. The 1-minute load average was 6.77 at 23:00:10, about 1 minute later, against 2.0–2.3 at the other checks. I treat run 2 as host noise. I did not drop it. Excluding it, the cost of an unpaced job is about +1 ms p95 and +2 ms p99 for about 3 s, in both workspaces, at 11 % lower req/s.

Per endpoint, unpaced, during, median of 5 (p95 / p99): large list 5.5 / 7.6, move 12.0 / 18.0, create 11.0 / 18.0, job 8.1 / 10.0; small list 4.7 / 7.1, move 11.7 / 16.6, create 11.1 / 16.2, job 4.1 / 6.7. 0 errors. Each "during" window is about 3 s (4,951–5,322 large requests), so p99 rests on about 50 samples.

#### B.3 Open loop at R1's achieved request rate (736 req/s large + 350 req/s small), default pacing, 3 runs

`run.mjs openloop` sends each request on a fixed schedule whatever the latency of earlier ones. Latency is measured from the scheduled time, so a slow server cannot hide by slowing the generator. Service time is the plain HTTP time.

| workspace | phase | n | req/s | err % | latency from schedule p50 / p95 / p99 / max (ms) | service time p50 / p95 / p99 / max (ms) |
|---|---|---|---|---|---|---|
| large | baseline | 22,080 | 736 | 0 | 1.7 / 3.2 (3.2–4.3) / 6.5 (6.4–25.8) / 88.6 (74.2–175.1) | 0.9 / 2.0 / 5.0 (4.8–25.4) / 87.3 |
| large | during | 17,039 (17,035–17,054) | 736 | 0 | 1.7 / **3.2 (3.1–3.2) / 5.6 (5.2–6.0)** / 23.2 (17.5–23.2) | 1.0 / 2.0 / 4.3 (3.9–4.4) / 21.8 |
| small | baseline | 10,500 | 350 | 0 | 1.7 / 3.0 (3.0–4.0) / 6.4 (6.0–26.5) / 77.8 (72.1–182.1) | 0.9 / 1.7 / 4.5 (4.1–25.8) / 77.3 |
| small | during | 8,102 (8,101–8,110) | 350 | 0 | 1.7 / **3.0 (2.9–3.0) / 5.3 (4.9–5.7)** / 23.0 (19.0–23.6) | 0.9 / 1.6 / 3.9 (3.5–4.1) / 22.6 |

Per endpoint, during, median of 3 (latency from schedule, p95 / p99): large list 3.1 / 5.1, move 3.4 / 6.8, create 3.3 / 7.1, job 3.1 / 4.7; small list 2.7 / 4.7, move 3.3 / 6.2, create 3.2 / 7.0, job 2.5 / 4.4.

Jobs: 45,769–45,874 items, wall 23.06–23.10 s, 2,057–2,062 rows/s, 173–179 skipped. `docker stats` during the job (12 samples per run; 100 % = 1 core): api 33 % mean (max 38–42 %), db 43–44 % (max 46–53 %), worker 1 % (max 3 %). Peak requests in flight: 47–80 at baseline start, 13–18 during.

The "during" p99 is lower than baseline. The baseline window starts with the generator's first requests. R2 attributed its baseline max to connection setup there. I did not check the timestamps of this round's slow samples, but the pattern is the same: 74–182 ms max at baseline and, in run 1, a p99 of 25.8 ms. I did not trim it, same as R2. So the honest reading is "no measurable effect of the paced job, in either workspace".

### C. Kill and resume

`run.mjs kill --at 0.6 --down-ms 5000`: default pacing, no other load. The harness `docker compose kill`s the worker (SIGKILL) when progress passes 60 %, waits 5 s, starts it again, then runs the proof SQL. Proof SQL is in `scripts/bench/run.mjs` (`PROOF_SQL`).

| run | total_items | committed when killed | kill → restart (ms) | restart → first claim (ms) | last commit before → first batch after (ms) | restart → `completed` (ms) | **kill → `completed` (ms)** | job wall (s) |
|---|---|---|---|---|---|---|---|---|
| 1 | 45,999 | 28,500 (62.0 %) | 6,219 | 155 | 6,354 | 8,159 | 14,378 | 28.39 |
| 2 | 45,819 | 28,000 (61.1 %) | 6,071 | 152 | 6,213 | 8,406 | 14,477 | 28.26 |
| 3 | 46,207 | 28,500 (61.7 %) | 6,150 | 155 | 6,273 | 8,413 | 14,563 | 28.56 |
| median | | | 6,150 | 155 | 6,273 | 8,406 | **14,477** | 28.39 |

The 5 s planned downtime, plus `compose kill` (219–325 ms) and container start, is about 6.1–6.2 s of the 14.5 s. The rest is the remaining ~17,500 deals at 2,000 rows/s.

Proof, all 3 runs:

| check | run 1 | run 2 | run 3 |
|---|---|---|---|
| job status / counters add up | completed / true | completed / true | completed / true |
| items pending / completed / skipped | 0 / 45,999 / 0 | 0 / 45,819 / 0 | 0 / 46,207 / 0 |
| history rows for job = distinct deals = completed | 45,999 | 45,819 | 46,207 |
| completed items without exactly 1 history row | 0 | 0 | 0 |
| history rows for skipped items / outside the job's items | 0 / 0 | 0 / 0 | 0 / 0 |
| completed deals not in target stage | 0 | 0 | 0 |
| completed items whose `from_stage_id` differs from the pre-job snapshot | 0 | 0 | 0 |
| deals outside the job changed (stage or `updated_at`, vs snapshot) | 0 | 0 | 0 |
| deals added or removed | 0 | 0 | 0 |

While the worker was down, the job showed `in_progress` with `total_items_completed` equal to the committed item rows (run 1: 28,500 completed / 17,499 pending). The pending-item read at that point took 0.31–0.44 ms. Commit timeline around the kill, run 1 (`job_history`):

```
id 65  processed 28500  17:13:20.246 UTC   last batch before the kill
id 66  processed 28500  17:13:26.599       attempts 1 (claim after restart)
id 67  processed 29000  17:13:26.601
id 68  processed 29500  17:13:26.621
id 69  processed 30000  17:13:26.639
id 70  processed 30500  17:13:26.656       4 batches in 55 ms: the token bucket starts full after a restart
id 71  processed 31000  17:13:26.856       back on pace (~250 ms per batch)
```

### D. Database view

#### Top statements (pg_stat_statements, B.1 "during" windows: paced job + closed-loop load, ~23 s each)

Run 1 (runs 2 and 3 have the same order; ranges over the 3 runs in the last column):

```
calls    total_ms  mean_ms  max_ms  statement                                                          mean over 3 runs
62067    12441.4    0.20      9.8   GET /opportunities list (stages LEFT JOIN LATERAL opportunities)   0.20 ms
23558     1378.1    0.06      0.6   PUT: UPDATE opportunities SET stage_id ... WHERE id = $1           0.05–0.06
33773     1233.5    0.04      1.1   PUT/POST: INSERT INTO opportunity_history VALUES (...)             0.03–0.04
    1      860.3  860.33    860.3   selection: INSERT INTO job_items ... SELECT ... FROM opportunities 860–919 ms
   92      810.8    8.81     14.8   batch: INSERT INTO opportunity_history ... unnest                  8.81–9.29
124379     795.2    0.01      0.5   FK check SELECT 1 FROM opportunities ... FOR KEY SHARE            0.01
35924      709.5    0.02      0.8   read one deal after PUT/POST                                       0.02
10215      507.7    0.05      3.0   POST: INSERT INTO opportunities                                    0.05
25709      493.4    0.02     15.3   PUT: SELECT ... FOR NO KEY UPDATE (row lock)                       max 0.5–18.0 ms
   92      374.2    4.07      8.4   batch: UPDATE opportunities ... WHERE id = ANY                     4.00–4.07
90711      372.3    0.00      0.2   FK check SELECT 1 FROM jobs ... FOR KEY SHARE                     0.00
   92      246.6    2.68      4.3   batch: UPDATE job_items ... (not in top 11)                        2.67–2.69, max 3.7–4.3
```

The list query is still the largest total, at 0.20 ms mean. The batch's `UPDATE job_items` under load is 2.67–2.69 ms mean (R2: 4.94 ms, R1: 382.85 ms). Table access in the same windows: `opportunities`, `job_items`, `jobs` and `job_history` have 0 seq scans. `stages` has 187k–211k seq scans per window (72 rows; cheap).

#### Lock waits (100 ms sampler on `pg_locks`, all runs)

| window | runs | samples with a waiting session |
|---|---|---|
| closed-loop "during", paced | 3 | 1/252, 0/249, 0/253 |
| closed-loop "during", unpaced | 5 | 1/48, 0/68, 0/50, 0/50, 0/50 |
| closed-loop baseline (no job) | 8 | 1/299 (2 runs), 0/299 (6 runs) |
| open-loop "during" / baseline | 3 + 3 | 0 in all |

Every waiting sample is one API transaction (`SELECT … FOR NO KEY UPDATE` of a PUT) waiting on a `transactionid`, never more than 1 waiter. The same thing shows up in baselines with no job, so it is two users moving the same deal at once. The sampler records the waiter, not the holder, so for the 2 "during" samples I cannot say whether the holder was a batch. The worst PUT row-lock wait in the paced runs was 15.3 / 0.5 / 18.0 ms (statement max). R1 saw 11–83 waiting samples per run and PUTs waiting up to 2.5 s.

#### EXPLAIN (`run.mjs explain`, 1 run on a fresh stack, rolled back)

| statement | execution time | plan |
|---|---|---|
| selection, ~46,000 rows | 790.2 ms | bitmap scan on `opportunities_workspace_stage_id` |
| pending-item read at 0 % / 90 % | 0.169 / 1.901 ms | index scan `job_items_pending` |
| batch deal lock / deal update, 500 ids | 0.478 / 3.664 ms | `opportunities_pkey` |
| list: 5 cases (small p1, large deep pages) | 0.054–2.085 ms | index scan `opportunities_workspace_stage_id` |

The suite's "item update after stale stats" cases still use R1's statement shapes, not HEAD's `UPDATE job_items`, so I do not report them. HEAD's statement is measured above from real runs (pg_stat_statements). Its plan tests are in `scripts/bench/explain-fixes-2.mjs`, which I did not run in this round (round 2 did not have it either).

Sizes after one job (`d-sizes`): `opportunities` 70 MB, `opportunity_history` 42 MB, `opportunities_workspace_stage_id` 38 MB, `opportunities_pkey` 11 MB, `job_items` 6,712 kB plus 4 indexes (2,888 / 2,888 / 2,056 / 1,448 kB). Within a few kB of R2.

## 4. Progression across rounds

R1 = `c7dddf3`, R2 = `3358638`, final = `77ac116`. Same hardware, harness, filter and settings in all three. "LfL" = like-for-like: same scenario, generator and offered load. R1 and R2 had 2 runs per case (R1's stale case: 1). Their values are given as run 1 / run 2.

| metric | R1 (quoted) | R2 (quoted) | final, median (range) | LfL |
|---|---|---|---|---|
| A paced wall, alone (s) | 23.3 / 23.3 | 23.0 / 23.3 | 23.28 (23.05–23.31) | yes; bound by pacing in all rounds |
| A paced batch rate (rows/s) | 2,049.5 / 2,054.8 | 2,049 / 2,058 | 2,049 (2,049–2,060) | yes |
| A unpaced wall, alone (s) | 2.9 / 3.0 | 2.4 / 2.4 | 2.37 (2.33–2.37) | yes |
| A unpaced batch rate (rows/s) | 21,045 / 21,367 | 27,734 / 27,835 | 29,375 (28,653–29,532) | yes |
| A stale stats, paced wall (s) | 30.2 (1 run) | 23.0 / 23.0 | 23.28 (22.99–23.32) | yes |
| A stale stats, unpaced wall (s) | 10.5 (1 run) | 2.5 / 2.5 | 2.33 (2.30–2.34) | yes |
| A stale stats, unpaced first-10 % batch period (ms) | 885.1 | 20.8 / 20.3 | 16.9 (16.6–17.3) | yes |
| A batch `UPDATE job_items` mean, alone, fresh / stale stats (ms) | 4.86 / 88.45 | 3.61 / 4.18 | 2.36 (2.30–2.36) / 2.34 (2.32–2.35) | yes (same statement slot; the SQL text changed each round) |
| A selection alone (ms) | 733.8–790.6 | 744–802 | 763 (737–796), 12 runs | yes |
| B open loop at 736 + 350 req/s, "during", large ALL p95 / p99 (ms) | not run (R1 closed loop at that rate: 22.8 / 32.6, 23.0 / 33.1) | 3.8 / 9.0, 3.8 / 8.9 | 3.2 (3.1–3.2) / 5.6 (5.2–6.0) | R2 → final: yes. R1 → others: same request rate, different generator (open loop is stricter) |
| same, small ALL p95 / p99 (ms) | not run (R1 closed loop: 39.0 / 52.4, 39.4 / 52.4) | 3.7 / 10.0, 3.6 / 9.0 | 3.0 (2.9–3.0) / 5.3 (4.9–5.7) | same as above |
| B closed-loop baseline throughput, large / small (req/s) | 820.9 / 391.5 (run 1) | 1,932.5 / 1,985.5 (run 1) | 2,028 / 2,079 | same 16 users; throughput differs, so the latencies below are not LfL with R1 |
| B closed loop, paced, "during" large ALL p95 / p99 (ms) | 22.8 / 32.6, 23.0 / 33.1 | 8.0 / 10.6, 7.9 / 10.5 | 8.2 (7.6–8.7) / 10.7 (10.2–11.2) | R2 → final: yes (about the same load). R1: no (2.4x lower load) |
| B closed loop, paced, "during" small ALL p95 / p99 (ms) | 39.0 / 52.4, 39.4 / 52.4 | 7.9 / 10.5, 7.8 / 10.6 | 8.1 (7.6–8.6) / 10.7 (10.2–11.3) | same as above |
| B paced job's effect on same-workspace p95, closed loop (during − baseline, ms) | +1.7, +1.6 | −0.2, −0.3 | +0.4 (−0.1 to +1.0) | within-round comparison, yes |
| B same, other workspace (ms) | +5.2, +4.6 | −0.3, −0.3 | +0.3 (−0.1 to +0.9) | within-round, yes |
| B paced job wall under closed-loop load (s) | 55.7 / 54.0 | 23.2 / 23.2 | 23.1 (22.9–23.2) | R2 → final: yes. R1: no (lower load) |
| B unpaced job wall under closed-loop load (s) | 38.1 / 38.1 | 3.2 / 3.2 | 2.98 (2.83–4.70), 5 runs | R2 → final: yes. R1: no |
| B max PUT, large, paced "during" (ms) | 2,535 / 1,098 | 25.5 / 26.8 | 27.2 (21.5–29.7) | R2 → final: yes |
| B lock-wait samples per "during" run (closed loop) | 70, 11, 63, 41 | 0, 0, 0, 0 | 1, 0, 0 (paced); 1, 0, 0, 0, 0 (unpaced) | yes (same sampler). Final's samples also appear in no-job baselines |
| B batch `UPDATE job_items` mean / max under paced load (ms) | 382.85 / 3,234.4 | 4.94 / 9.3 | 2.68 (2.67–2.69) / 4.3 (3.7–4.3) | per statement, about the same load R2 → final |
| C kill → `completed` (ms) | 14,951 / 14,468 | 14,524 / 14,732 | 14,477 (14,378–14,563) | yes |
| C commit gap (ms) | 6,523 / 6,405 | 6,271 / 6,282 | 6,273 (6,213–6,354) | yes |
| C job wall (s) | 28.6 / 28.4 | 28.6 / 28.6 | 28.39 (28.26–28.56) | yes |
| C correctness proof | all pass | all pass | all pass (3 of 3) | yes |

What changed from R2 to final, in numbers: the batch's `UPDATE job_items` went from 3.6 / 4.9 ms (alone / under load) to 2.3 / 2.7 ms. That gives the unpaced batch phase about 6 % more rows/s (29,375 vs 27,734–27,835). The paced job, the kill-and-resume time and the interactive latencies are within run-to-run noise of R2. The open-loop p99 is lower in the final runs (5.6 vs 8.9–9.0 ms large). The p95 is the same within 0.6 ms. The batch change does not explain a p99 drop in an API that the batches barely touch, so I count that as noise between sessions, not as an improvement.

## 5. Caveats

- **One laptop, one Docker VM.** The API, worker, Postgres and the load generator share 11 cores of an M3 Pro through Docker Desktop's VM. The network is loopback plus the VM bridge. Nothing here predicts server numbers. It shows relative behaviour: the job against no job, this workspace against the other.
- **Host noise is real and visible.** Closed-loop unpaced run 2 was about 2x worse on every metric for about 5 s, and I could not attribute it (B.2). The host had about 7 GB in memory compression throughout, and macOS background processes used 1–1.5 cores at the start. I reported every run and dropped none.
- **3 runs is few.** Medians and ranges, no confidence intervals. The unpaced "during" windows are about 3 s (about 5,000 requests per workspace), so their p99 and max rest on about 50 samples.
- **About 46,000, not 50,000.** The filter matches 45,385–46,383 deals per seed. Rates are per row, so 50,000 at 2,000 rows/s would take about 25 s plus selection (extrapolated, not measured).
- **The closed loop measures the API's ceiling.** At about 2,000 req/s per workspace (16 users, no think time), latency is set by the single Node.js API process. R2's CPU diagnostic (quoted, not re-run) showed it at about 106 % of one core. Both workspaces' latencies rise and fall together for that reason. The open-loop runs at R1's rate are the cleaner measure of job interference, and they show none.
- **Open-loop baselines include generator start-up.** It shows in the baseline max (74–182 ms) and one baseline p99 (25.8 ms). Not trimmed.
- **EXPLAIN coverage is partial.** `run.mjs explain` still tests R1's item-update shapes. HEAD's item update is covered only by pg_stat_statements from real runs here.
- **CPU per container** comes from `docker stats --no-stream` (about 12 samples per open-loop window). It is coarse.
