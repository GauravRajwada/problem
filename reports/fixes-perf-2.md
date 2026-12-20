# Performance fixes, round 2

Fixes chosen from `reports/04-performance-2.md`. Branch `feat/bulk-stage-move-impl`, date 2026-12-20, compose project `bsmperffix2`. Every number below comes from a run I did in this round. Nothing is estimated unless it says so.

## Headline

One product change shipped: the batch's `UPDATE job_items` now costs O(batch) whatever the `job_items` statistics say. The final version took three commits. The first two each fixed one plan and exposed another, and the measurements below show each step.

| What (about 46,000 deals moved) | Before (`11401b1`, image `1bed1da8`) | After (`1c539d7`, image `b22dd1a3`) |
|---|---|---|
| Batch `UPDATE job_items`, mean per batch, unpaced, 4 A runs (pg_stat_statements) | 3.43 / 3.55 ms (fresh), 4.13 / 4.05 ms (stale stats) | **2.27 / 2.34 ms** (fresh), **2.31 / 2.45 ms** (stale) |
| Same statement, default pacing, 4 A runs | 6.69 / 6.78 ms (fresh), 7.22 / 7.24 ms (stale) | **3.61 / 3.64 ms**, **3.59 / 3.58 ms** |
| Plan of that statement in a 465,330-item job with stale stats, first batch (EXPLAIN) | `job_items_pending` walk, 464,830 rows removed, scan 76.0 ms | primary key, 0 removed, scan **0.28 ms** |
| Same, never-analyzed `job_items` (new database) | bitmap scan of `job_items_pending`, 49,500 removed (50,000-item job) | primary key, **0.25 ms** |
| Bulk move, pacing off, batch-phase rate, 4 A runs | 28,916 / 28,421 (fresh), 27,248 / 27,917 rows/s (stale) | 30,220 / 30,184 (fresh), 30,355 / 26,961 rows/s (stale) |
| Bulk move, default pacing, wall | 23.0 / 23.5 s (fresh), 23.0 / 23.0 s (stale) | 23.0 / 23.1 s, 23.3 / 23.3 s: bound by the pace, unchanged |
| Kill at ~60 %, kill → completed | 14,755 / 14,509 ms, every proof check passes | 14,731 / 14,408 ms, every proof check passes |
| Interactive p95 / p99 during the paced job, open loop at 736 + 350 req/s (round 1's rate), large / small | quiet host: 3.9 / 9.0 and 4.0 / 10.1 ms / 3.7 / 9.9 and 3.8 / 11.2 ms | not changed beyond host noise (section 3). The change cannot move it: the item update is about 4 ms of each 250 ms paced batch period |

What this buys for the grading criteria: the batch's cost no longer depends on job size or statistics. The structural point matters more than the per-batch milliseconds. Before, the plan walked every pending item of the job on each batch when stats were stale or missing (the state after any earlier job, or on a new database). That cost is linear in job size. A 10x job (round 2's open question) pays about 76 ms per batch for its first batches instead of 0.3 ms, while holding its 500 deal row locks. Interactive latency at the default pace was already at the noise floor in round 2, and it stays there.

Commits, one change each:

| Commit | Change |
|---|---|
| `11401b1` test(bench): add fixed-rate load generator | Task 0: the round 2 open-loop generator, now in the repo |
| `46b1a20` perf(worker): bound batch item update by the batch under stale stats | Guard written as `status NOT IN ('completed','skipped')` |
| `61b30b1` test(bench): add explain cases for the bounded item update | `scripts/bench/explain-fixes-2.mjs` |
| `34280f7` perf(worker): keep batch statements off seq scans without stats | `enable_seqscan = off` for the batch transaction. This regressed the deal update; corrected in `1c539d7` |
| `7601b34` test(bench): cover missing stats and seq scans off in item update | "none" stats setup and the shipped variant in the EXPLAIN script |
| `1c539d7` perf(worker): limit seq scans off to the batch item update | `enable_seqscan = off` only around `UPDATE job_items` |

