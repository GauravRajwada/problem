# Performance fixes, round 1

Fixes for the bottlenecks in `reports/03-performance-1.md`, in order of impact. Branch `feat/bulk-stage-move-impl`, date 2026-12-20. Every number below comes from a run I did in this round, on the same machine as report 03 (Apple M3 Pro, 11 cores; Docker Desktop VM with 11 CPUs and 7.75 GiB; `postgres:16-alpine` with the bench override). Nothing is estimated unless it says so.

## Headline

| What (about 46,000 deals moved) | Before (`03a5be1`) | After (`4affb45`) |
|---|---|---|
| Bulk move after an earlier job (real-world stats), pacing off | 10.4 s; first 10 % of batches 882 ms each | **2.4 s**; first 10 % 19.9 ms each |
| Same, default pacing (2,000 rows/s) | 30.3 s | **23.0 s** (the pace itself: 23.3 s on a fresh stack) |
| Bulk move on a fresh stack, pacing off | 2.9 / 2.9 s, 21,439 / 21,418 rows/s | **2.4 / 2.4 s**, 28,726 / 28,707 rows/s |
| Bulk move during load (8 + 8 users), paced | 55.3 / 54.0 s | **23.1 / 22.9 s** |
| Same, pacing off | 38.2 / 38.2 s | **3.1 / 3.2 s** |
| Same workspace, all requests during the paced job, p95 / p99 / max | 23.9 / 33.5 / 2,083.7 ms | **8.5 / 11.1 / 23.1 ms** |
| Other (small) workspace, same, p95 / p99 / max | 39.0 / 52.7 / 98.4 ms | **8.4 / 11.1 / 24.1 ms** |
| Manual moves waiting on a batch's row lock (lock sampler, paced run 1) | 102 of 573 samples | **0 of 253** |
| Kill at ~60 %, kill → completed | 14.75 / 14.70 s | 14.80 / 14.78 s (unchanged; pacing-bound). All proof checks pass |

The B rows measure a closed loop: 8 users per workspace, each sending its next request as soon as the last one returns. After the fixes, each request is cheaper, so the same 16 users sent 2.4× more requests per second (large workspace baseline 801 → 1,934 req/s). The "after" latencies are at more than twice the load.

Commits (one change each):

| Commit | Change |
|---|---|
| `a87dcdf` perf(worker): keep batch item update plan stable after selection | Bottleneck 1 |
| `52e0178` perf(jobs): page job items before joining deal and stage names | Items list (report 03 "anything else") |
| `0ceb156` perf(db): add speed indexes for lists, pending items and health | Bottlenecks 2, 4, 5: `migrations/002_speed_indexes.sql` |
| `4affb45` test(bench): add explain cases for the performance fixes | `scripts/bench/explain-fixes.mjs` |

No table, column or API contract changed. `001_init.sql` is unchanged. The existing harness files are unchanged; `explain-fixes.mjs` is a new file next to them.

## 1. Method

### Runs

| Set | Code / image | Command | Output |
|---|---|---|---|
| before | `03a5be1` (HEAD before this round) | `BENCH_PROJECT=bsmperffix OUT=/tmp/bsmfix/before scripts/bench/run-all.sh` (A, B, C, D) + `node scripts/bench/explain-fixes.mjs --repeat 3` | `/tmp/bsmfix/before/*.json` |
| fix1 | `a87dcdf` (batch fix only, no 002) | `BENCH_PROJECT=bsmperffix STEPS=a OUT=/tmp/bsmfix/fix1 scripts/bench/run-all.sh` + `explain-fixes.mjs` | `/tmp/bsmfix/fix1/*.json` |
| after | `4affb45` (everything) | `BENCH_PROJECT=bsmperffix OUT=/tmp/bsmfix/after scripts/bench/run-all.sh` + `explain-fixes.mjs` | `/tmp/bsmfix/after/*.json` |