No table, column, index or API contract changed. No migration was added. `001`/`002` are untouched. Tests: `npm run build && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test npm test` → `tests 21, pass 21, fail 0`. I ran it before the round and after each of the three code commits.

## 1. Setup and method

### Hardware (same as rounds 1 and 2)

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

Postgres 16 (`postgres:16-alpine`) with the bench override, worker settings as in report 04 (BATCH_SIZE 500, BULK_ROWS_PER_SEC 2000 or 0, WORKER_SLOTS 4, …). Seed: `seed --size large`. Filter: Discovery + open → Proposal Sent (45,163–46,511 items per run).

### Which code each run used (checked)

The harness never builds (`fresh` = `down -v` + `up` without `--build`), and all builds share the tag `bulk-stage-move:local`. I built every set from a clean tree with `--no-cache` and nothing else in between, tagged it, and read the image id of the running `api` and `worker` containers during the set:

| Set | Commit | Image | Check inside the running worker |
|---|---|---|---|
| before | `11401b1` (product code = `3531d7c`, the round 2 HEAD; `11401b1` only adds bench files) | `1bed1da8f305` | `grep -c "opportunity_id = ANY" dist/src/worker/batch.js` = 0, migrations `001`, `002` |
| after-1 | `61b30b1` | `d6f7b1f6ce53` | `grep -c "NOT IN ('completed', 'skipped')"` = 1 |
| after-2 | `7601b34` | `1b102343aed4` | api and worker on `1b102343…` |
| after (final) | `1c539d7` | `b22dd1a3d247` | `grep -c "enable_seqscan', 'on'"` = 1 |

### Commands

```bash
cd /Users/gaurav/Downloads/Personal/se-dev/high
export BENCH_PROJECT=bsmperffix2
scripts/bench/compose.sh build --no-cache                                  # per set, clean tree
OUT=scripts/bench/results/r2fix/<set> STEPS="a b c d o" scripts/bench/run-all.sh
node scripts/bench/run.mjs fresh --rows-per-sec 2000 && node scripts/bench/explain-fixes-2.mjs --repeat 3   # fresh stack: includes the "none" stats case
node scripts/bench/summarize.mjs scripts/bench/results/r2fix/<set>
scripts/bench/compose.sh down -v                                           # at the end
```

`STEPS="a b c d o"` covers the same scenarios as report 04: A paced x2, raw x2, stale paced/raw x2 each; B closed loop paced/unpaced x2; C kill x2; D explain + sizes; O = open loop at 736 + 350 req/s x2. Raw JSON is in `scripts/bench/results/r2fix/{before,after,after2,after3,interleaved}/` (git-ignored, like earlier rounds).

Deviations, stated:

- The final ("after3") `run-all.sh` was killed after `b-during-2000-1` (the shell reported `[killed]`, no harness process left, `fresh-b-2000-2.json` empty). I resumed the remaining steps with the same commands and file names: B runs 2000-2, 0-1, 0-2, then `STEPS="c d o"`.
- From about 21:59 the host was busy with other work: `appleh13camerad`, `VTEncoderXPCService` and WhatsApp in `ps`, load average 3.3–8.5 (before set: 2.7). The resumed B runs show it in their no-job baselines: 1,486–1,710 req/s and p95 9.5–11.2 ms, against 1,915–2,065 req/s and 7.7–8.2 ms in the quiet before set. So I re-ran the latency scenarios **interleaved**: before image, after image, before, after (each `fresh`, open loop baseline + during, B paced and unpaced baseline + during). The tag switch is `docker tag bulk-stage-move:r2-before|r2-after3 bulk-stage-move:local` before each `fresh`. The image was confirmed per step. Section 3 uses these runs for latency.
- Round 2's extra runs (second stale run, open loop) were hand-run from `/tmp`. They are now `run-all.sh` steps (`a` runs `a-stale-*` and `a-stale2-*`; `o` runs the open loop).

## 2. Task 0: the fixed-rate load generator is in the repo (`11401b1`)

Round 2's open-loop generator lived at `/tmp/bsm2tools/openloop.mjs`, with absolute import paths and a hard-coded `bsmperf2` container prefix. Now:

- `scripts/bench/openloop.mjs` exports `runOpenLoop` (fixed arrival rate per workspace; latency from the scheduled send time, plus service time), `reportOpenLoop` and `cpuSampler` (`docker stats` for `$BENCH_PROJECT`).
- `run.mjs openloop --mode baseline|during [--large-rps 736] [--small-rps 350] [--seconds 30]` uses the same context, tiny jobs and `runBulk` as `run.mjs load`. It is listed in the usage header.
- `load.mjs` exports `pickOp` and `one`, so both generators send the same mix (60 % list, 25 % move, 10 % create, 5 % job).
- `run-all.sh` step `o`; `summarize.mjs` prints the open-loop table.

Check: a 5 s smoke run (`openloop --mode baseline --seconds 5`) gave 3,680 + 1,750 requests at 736 / 350 req/s, 0 errors, CPU samples for `bsmperffix2-{api,db,worker}-1`. Both full sets then ran it through `run-all.sh`. The quiet before set reproduces report 04's open-loop numbers: large during p95 / p99 3.9 / 9.0 and 4.0 / 10.1 ms (report 04: 3.8 / 9.0, 3.8 / 8.9).

## 3. Change: bound the batch's `UPDATE job_items` by the batch

### Evidence (report 04 bottleneck 4, re-measured)

The statement as shipped by round 1:

```sql
UPDATE job_items SET status = CASE …, remark = …, updated_at = now()
WHERE id = ANY($1::bigint[]) AND status = 'pending' RETURNING status
```

`status = 'pending'` implies the predicate of the partial index `job_items_pending (job_id, opportunity_id) WHERE status = 'pending'`. So the planner may scan that whole index and filter on `id`. It does so whenever it believes few rows are pending:

- **stale stats** (taken while only finished items existed; the normal state after any earlier job): estimate 1 row → `Index Scan using job_items_pending`, walks every pending item.
- **no stats** (a new database, `reltuples = -1`): `Bitmap Index Scan on job_items_pending` with `rows=45913` → `Rows Removed by Filter: 45413` (diagnostic on a fresh stack).

`explain-fixes-2.mjs` on the final image, first batch (`early`) and at 90 % (`late`). Times in ms for 3 runs. "scan" is the `job_items` scan node only. Every total includes about 6.5–9 ms of FK triggers that fire only because the setup inserts the items in the same transaction (round 1 measured the same artefact):