Tables are the output of `node scripts/bench/summarize.mjs <dir>`, or copied from the raw JSON. Every A, B and C run starts from `down -v` + `up` + `seed --size large` (the harness's `fresh`).

### Which code each run used (checked)

The harness never builds images. `fresh` runs `compose up -d --wait` without `--build`, and `grep build scripts/bench/*` has no match. The image `bulk-stage-move:local` is built once per set by `scripts/bench/compose.sh build`, before the set starts:

- before: built at HEAD `03a5be1` with a clean tree, image `sha256:c97c755e…`, created 13:18:05Z. My first edits were saved at 14:17Z. During the before run I checked the running containers: api and worker used image `c97c755e…`, `/app/migrations` held only `001_init.sql`, and `dist/src/worker/batch.js` held the old `unnest` statement (`grep -c unnest` = 2, `grep -c array_position` = 0). The baseline therefore ran the old code.
- fix1: built from a clean `git worktree` of `a87dcdf` (`/tmp/bsmfix/wt-fix1/scripts/bench/compose.sh build`), image `sha256:9d84eceb…`. In the container: only `001_init.sql`; `array_position` present.
- after: built from a clean tree at `4affb45`, image `sha256:6a3c3db1…`. In the container: `001_init.sql`, `002_speed_indexes.sql`.

My "before" reproduces report 03 within run-to-run spread (for example a-stale-0 10.4 s against 10.5 s; small-workspace list p50 24.2 ms against 24.1 ms).

### EXPLAIN cases

`scripts/bench/explain-fixes.mjs` runs every case in a transaction that is rolled back. It creates or drops the 002 indexes inside that transaction, so it runs the same cases with and without 002 on any stack. Each case runs 3 times, and all three execution times are listed. I ran it on all three stacks; the numbers below are from the "after" stack unless marked. The harness's own suite (`run.mjs explain`, D) ran in each `run-all.sh`.

## 2. Bottleneck 1: batch item update becomes a 3 s nested loop after any earlier job

### Root cause

After any job finishes, autoanalyze records `job_items.status` with no `pending` values. For the next job the planner estimates 1 pending row. It then runs `UPDATE job_items ji … FROM unnest(ids, statuses, remarks) u WHERE ji.id = u.id AND ji.status = 'pending'` as a nested loop. The outer side is a sequential scan of every pending item, and `unnest` is rescanned for each of them. The plan only changes when autovacuum analyzes `job_items` again, after about 10 % of the job. Meanwhile each such batch holds row locks on its 500 deals for about 3 s, so manual moves wait.

Before (explain-fixes, before stack, `item_update__old_stmt__no_002`):

```
->  Nested Loop  (cost=0.01..2283.72 rows=1 width=174) (actual time=2.005..3040.578 rows=500 loops=1)
      Rows Removed by Join Filter: 25000000
      ->  Seq Scan on job_items ji  (cost=0.00..2272.46 rows=1 width=14) (actual time=1.946..7.598 rows=50001 loops=1)
Execution Time: 3050.175 ms        (3 runs: 3050.2 / 2981.9 / 2900.5)
```

### Change (`a87dcdf`, `src/worker/batch.ts`)

The update now touches one table, reached through its primary key. There is no join left, so no join order depends on the estimate:

```sql
UPDATE job_items
SET status = CASE WHEN id = ANY($2::bigint[]) THEN 'skipped' ELSE 'completed' END,
    remark = ($3::text[])[array_position($2::bigint[], id)],
    updated_at = now()
WHERE id = ANY($1::bigint[]) AND status = 'pending'
RETURNING status
```

`$1` is every item of the batch, `$2` the skipped items, `$3` their remarks. The decisions are the same as before: `completed` when the deal is still in `from_stage_id`, otherwise `skipped` with `already_in_target` or `stage_changed: …`. The `pending` guard and the "count what `RETURNING` gives back" rule are unchanged. The collision tests (`stage_changed`, `already_in_target`) and the two-worker test still pass.

With only one relation, the planner can choose between an index scan on the primary key, an index scan on `job_items_pending`, or a sequential scan. All three are linear in the rows they touch. None is quadratic.

### Before / after

EXPLAIN, same stale-stats setup (300 finished items → `ANALYZE` → selection of 50,001 pending → update of the first 500), ms for 3 runs:

| Case | before stack | after stack |
|---|---|---|
| old statement, no 002 | 3050.2 / 2981.9 / 2900.5 | 3021.7 / 3050.2 / 3071.1 |
| old statement, with 002 | 16.7 / 17.1 / 18.4 | 17.5 / 21.4 / 20.5 |
| **new statement, no 002** | 8.6 / 9.0 / 8.8 | 8.9 / 8.9 / 8.4 |
| **new statement, with 002** (what ships) | 13.6 / 13.7 / 13.2 | 16.8 / 16.5 / 16.5 |
| new statement, with 002, all 500 items skipped (worst case for `array_position`) | 13.8 / 14.4 / 15.5 | 26.0 / 22.1 / 18.8 |
| alternative: old statement, no 002, `ANALYZE job_items` after the selection | 8.8 / 9.0 / 9.8 (ANALYZE itself 24.8 / 25.7 / 26.4 ms) | 9.2 / 9.2 / 8.8 |

These EXPLAIN times include about 6.5 ms of FK triggers (`job_items_job_id_fkey` and `job_items_opportunity_id_fkey`, 500 calls each). They fire only because the test inserts the items in the same transaction. In the worker the items come from the committed selection, and the real per-call mean is lower (below).

With 002 and stale stats, the new statement uses `job_items_pending` and filters on `id`. It walks the pending entries (`Rows Removed by Filter: 49501`, about 4.5 ms at the start of a job), and that walk shrinks to 0 as the job progresses. This is the remaining cost of trusting a stale estimate. It is linear, not quadratic. Without the estimate problem (fresh or analyzed stats) the planner takes the primary key.

End to end (A, `summarize.mjs`), bulk move after an earlier finished job ("a-stale": one small job, then `ANALYZE job_items`, then the bulk job):

```
| run          | rps  | total_items | API wall (s) | selection (ms) | batch phase (s) | rows/s  | batch period first 10 % / middle / last 10 % (ms) |
before (03a5be1)
| a-stale-2000 | 2000 | 46008       | 30.3         | 762.8          | 29.6            | 1555.8  | 952.9 / 249.8 / 249.1 |
| a-stale-0    | 0    | 45923       | 10.4         | 791.8          | 9.6             | 4772.9  | 882.2 / 21.3 / 19.6   |
fix1 (a87dcdf, no 002)
| a-stale-2000 | 2000 | 46069       | 23.3         | 740.6          | 22.5            | 2046.4  | 167 / 250.4 / 249.4   |
| a-stale-0    | 0    | 46265       | 2.5          | 792.9          | 1.7             | 27867.8 | 15.7 / 18.1 / 20      |
after (4affb45)
| a-stale-2000 | 2000 | 45714       | 23.0         | 740.7          | 22.3            | 2053.9  | 167.8 / 250 / 250     |
| a-stale-0    | 0    | 46027       | 2.4          | 735            | 1.6             | 28225.8 | 19.9 / 17.9 / 15.3    |
```

pg_stat_statements for the item update (calls / total ms / mean ms / max ms):

```
before a-stale-0       92 / 8092.8 / 87.97 / 1978.9
fix1   a-stale-0       93 /  155.6 /  1.67 /    1.9
after  a-stale-0       93 /  374.0 /  4.02 /    6.5
after  b-during-2000-1 92 /  442.0 /  4.80 /    8.8     (before, same run: 92 / 35780.7 / 388.92 / 2721.1)
```

Under load (B, paced run 1), per-batch time in the first 10 %: before 2,605.9 ms mean (max 2,752); after 166.7 ms (max 250.1), which is the pace. The lock sampler saw manual moves waiting on a batch in 102 of 573 samples before and 0 of 253 after. The max `PUT …/stage` latency fell from 2,083.7 ms to 23.1 ms.

### Trade-off

- The statement is less obvious than a join; the code comment says why it is written this way. The array lookup is O(skipped × batch) per batch: at worst 500 × 500 comparisons, measured at 18.8–26.0 ms. In real runs skipped items are rare (0–577 per 46,000-item job).
- With 002, early batches of a job that follows another job still walk the pending index (shown above). Per-batch mean after the fix: 4.0–4.8 ms, against 1.67 ms with the batch fix alone and no 002. That is the price of the partial index for this one statement. The pending read it serves saves more (section 4), and the job as a whole is faster with both (fix1 a-stale-0 2.5 s → after 2.4 s; a-raw 22,301–22,461 → 28,707–28,726 rows/s).
- Not adopted: `ANALYZE job_items` after the selection. It works (9 ms update, 25 ms ANALYZE per job). But it depends on statistics again: the sample is 30,000 rows, and once job_items holds millions of finished rows the pending share can still be underestimated. Run inside the selection transaction, it holds `ShareUpdateExclusiveLock` on `job_items` until commit, which serialises selections of different workspaces. The structural fix makes the bad plan impossible, with no extra lock or per-job cost.

## 3. Bottleneck 2: no index for listing a stage (isolation hole)

### Root cause

`opportunities` had only its primary key. A small workspace's deals sit at the end of the id range, so its list query scanned all 537,500 deals in parallel. A small tenant paid for the biggest tenant's size.

### Change (`0ceb156`)

`CREATE INDEX opportunities_workspace_stage_id ON opportunities (workspace_id, stage_id, id);` It matches the list query's `WHERE workspace_id AND stage_id ORDER BY id`, and it is also used by the selection's stage filter.

### Before / after

Harness D suite (`run.mjs explain`, "as_is" on each stack), execution time in ms:

| List case | before | after |
|---|---|---|
| Small workspace 5, stage 1, page 1 | **8.440** (`Parallel Seq Scan on opportunities … Rows Removed by Filter: 172138` × 3) | **0.065** (`Index Scan using opportunities_workspace_stage_id … rows=51`) |
| Large, stage 9 (~10k deals), page 100 | 16.298 | 2.080 |
| Large, stage 1 (~110k), page 200 | 3.297 | 1.816 |
| Large, stage 1, page 1 | 0.045 | 0.051 |
| Large, stage 9, page 1 | 0.157 | 0.077 |

Under load (B, baseline with no job, 30 s each). The list query in pg_stat_statements went from 35,823 calls / 339,872.9 ms total / 9.49 ms mean (before, b-during-2000-1) to 57,310 calls / 11,151.7 ms / 0.19 ms mean (after). `opportunities` seq scans in the same window: 33,682 scans and 6,347,270,686 tuples read before; 0 and 0 after.

| B baseline, list endpoint, p50 / p95 / p99 (ms) | before run 1 | after run 1 |
|---|---|---|
| large workspace | 6.2 / 15.5 / 28.2 (480 req/s) | 2.6 / 5.0 / 7.1 (1,160 req/s) |
| small workspace | 24.2 / 36.7 / 50.8 (231 req/s) | 2.5 / 4.3 / 6.7 (1,188 req/s) |

The small workspace's lists are no longer slower than the large one's.

### Write cost

- Every insert and every `stage_id` change also updates this index; bulk moves change `stage_id` on every deal. EXPLAIN of the batch's `UPDATE opportunities SET stage_id … WHERE id = ANY(500 ids)`: 3.0 / 2.6 / 2.8 ms without the index, 3.5 / 3.6 / 4.0 ms with it (after stack), so about +0.8 ms per 500 deals. End to end the unpaced job got faster, not slower: fix1 22,301 / 22,461 rows/s against after 28,726 / 28,707 rows/s, because the pending read saves more (section 4).
- Size: 38 MB after the seed and one job, against 11 MB for the primary key. The seed inserts deals in id order with random stages, which splits index pages. A rolled-back `REINDEX` gives 20 MB, so about 18 MB is page-split slack. It costs memory, not correctness. A seed that inserted before building the index would avoid it. Not changed: the seed is not the product.

## 4. Bottleneck 4: the batch's pending read walks finished items

### Root cause

`SELECT … FROM job_items WHERE job_id = $1 AND status = 'pending' ORDER BY opportunity_id LIMIT 500 FOR UPDATE` used the unique index `(job_id, opportunity_id)` and filtered out every finished item, so it grew with progress. The index named in `DESIGN.md`, `(job_id, id) WHERE status = 'pending'`, has the wrong column order for this query. The D suite shows the planner ignores it (8.35 ms at 90 %).

### Change (`0ceb156`)

`CREATE INDEX job_items_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending';` It has the query's key and order and holds only unfinished items.

### Before / after

Harness D suite, pending read at 90 % progress: before **8.590 ms** (`Index Scan using job_items_job_id_opportunity_id_key … Rows Removed by Filter: 41174`, `Buffers: shared hit=83174`). After **1.947 ms** (`Index Scan using job_items_pending … rows=500`, `Buffers: shared hit=1092`). At 0 %: 0.204 → 0.173 ms.

Harness A, the same read after the last item ("pending read at end"): before 7.8–10.7 ms over the 7 A runs; after 0.40–0.73 ms.

Unpaced batch period first 10 % / middle / last 10 % (fresh stack, a-raw): before 25.8 / 23.5 / 19.9 and 26.1 / 23 / 21.4 ms. fix1 24.1 / 22.8 / 20.1 and 23.9 / 22 / 20 ms. After 19.5 / 18.1 / 15.2 and 19.3 / 17.6 / 15.3 ms.

### Write cost

The selection inserts every item into this index as well. Status changes on items are no longer HOT-eligible, because `status` is in the index predicate, so each item update also writes the other `job_items` indexes. The item update cost and the selection cost are in sections 2 and 6. Size: 1,432 kB after one 46,000-item job; it shrinks back as items finish, once vacuum runs.

## 5. Items list and health (report 03 bottleneck 5 and "anything else")

### GET /jobs/{id}/items: join then page

Root cause: the query joined `opportunities` and `stages` for every row before `OFFSET`, so page 200 joined 10,000 rows to return 50. Separately, with no `(job_id, id)` index, the item list of any job that is not the first in `job_items` walks the primary key past every older job's items.

Changes: `52e0178` pages `job_items` in a subquery (same `WHERE`, `ORDER BY id`, `LIMIT`, `OFFSET`) and then joins the names for that page. `0ceb156` adds `job_items (job_id, id)`. Both joins are inner joins on keys that always match, so the rows and their order are unchanged (the resume test lists pending items through this endpoint and passes).

explain-fixes, after stack, ms (3 runs):

| Case | old shape, no 002 | new shape, no 002 | old shape, 002 | **new shape, 002** |
|---|---|---|---|---|
| bulk job is the only large job, page 1 | 0.17 / 0.09 / 0.08 | 0.10 / 0.08 / 0.07 | 0.11 / 0.11 / 0.08 | 0.09 / 0.08 / 0.08 |
| same, page 200 | 9.38 / 7.99 / 7.92 | 1.23 / 1.09 / 1.09 | 8.96 / 8.79 / 8.15 | **1.14 / 1.03 / 1.05** |
| same, `status=skipped`, page 1 (0 skipped items) | 13.5 / 10.8 / 11.2 | 11.0 / 10.9 / 11.1 | 10.9 / 11.3 / 11.1 | 10.9 / 10.9 / 11.3 |
| job after 300,000 older items, page 1 | 150.5 / 38.7 / 25.5 | 26.1 / 25.1 / 26.4 | 0.54 / 0.41 / 0.42 | **0.12 / 0.11 / 0.12** |
| same, page 200 | 31.3 / 27.4 / 27.4 | 28.0 / 26.2 / 25.4 | 8.88 / 7.98 / 7.95 | **1.03 / 1.01 / 1.06** |
| same, `status=skipped`, page 1 | 15.7 / 17.2 / 16.3 | 16.4 / 15.6 / 15.2 | 3.85 / 2.88 / 3.10 | **3.21 / 2.98 / 2.91** |

`(job_id, id)` does nothing while the job is the only large one in `job_items` (rows 1–3). It is needed once older jobs exist, which is every real workspace, since `job_items` is never trimmed. A status filter still reads all of the job's items (3 ms for 50,001). A `(job_id, status, id)` index would fix that. It is not added: it is one more index on the hot write path, for a rarely used filter.

Write cost: one more entry per item at selection; 2,856 kB after one job. It is included in the selection numbers in section 6.

### Health rate base (`GET /jobs/{id}` on a running job)

Root cause: the three `job_history` lookups filter by `job_id` with no index on it, so they scan all job history, which grows by about 105 rows per job and is never trimmed.

Change: `CREATE INDEX job_history_job_id_id ON job_history (job_id, id);` It serves the two `ORDER BY id` branches directly and the `created_at` branch by reading only the job's own rows (about 105).

explain-fixes with 10,000 earlier jobs × 110 rows (1.1 M rows): before 22.3 / 21.4 / 21.8 ms (`Parallel Seq Scan on job_history … Rows Removed by Filter: 366668`); after 0.145 / 0.086 / 0.084 ms (`Bitmap Index Scan on job_history_job_id_id … rows=105`). On a fresh stack the difference does not show (report 03 D.6: 0.118 ms).

Write cost: one index entry per history row, about 105 per job. Negligible.

## 6. Bottleneck 3: selection is mostly foreign-key checks (accepted)

### Root cause

Each item insert runs two RI triggers: `job_items_job_id_fkey` locks the same `jobs` row `FOR KEY SHARE` 50,001 times, and `job_items_opportunity_id_fkey` locks each selected deal.

explain-fixes, selection of 50,001 items, before stack, ms (3 runs):

```
selection__no_002   770.2 / 740.9 / 773.5   job_id_fkey 317.3 ms, opportunity_id_fkey 352.4 ms (50,001 calls each); read 27.9 ms (pkey scan)
selection__002      810.5 / 827.6 / 831.7   job_id_fkey 316.0 ms, opportunity_id_fkey 345.9 ms; read 14.1 ms (opportunities_workspace_stage_id)
```

After stack: no_002 806.8 / 572.6 / 582.8, with 002 598.7 / 599.1 / 618.0. These runs are noisier. In one, the `job_id` trigger took 108 ms instead of about 316 ms, which I cannot explain from the plan. A runs, selection ms: before 723–792, after 735–799. D-bulk: 734 before, 830 after.

### What I checked

- Warm table. Report 03 mentioned a single 137 ms selection on a table that had "stood for some minutes". Three back-to-back runs on a stack that had already served a bulk job, its load and its scans gave 741–773 ms (before stack). That 137 ms does not reproduce here.
- The index lowers the read part (27.9 → 14.1 ms) but adds two more index inserts per item (`job_items_pending`, `job_items_job_id_id`, on top of the primary key and the unique key). On the before stack the net is +40 to +60 ms (about +6 %).
- Nothing cheap and safe removes the triggers without a schema change. Dropping or weakening a foreign key changes the schema contract (LLD 3.2). `session_replication_role = replica` skips triggers but needs superuser and disables every FK check. A deferrable FK still runs one check per row at commit.

### Decision

Accepted as is. The selection runs once per job, for 0.6–0.8 s, and holds only key-share locks, which do not block manual moves (DESIGN 3). It scales linearly. DESIGN §6 already plans paged selection for 10× jobs, and that bounds it.

## 7. Correctness

`npm run build && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test npm test` after each code change: `tests 21, pass 21, fail 0`. The test helper applies migration 002 to `bulk_test` (`schema_migrations`: `001_init.sql`, `002_speed_indexes.sql`; all four indexes present in `pg_indexes`).

C, kill at ~60 % with the worker down 5 s, after (raw `summarize.mjs`):

```
| run | total_items | processed when killed | kill->restart (ms) | last commit before -> first batch after (ms) | restart -> completed (ms) | kill -> completed (ms) | job wall (s) | completed + skipped = total | pending | history rows = completed | completed without exactly 1 history row | history for skipped | completed not in target | other deals changed |
| 1 | 46167 | 28500 | 6371 | 6530 | 8425 | 14796 | 28.8 | true | 0 | true (46167) | 0 | 0 | 0 | 0 |
| 2 | 45804 | 28000 | 6334 | 6530 | 8450 | 14784 | 28.6 | true | 0 | true (45804) | 0 | 0 | 0 | 0 |
```

Before: 14,748 / 14,696 ms kill → completed, every check true / 0. C is bound by the pace and the 5 s outage, so it does not change.

Every A and B job ended `completed` with `completed + skipped = total_items`. B had 0 errors in every run.

## 8. B in full (after)

Raw `summarize.mjs` for `/tmp/bsmfix/after`. The before tables are in `/tmp/bsmfix/before-summary.md` and match report 03 section B within run spread.

```
BULK_ROWS_PER_SEC=2000, run 1: job 45558 items (45123 completed, 435 skipped), job wall 23.1 s, batch phase 2047.6 rows/s; health seen {"queued":5,"progressing":109,"done":1}; lock-wait samples 0/253 (max 0 waiting)
| large | ALL    | 58033 | 1934.1 | 0 | 3.2 / 8.3 / 11.1 / 61.2 | 42549 | 1823.7 | 0 | 3.5 / 8.5 / 11.1 / 23.1 |
| large | job    | 2888  | 96.3   | 0 | 2.3 / 4.2 / 6.6 / 29.4  | 2113  | 90.6   | 0 | 4.4 / 7.3 / 9.5 / 14.2  |
| large | list   | 34816 | 1160.4 | 0 | 2.6 / 5 / 7.1 / 26.4    | 25558 | 1095.4 | 0 | 2.7 / 5.1 / 7.3 / 17.3  |
| large | move   | 14520 | 483.9  | 0 | 6.4 / 10.3 / 13.2 / 30.1| 10681 | 457.8  | 0 | 6.7 / 10.3 / 13.2 / 23.1|
| small | ALL    | 59577 | 1985.6 | 0 | 3 / 8.2 / 11 / 51.5     | 44457 | 1905.5 | 0 | 3.1 / 8.4 / 11.1 / 24.1 |
| small | list   | 35632 | 1187.6 | 0 | 2.5 / 4.3 / 6.7 / 51.5  | 26716 | 1145.1 | 0 | 2.6 / 4.4 / 6.9 / 13    |
BULK_ROWS_PER_SEC=2000, run 2: job 45398 items, job wall 22.9 s, batch phase 2063.5 rows/s; lock-wait samples 0/250
| large | ALL    | 59549 | 1984.8 | 0 | 3.1 / 7.9 / 10.7 / 61   | 45390 | 1964.6 | 0 | 3.2 / 7.9 / 10.5 / 22.6 |
| small | ALL    | 61632 | 2054.2 | 0 | 2.8 / 7.8 / 10.6 / 44   | 47780 | 2068   | 0 | 2.8 / 7.8 / 10.4 / 24.9 |
BULK_ROWS_PER_SEC=0, run 1: job 45271 items, job wall 3.1 s, batch phase 20939.1 rows/s; lock-wait samples 0/52
| large | ALL    | 56556 | 1884.9 | 0 | 3.3 / 8.4 / 11.2 / 59.3 | 6076  | 1857.7 | 0 | 3.3 / 8.5 / 11.4 / 28   |
| small | ALL    | 58096 | 1936.3 | 0 | 3.1 / 8.4 / 11.2 / 54.7 | 6246  | 1909.6 | 0 | 3 / 8.6 / 11.4 / 28.7   |
BULK_ROWS_PER_SEC=0, run 2: job 45458 items, job wall 3.2 s, batch phase 20572 rows/s; lock-wait samples 0/52
| large | ALL    | 54429 | 1814   | 0 | 3.4 / 8.7 / 11.4 / 51.9 | 5798  | 1766.2 | 0 | 3.5 / 9.1 / 12.7 / 23.3 |
| small | ALL    | 56012 | 1866.8 | 0 | 3.2 / 8.6 / 11.5 / 63.2 | 6006  | 1829.5 | 0 | 3.2 / 8.9 / 12.4 / 23.9 |
```

(Columns: workspace, endpoint, baseline n / rps / err % / p50 / p95 / p99 / max, during n / rps / err % / p50 / p95 / p99 / max. Rows for create, job and move of runs 2–4 are in the JSON; none had an error, and no "during" max was over 28.7 ms.)

Reading it:

- Different workspace: during the paced job, p95 +0.2 ms and p99 +0.1 ms over its baseline (run 1), max 24.1 ms. Before: +4.9 ms p95, +6.3 ms p99, max 98.4 ms.
- Same workspace: p95 +0.2 ms, p99 ±0, max 23.1 ms (before: max 2,083.7 ms, a manual move waiting on a stalled batch).
- `GET /jobs/{id}` on the running bulk job: p50 2.3 → 4.4 ms against the baseline. That is the health lookup (`pg_locks` + rate base) plus shared load. It was 4.8 → 9.2 ms before.
- The unpaced "during" windows are only 3 s (about 6,000 requests), so their p99 rests on about 60 samples.

## 9. Production caveats and what is left

- `CREATE INDEX` without `CONCURRENTLY`: the migrator runs each file in a transaction, and `CONCURRENTLY` cannot run in one. On a live table, `CREATE INDEX` blocks writes for the build. That is fine for a fresh database and for this repo's `docker compose up`. On an existing production database, run the four statements by hand with `CREATE INDEX CONCURRENTLY`, outside a transaction, before deploying, and mark `002_speed_indexes.sql` as applied, or use `IF NOT EXISTS`.
- `job_items_pending` makes item status updates non-HOT, and every finished item leaves dead entries in all `job_items` indexes until vacuum. `job_items` is never trimmed (DESIGN §6, "another week" 5).
- `opportunities_workspace_stage_id` carries about 18 MB of page-split slack from the seed (section 3).
- Items list with a status filter still reads all of a job's items (3 ms for 50,001). Accepted.
- Selection FK cost is accepted (section 6).
- Docs not updated in this round (outside the brief's scope): `DESIGN.md` §1 still names `job_items (job_id, id) WHERE status = 'pending'`, and the index that exists is `(job_id, opportunity_id)`. `LLD.md` §3.5 still says "No speed indexes yet". Both should point to migration 002.
- The API's manual move sets no `lock_timeout`. With the stall gone, the worst wait seen is one normal batch (max `PUT` 23.1 ms). Not changed.
- Same limits as report 03: one machine, load generator on the host, two runs per configuration, closed-loop load.