```
| case                                   | items  | finished | total ms (3 runs)        | scan node                               | scan ms | rows removed |
| none__50000__early__by_id              | 50000  | 0        | 12.041 / 12.364 / 13.892 | Bitmap Heap Scan (job_items_pending)    | 3.104   | 49500  |
| none__50000__early__not_final_noseq    | 50000  | 0        | 8.869 / 9.259 / 9.352    | Bitmap Heap Scan (job_items_pkey)       | 0.251   | 0      |
| none__500000__late__by_id              | 465330 | 418797   | 61.838 / 14.208 / 14.933 | Index Scan using job_items_pending      | 52.563  | 46033  |
| none__500000__late__not_final_noseq    | 465330 | 418797   | 9.487 / 9.558 / 10.803   | Index Scan using job_items_pkey         | 0.465   | 0      |
| stale__50000__early__by_id             | 50000  | 0        | 17.155 / 14.882 / 14.731 | Index Scan using job_items_pending      | 7.613   | 49500  |
| stale__50000__early__not_final_noseq   | 50000  | 0        | 9.666 / 9.36 / 11.482    | Bitmap Heap Scan (job_items_pkey)       | 0.284   | 0      |
| stale__50000__late__by_id              | 50000  | 45000    | 13.566 / 10.959 / 11.736 | Index Scan using job_items_pending      | 3.944   | 4500   |
| stale__50000__late__not_final_noseq    | 50000  | 45000    | 9.648 / 9.73 / 10.092    | Bitmap Heap Scan (job_items_pkey)       | 0.290   | 0      |
| stale__500000__early__by_id            | 465330 | 0        | 86.262 / 54.432 / 55.418 | Index Scan using job_items_pending      | 75.974  | 464830 |
| stale__500000__early__not_final_noseq  | 465330 | 0        | 10.153 / 11.368 / 11.038 | Bitmap Heap Scan (job_items_pkey)       | 0.278   | 0      |
| stale__500000__late__by_id             | 465330 | 418797   | 74.394 / 19.016 / 15.974 | Index Scan using job_items_pending      | 64.467  | 46033  |
| stale__500000__late__not_final_noseq   | 465330 | 418797   | 9.292 / 9.916 / 9.748    | Bitmap Heap Scan (job_items_pkey)       | 0.281   | 0      |
| fresh__500000__early__by_id            | 465330 | 0        | 9.854 / 10.05 / 10.156   | Index Scan using job_items_pkey         | 0.285   | 0      |
| fresh__500000__early__not_final_noseq  | 465330 | 0        | 9.926 / 9.277 / 10.151   | Index Scan using job_items_pkey         | 0.403   | 0      |
```

(The remaining 12 rows are in `results/r2fix/after3/explain-fixes-2.json`. Every `not_final_noseq` row is a primary-key scan of 0.25–0.47 ms. The 500,000 case is every deal of the large workspace not already in the target: 465,330 items.) With stale or missing stats, the old statement's scan grows with the number of pending items: 3.1–7.6 ms at 50,000 items, 52.6–76.0 ms at 465,330. With fresh stats it already used the primary key. That is why report 04 saw it only mildly at 46,000 items.

### Change, in three steps (each measured end to end)

**Step 1, `46b1a20`:** the guard is written `status NOT IN ('completed', 'skipped')`. Under the `CHECK (status IN ('pending','completed','skipped'))` on `job_items.status` it selects the same rows, but the planner cannot prove the partial-index predicate from it. The `RETURNING`-based counting and the "only while still pending" rule are unchanged.

First I tried driving it from the batch's own keys (`AND job_id = $4 AND opportunity_id = ANY($5)`). EXPLAIN rejected that: with an estimate of 1 row the planner used `job_items_pending` with `Index Cond: (job_id = …)` only, and still removed 422,912 rows. That variant was never committed.

End to end (after-1 set, image `d6f7b1f6`): stale stats got better (item update 4.13 / 4.05 → 2.34 / 2.33 ms; unpaced 27,248 / 27,917 → 30,251 / 30,480 rows/s). But a **fresh stack got worse**: item update 3.43 / 3.55 → 5.19 / 5.23 ms, unpaced 28,916 / 28,421 → 25,693 / 25,371 rows/s. Cause: on a never-analyzed `job_items` the planner treats the table as tiny and takes a **sequential scan** (`Seq Scan on job_items … Rows Removed by Filter: 45826`, scan 3.3–3.6 ms). The EXPLAIN script also showed it with stale stats on a small `job_items` (`stale__50000__early__not_final`: seq scan, 16.8 ms).

**Step 2, `34280f7`:** `enable_seqscan = off` for the batch transaction, set with `set_config(…, true)` next to `lock_timeout`. Item update: 2.26–2.27 ms in all four unpaced A runs. But the **deal update rose** from 2.97–3.03 to 4.90–4.99 ms (paced 8.5 → 13.3 ms), and the job was no faster (27,059–27,460 rows/s). Cause: the deal update's FK check on `stages` (`opportunities_workspace_id_stage_id_fkey`, composite, fires because `stage_id` changes) is planned once per connection under the settings of its first use. With seq scans off it became an index scan on the 72-row table. EXPLAIN, one new connection per variant, 500 deals, trigger ms / execution ms:

```
seq   1.497/4.696  1.294/4.327  1.288/4.299  1.245/4.282
noseq 3.531/7.001  3.557/6.744  3.895/7.882  3.512/6.921
```

**Step 3, `1c539d7` (final):** `enable_seqscan` is set off right before `UPDATE job_items` and on again right after it. The rest of the batch, and the FK plans it caches, are as before. The update fires no FK trigger, because its key columns do not change. Cost: two extra round trips per batch.

### Before / after (final)

A, `summarize.mjs` (before = `results/r2fix/before`, after = `results/r2fix/after3`):

```
| run           | rps  | total_items | API wall (s) | selection (ms) | batch phase (s) | rows/s  | batch period first 10 % / middle / last 10 % (ms) |
before
| a-paced-1     | 2000 | 45884 | 23.0 | 739.2 | 22.3 | 2061.8  | 168 / 250.1 / 248.9  |
| a-paced-2     | 2000 | 46511 | 23.5 | 759.2 | 22.8 | 2043.8  | 167 / 250.9 / 250.7  |
| a-raw-1       | 0    | 45844 | 2.3  | 733.4 | 1.6  | 28916   | 19.9 / 17.9 / 15.2   |
| a-raw-2       | 0    | 45837 | 2.4  | 757.4 | 1.6  | 28420.9 | 19.5 / 17.9 / 15.6   |
| a-stale-2000  | 2000 | 45957 | 23.0 | 741.3 | 22.3 | 2065    | 168 / 251.3 / 249.1  |
| a-stale-0     | 0    | 46229 | 2.5  | 758.4 | 1.7  | 27248.3 | 21.5 / 18.1 / 15.5   |
| a-stale2-2000 | 2000 | 45730 | 23.0 | 752.3 | 22.3 | 2054.7  | 168 / 249.2 / 251.1  |
| a-stale2-0    | 0    | 45822 | 2.4  | 747.8 | 1.6  | 27916.9 | 20.4 / 18.2 / 15.6   |
after (1c539d7)
| a-paced-1     | 2000 | 45978 | 23.0 | 761.3 | 22.3 | 2066.3  | 167.9 / 250.3 / 249.3 |
| a-paced-2     | 2000 | 45763 | 23.1 | 792.3 | 22.3 | 2056.7  | 167.1 / 250.8 / 249   |
| a-raw-1       | 0    | 45905 | 2.3  | 741   | 1.5  | 30220   | 17.7 / 16.8 / 15.4    |
| a-raw-2       | 0    | 45920 | 2.3  | 752.8 | 1.5  | 30183.5 | 17.1 / 16.5 / 15.9    |
| a-stale-2000  | 2000 | 46074 | 23.3 | 786.5 | 22.5 | 2046.8  | 168 / 250.7 / 250.7   |
| a-stale-0     | 0    | 45859 | 2.3  | 789.2 | 1.5  | 30354.7 | 16.7 / 16.8 / 15.5    |
| a-stale2-2000 | 2000 | 46047 | 23.3 | 773.8 | 22.5 | 2046    | 168 / 250 / 249.8     |
| a-stale2-0    | 0    | 46046 | 2.6  | 841.4 | 1.7  | 26961.1 | 17.7 / 18.2 / 17      |
```

`a-stale2-0` (after) is the low run. Its statements show host noise: history insert max 19.2 ms and item update max 7.0 ms, against 8.0–9.8 and 2.5–3.2 ms in the other three. It ran at 21:58, as the host got busy.

Batch statements, pg_stat_statements, calls / total ms / mean ms / max ms:

```
                 item update (UPDATE job_items)        deal update                 history insert
before a-raw-1   92/315.8/3.43/5.7                     92/272.9/2.97/3.9           92/659.2/7.17/8.6
before a-raw-2   92/326.2/3.55/5.6                     92/275.0/2.99/4.0           92/663.1/7.21/8.1
before a-stale-0 93/384.3/4.13/7.0                     93/281.6/3.03/4.9           93/680.9/7.32/11.1
before a-stale2-0 92/372.7/4.05/6.5                    92/274.1/2.98/4.1           92/662.7/7.20/10.3
before a-paced-1 92/615.8/6.69/8.2                     92/785.9/8.54/12.0          92/1344.5/14.61/23.0
before a-stale-2000 92/664.6/7.22/9.4                  92/788.4/8.57/10.3          92/1344.4/14.61/18.5
after  a-raw-1   92/209.2/2.27/2.7                     92/280.3/3.05/4.3           92/676.9/7.36/9.8
after  a-raw-2   92/215.2/2.34/3.2                     92/284.6/3.09/4.5           92/674.9/7.34/8.7
after  a-stale-0 92/212.6/2.31/2.5                     92/278.3/3.03/4.3           92/674.7/7.33/8.0
after  a-stale2-0 93/228.1/2.45/7.0                    93/297.4/3.20/6.2           93/750.2/8.07/19.2
after  a-paced-1 92/332.1/3.61/4.2                     92/797.6/8.67/12.3          92/1356.3/14.74/17.4
after  a-stale-2000 93/333.5/3.59/4.3                  93/790.3/8.50/12.4          93/1330.1/14.30/18.1
```

The item update is now about the same with or without stats (2.27–2.45 ms unpaced), and 36–50 % cheaper than before. Paced, every statement costs about twice as much as unpaced in both sets (CPU idles between batches). That is why the paced item update falls by about 3.5 ms per batch.

C, kill at ~60 %, worker down 5 s:

```
before | 1 | 45676 | 28000 | 6338 | 6498 | 8417 | 14755 | 28.6 | true | 0 | true (45676) | 0 | 0 | 0 | 0 |
before | 2 | 45959 | 28500 | 6336 | 6492 | 8173 | 14509 | 28.5 | true | 0 | true (45959) | 0 | 0 | 0 | 0 |
after  | 1 | 46020 | 29000 | 6488 | 6474 | 8243 | 14731 | 29.0 | true | 0 | true (46020) | 0 | 0 | 0 | 0 |
after  | 2 | 45944 | 29000 | 6441 | 6383 | 7967 | 14408 | 28.5 | true | 0 | true (45944) | 0 | 0 | 0 | 0 |
```

(Columns as in report 04: total_items, processed when killed, kill→restart, last commit before→first batch after, restart→completed, kill→completed, job wall, counters add up, pending, history rows = completed, completed without exactly 1 history row, history for skipped, completed not in target, other deals changed.) Resume is set by the 5 s outage, container start and pacing, as before. Every correctness check passes.

### Interactive latency (B), interleaved on the busy host

Open loop at 736 + 350 req/s, default pacing, ALL endpoints, p50 / p95 / p99 / max from schedule (ms):

```
| side   | run | workspace | baseline               | during                  | job wall / rows/s | max in flight (during) |
| before | 1   | large     | 1.8 / 3.8 / 11.5 / 226.7 | 1.8 / 3.6 / 6.2 / 21.9  | 23.2 s / 2061.9   | 16  |
| before | 1   | small     | 1.8 / 3.5 / 12 / 222     | 1.8 / 3.2 / 5.4 / 23.3  |                   |     |
| after  | 1   | large     | 1.8 / 3.6 / 7.3 / 126.2  | 1.9 / 4.4 / 27.4 / 119.4 | 23.4 s / 2057.7  | 116 |
| after  | 1   | small     | 1.8 / 3.3 / 6.3 / 122.2  | 2 / 4.1 / 27.9 / 122.9  |                   |     |
| before | 2   | large     | 1.7 / 3.6 / 10.6 / 169.8 | 1.7 / 3.1 / 4.7 / 17.3  | 23.4 s / 2046.9   | 11  |
| before | 2   | small     | 1.8 / 3.3 / 10.9 / 169.1 | 1.7 / 2.9 / 4.3 / 20.6  |                   |     |
| after  | 2   | large     | 1.7 / 3.2 / 6.9 / 105.5  | 1.7 / 3.1 / 5.5 / 23.3  | 23.1 s / 2057.1   | 19  |
| after  | 2   | small     | 1.7 / 3.0 / 6.4 / 105.4  | 1.7 / 2.9 / 5.7 / 24.4  |                   |     |
```

Closed loop, 8 + 8 users, ALL endpoints, p95 / p99 (ms), baseline → during:

```
| side   | pacing | run | large                         | small                         |
| before | 2000   | 1   | 9.8 / 13.2 → 10.6 / 14.6      | 9.8 / 13.3 → 10.5 / 14.3      |
| after  | 2000   | 1   | 10.3 / 15.1 → 10.8 / 16.4     | 10.3 / 14.9 → 10.7 / 16.0     |
| before | 2000   | 2   | 7.7 / 10.4 → 8.1 / 10.9       | 7.7 / 10.4 → 8.1 / 10.7       |
| after  | 2000   | 2   | 8.5 / 11.1 → 7.9 / 10.6       | 8.5 / 11.2 → 7.8 / 10.6       |
| before | 0      | 1   | 11.8 / 21.3 → 9.9 / 15.3      | 11.6 / 20.9 → 9.9 / 14.8      |
| after  | 0      | 1   | 9.6 / 12.9 → 10.5 / 14.4      | 9.6 / 12.8 → 10.5 / 14.5      |
| before | 0      | 2   | 8.6 / 11.4 → 9.2 / 13.2       | 8.6 / 11.4 → 9.4 / 13.4       |
| after  | 0      | 2   | 8.1 / 10.9 → 9.8 / 13.1       | 8.1 / 10.8 → 9.6 / 13.1       |
```

0 errors and 0 lock-wait samples in every run, both sides. Batch item update mean in these runs: before 4.93 / 4.71 ms (open loop), 5.49 / 5.12 ms (closed loop, paced); after 3.39 / 2.59 and 3.47 / 2.85 ms.

Reading it:

- The run-to-run spread on this host is larger than any difference between before and after. The no-job baselines alone vary from 6.9 to 21.3 ms p99. Before and after interleave, and neither side is consistently better. **The change does not measurably move interactive latency**, and I did not expect it to. At the default pace the item update was about 4–7 ms of each 250 ms batch period, and the API's own statements never wait on it (0 lock waits).
- After, open-loop run 1 has p99 27.4 / 27.9 ms and up to 116 requests in flight, and one item update in it took 60.2 ms. I checked whether the new statement causes tail spikes. Two extra runs with `auto_explain.log_min_duration = 15ms` (final image, same scenario; override in `/tmp/bsmr2/ae/`) logged no item update over 15 ms (max 3.7 and 7.1 ms). The slow statements they did catch were all bunched into one 0.7 s window (17:08:36.9–37.6 UTC). In that window API list queries took 17.8–36.0 ms, an API insert 15.8 ms, and the worker's deal update 73.2 ms and history insert 45.7 ms. That is a host stall, not a plan. The final set's own open-loop run 1 shows the same pattern (item update max 29.7, deal update 54.7, history 47.8 ms in one run). I treat these maxima as host noise. I cannot prove the 60.2 ms sample was the same, because that run had no plan logging.
- Like-for-like with report 04 (quiet host), the before set reproduces round 2's latency. I have no after measurement on an equally quiet host for B. That is a gap in this round.

### Trade-offs

- `status NOT IN ('completed','skipped')` is equivalent to `= 'pending'` only because of the `CHECK` constraint. If a fourth status is ever added, this guard must change with it. The code comment says why it is written this way.
- `enable_seqscan` is toggled around one statement. That is a planner hint, used because Postgres 16 offers no per-statement way to pin the primary-key path. It costs two round trips per batch, inside the 2.27 ms. If the statement throws, the setting is transaction-local and rolls back with the batch.
- The partial index `job_items_pending` stays. The pending read needs it (report 04 D.3). It just can no longer be picked for this update.
- The LLD (section 5.3 step 6) still shows the `FROM unnest(…)` form that round 1 replaced. I did not edit the LLD. Docs were out of this brief, the same as in round 1.

## 4. Considered and rejected

| Candidate (report 04 #) | Evidence | Decision |
|---|---|---|
| (b) per-batch history insert, #3 | Unpaced it is 7.17–7.36 ms of a ~16–18 ms batch, both sets. Its per-row cost is two FK checks (`opportunities`, `jobs`) plus the heap insert and two index inserts (pkey and the correctness index `opportunity_history_one_per_job`). Report 04 attributes a third FK check (`stages`) to it. That is wrong: the `stages` check belongs to the deal update's composite FK (`opportunities_workspace_id_stage_id_fkey`, step 2 above). | Rejected. The only cuts left are dropping or deferring FKs (a schema change, LLD 3.2) or the correctness index. The default pace uses about 7 % of the measured raw capacity, so no graded number moves |
| (c) selection FK checks, #2 | Selection 727–841 ms in this round's A runs, about 590–620 ms of it FK triggers (report 04 D.1). | Rejected for the same reason: removing a per-row FK check is a schema change. It holds only key-share locks and does not block manual moves |
| (d) multi-process API (`node:cluster`), #1 | API CPU during the paced job at round 1's rate: 31–44 % mean, 39–66 % max of one core (the 66 % in a host-disturbed run). Worker 1–2 %, db 42–58 % mean (open-loop runs, every set). The bulk job runs in the worker, not the API. | Rejected. It raises the API's capacity ceiling (about 3,900 req/s closed loop). It does not change how the bulk job affects interactive requests, which is what is graded, and it is already at the noise floor. It would multiply `API_POOL_SIZE` (20 per process against `max_connections` 100), and every process would need its own workspace cache. Without a graded metric to move, it is speculative |
| `ANALYZE job_items` after the selection | Would fix stale stats but not the no-stats case on its own. It holds `ShareUpdateExclusiveLock` until commit (round 1) and depends on a 30,000-row sample. | Rejected in favour of a plan that does not depend on stats |
| Key the update by `(job_id, opportunity_id)` as well | EXPLAIN: the planner still used `job_items_pending` with `job_id` only as index condition and filtered `opportunity_id = ANY`, removing 422,912 rows | Rejected (measured, never committed) |
| `enable_seqscan = off` for the whole batch | Deal update 2.97–3.03 → 4.90–4.99 ms (FK plan cached under the setting) | Replaced by the one-statement scope (`1c539d7`) |
| Token bucket starting full after a restart, #5 | Final C run 1: claim at 16:44:43.911 (29,000 processed), then 4 batches to 31,000 by .996, then back on pace (31,500 at 44.163). Sustained unpaced runs (about 20,000 rows/s for 3 s) cost about +1 ms p95. | Rejected: a burst of about 85 ms has no measurable effect |
| Keyset pagination for deep pages, #5 | Page 200 is about 2 ms (report 04 D.2). The list p99 stays at or under 8 ms in the quiet runs. | Not graded, not needed at this mix |

## 5. Limits

- One machine. The load generator, API, worker and Postgres share 11 cores. After about 21:59 the host was busy with other work (camera, video encoder, WhatsApp), which affected the final set's B and O runs and all interleaved runs. The A and C numbers for the final code were taken at 21:50–21:59 (A) and later (C, which is pacing-bound). Their per-statement means agree with the interleaved runs.
- Two runs per configuration. No confidence intervals.
- EXPLAIN totals include in-transaction FK trigger time, as in round 1. The scan-node times and "rows removed" are the comparison, and the pg_stat_statements means from real runs agree with them.
- No 10x end-to-end run (`MAX_JOB_ITEMS` is 50,000). The 465,330-item numbers are EXPLAIN only.
