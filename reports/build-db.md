# Build — database (seed, SQL review, lock proof)

Hardware: Apple M3 Pro, 11 cores, 18 GB RAM (`sysctl`); Docker Desktop with 11 CPUs and 7.7 GiB (`docker info`). PostgreSQL 16.16 in container `bsm-dev-pg`, default settings (`shared_buffers` 128 MB, `work_mem` 4 MB). Database `bulk_db`. All times are warm cache, one run unless noted; treat them as rough.

## 1. Seed — `scripts/seed.ts`

```bash
node dist/scripts/seed.js [--size small|large]     # default small; --size=large also accepted
npx tsx scripts/seed.ts --size large
```

What it creates (fixed names):

| `--size` | Workspaces ensured |
|---|---|
| `small` (default, `docker compose up`) | `Main workspace` (20,000 deals) + `Small workspace 1..5` (2,000 / 2,750 / 3,500 / 4,250 / 5,000) |
| `large` | `Large workspace` (500,000 deals) + `Small workspace 1..5` |

- Each workspace is one transaction: workspace row, its 12 stages (New Lead … On Hold, `sort_order` 1–12, all active), all deals by one `INSERT … SELECT FROM generate_series`, then one `opportunity_history` create row per deal by one `INSERT … SELECT` (`job_id` NULL, same `stage_id`, `status`, `created_by`, `created_at`). `updated_by = created_by`, `updated_at = created_at`.
- Re-run rule: a workspace whose name already exists is skipped; a missing one is created. Because each workspace commits as a whole, "name exists" means "fully seeded". `--size large` on a small-seeded DB adds only `Large workspace` (Main stays). A session advisory lock (key 727275) serialises two seeds started at once. `ANALYZE` on the four touched tables runs only if something was created.
- Output: one line per seeded workspace present in the DB (all of Main, Small 1–5, Large that exist): `name<TAB>reference_id<TAB>deal count`.
- Data shape: stage by weighted random draw, weights 22/17/13/10/8/7/5/3/2/6/5/2 %. Status: Closed Won → `won`, Closed Lost → `lost`, other stages 92 % `open`, 4 % `abandoned`, 2 % `won`, 2 % `lost`. `created_at` spread linearly over 548 days back from now in id order (ids follow time, as real inserts do). `created_by` uniform over 1–50. `value` log-uniform 500–500,000, 2 decimals. Not seeded with `setseed`, so exact per-stage counts differ slightly between runs.

Measured:

| Run | Command | Result |
|---|---|---|
| small, empty DB | `npx tsx scripts/seed.ts` | 6 workspaces in 928 ms (Main 449 ms), analyze 77 ms |
| small again | same | `nothing to do in 5 ms` |
| large on small-seeded DB | `npx tsx scripts/seed.ts --size large` | Large (500,000) in 7,783 ms, analyze 112 ms, total 7,901 ms |
| large again, compiled | `node build/scripts/seed.js --size=large` | `nothing to do in 3 ms` |
| bad arg | `--size huge` | `Error: --size must be small or large`, exit 1 |

A fresh `--size large` was not timed as one run; its parts above add to about 8.3 s.

Checks (psql on `bulk_db`):

- Rows: `opportunities` 537,500, `opportunity_history` 537,500; deals without a matching create row: 0; deals with `updated_by <> created_by` or `updated_at <> created_at`: 0.
- Large workspace per stage: New Lead 110,420 · Contacted 85,427 · Qualified 64,743 · Discovery 49,781 · Demo Scheduled 39,980 · Proposal Sent 34,817 · Negotiation 24,925 · Contract Sent 14,854 · Verbal Commit 9,911 · Closed Won 30,035 · Closed Lost 24,938 · On Hold 10,169.
- Large status: open 409,694 · won 38,715 · lost 33,813 · abandoned 17,778. `created_at` 2025-06-20 → 2026-12-20; 50 distinct `created_by`; value 500.01 – 499,987.30.
- Size: `opportunities` 78 MB, `opportunity_history` 51 MB (`pg_total_relation_size`).

`Discovery` (stage 76 in the large workspace, 49,781 deals) is a ready ~50k filter for benchmarks: `{"filter":{"stage_id":<Discovery id>},"target_stage_id":<Demo Scheduled id>}`.

## 2. SQL review

Method: scripts in `/tmp/bsm-db-review/` (not in the repo) run with `docker exec -i bsm-dev-pg psql -U postgres -d bulk_db < <file>.sql` or `node <file>.js`. Candidate indexes were created inside `BEGIN … ROLLBACK`, or dropped after, so the DB has no speed index now (checked: `pg_indexes` has no `cand_%`; `jobs`, `job_items`, `job_history` are empty). Synthetic jobs: 10,023 jobs with 1.1 M `job_history` rows (110 per job) for (d)/(e); four jobs with 310,371 `job_items` for 4.10.

| # | Statement (LLD) | Plan today | ms today | Candidate index | ms with it | Verdict |
|---|---|---|---|---|---|---|
| a | 5.2 selection `INSERT … SELECT`, filter `stage_id` = Discovery (49,781 rows) | Seq Scan opportunities (487,719 removed) + Sort; FK triggers: `job_items_job_id_fkey` 286 ms, `job_items_opportunity_id_fkey` 313 ms (49,781 calls each) | 728 (read part 47) | `opportunities (workspace_id, stage_id, id)` → Bitmap Index Scan | 765 (read part 32) | Index does not help selection: ~80 % of the time is the two FK triggers, and the matches are on 7,912 of ~8,500 heap pages. One-shot per job, acceptable. |
| b | 5.3 step 2 next 500 `pending`, simulated 50k job, 100 committed batches | Bitmap scan on `job_items (job_id, opportunity_id)` unique index, then filter (49,000 removed at batch 98) + Sort | 3.8 at 49,000 done; per batch 10.5 / 6.5 / 5.8 / 4.8; 100-batch sum 592 | `job_items (job_id, opportunity_id) WHERE status='pending'` → Index Scan, no sort | 0.26 at 49,000 done; per batch 2.7 / 0.7 / 0.9 / 1.1; sum 92 | **Add.** Today's cost is O(items in job) per batch, so O(n²) per job; small at 50k, grows 100× at 500k items. |
| c1 | 4.5 list, Large, New Lead (110k), page 1 | Index Scan `opportunities_pkey` + filter (37,693 removed) | 2.7 | `opportunities (workspace_id, stage_id, id)` | 0.05 | **Add.** |
| c2 | 4.5 list, same, page 200 (OFFSET 9,950) | same, 73,955 removed | 7.9 | same | 2.6 | Add (same index). Rest is OFFSET cost. |
| c3 | 4.5 list, Large, Verbal Commit (9,911), last page | Parallel Seq Scan + Sort | 16.0 | same | 6.4 | same |
| c4 | 4.5 list, Small workspace 1 (2,000 deals), page 1 | Parallel Seq Scan of all 537k rows | 11.3 | same | 0.16 | **Isolation issue without the index:** a 2k-deal workspace pays for the 500k one. |
| — | 4.6 / 5.3 step 3 lock 500 deals `FOR NO KEY UPDATE` | Index Scan pkey | 0.5 | — | — | Fine |
| — | 5.3 step 5 update 500 deals | Index Scan pkey; FK `(workspace_id, stage_id)` trigger 2.3 ms | 4.5 | — | — | Fine |
| — | 5.3 step 5 history insert 500 rows | unnest + pkey; FK triggers 4.0 + 1.2 ms | 6.7 | — | — | Fine |
| — | 5.3 step 6 update 500 items | unnest + `job_items_pkey` | 7.1 (inflated, see note) | — | — | Fine |
| d | 5.1 claim query (10,000 final, 3 in_progress, 20 created jobs) | Bitmap scans on the existing partial unique indexes `jobs_one_active_per_filter` and `jobs_one_in_progress_per_workspace` | 0.09 | `jobs (updated_at) WHERE status IN ('created','in_progress')` | 0.05 | Not needed: the correctness indexes already serve it. |
| e1 | 6 rate: newest `job_history` row ≥ 30 s old for a job (1.1 M rows) | Parallel Seq Scan (367,473 removed per worker) + top-N sort | 21.2 | `job_history (job_id, created_at)` → Index Scan Backward | 0.03 | **Add.** Runs on every `GET /jobs/{id}`; grows with all history ever written. |
| e2 | 6 `lock_held` on `pg_locks` | Function Scan `pg_lock_status` | 0.26 | — | — | Fine |
| — | 4.8 jobs list, page 1 | Index Scan Backward `jobs_pkey` + filter | 0.08 | `jobs (workspace_id, id)` | 0.04 | Not needed now; revisit if one workspace's jobs become rare among many. |
| — | 4.9 job by `reference_id` | `jobs_reference_id_key` | 0.08 | — | — | Fine |
| f1 | 4.10 items, 50k job among 310k items, page 1 | Index Scan `job_items_pkey` + filter (260,590 removed) | 16.5 | `job_items (job_id, id)` | 0.13 | **Add.** |
| f2 | 4.10 items, page 200 | Parallel Index Scan pkey; joins opportunities for all 10,001 skipped rows | 20.1 | same | 17.3 | Index alone is not enough: the join runs before OFFSET. |
| f3 | 4.10 items page 200, page first then join (`FROM (SELECT … FROM job_items WHERE job_id=$1 ORDER BY id LIMIT … OFFSET …) ji JOIN …`) | Index Scan pkey + filter | 13.6 | same | 1.0 | **Recommend** this query shape to the API author (same result). |
| f4 | 4.10 items `status=skipped`, page 1 | Bitmap on unique index + filter | 3.7 | same | 0.4 | Covered by f1 index |

Note on step 6: the items in that test were inserted in the same transaction, which makes PostgreSQL re-check FKs on update (`job_items_opportunity_id_fkey` 3.6 ms). In the worker the items come from an earlier committed transaction, so step 6 is cheaper. In the 100-batch simulation (b), which commits like the worker, no such re-check occurred.

Per batch of 500 the database work is roughly 15–20 ms (sum of the rows above). With `BULK_ROWS_PER_SEC` 2,000 a batch gets 250 ms, so pacing, not SQL, sets throughput.

Recommended indexes for the performance phase (none applied):

```sql
CREATE INDEX opportunities_ws_stage_id   ON opportunities (workspace_id, stage_id, id);                 -- c1–c4
CREATE INDEX job_items_pending           ON job_items (job_id, opportunity_id) WHERE status = 'pending'; -- b
CREATE INDEX job_items_job_id_id         ON job_items (job_id, id);                                      -- f1–f4
CREATE INDEX job_history_job_created_at  ON job_history (job_id, created_at);                            -- e1
```

## 3. Lock behaviour proof

Two `pg` clients, `node /tmp/bsm-db-review/h_lock.js`, deal X = 37516 (Large workspace, Discovery):

| Step | Result |
|---|---|
| A: `BEGIN`; insert job; selection `INSERT INTO job_items … SELECT` 49,781 rows (includes X); left uncommitted | 544 ms |
| B: `SELECT … WHERE id = X FOR NO KEY UPDATE` (lock_timeout 3 s) | **0.6 ms**, ok |
| B: `UPDATE opportunities SET stage_id = 78 …` + history insert | **1.3 ms**, ok |
| B: `SELECT … WHERE id = X FOR UPDATE` | **3,010 ms, `55P03` lock timeout** — `FOR UPDATE` would wait for the whole selection |
| Reverse: B holds `FOR NO KEY UPDATE` + uncommitted update on X; A inserts a `job_items` row for X | **1.8 ms**, ok |
| Control: A holds an uncommitted `UPDATE` of X; B `FOR NO KEY UPDATE` (lock_timeout 1 s) | 1,012 ms, `55P03` — row lock does serialise two moves |

So LLD 4.6 / DESIGN 3 hold: the FK key-share lock from `job_items` does not block a manual move, in either order, and `FOR UPDATE` would.

## 4. Concerns

1. **`scripts/migrate.ts` cannot run under tsx.** `MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations')` is right only for `dist/scripts/`. `npx tsx scripts/migrate.ts` failed with `ENOENT … scandir '/Users/gaurav/Downloads/Personal/se-dev/migrations'`; I migrated with `node dist/scripts/migrate.js`. Fix (owner of migrate.ts): resolve from the project root, e.g. try `join(__dirname, '..', 'migrations')` when it exists.
2. **Selection cost is FK checks, not the read.** ~600 of 728 ms is the two RI triggers; `job_items_job_id_fkey` re-checks the same `jobs` row 49,781 times. Acceptable at 50k; it is the first thing that grows at 500k (DESIGN 6). No schema change proposed.
3. **Stale stats on `job_items`.** The planner estimated 2 rows for "next 500 pending" against 50k real rows (table analysed while empty). Plans were still fine here; the partial index makes the plan independent of stats.
4. **Planner row estimates for `workspace_id AND stage_id`** were 1 row for a small workspace (real: 159 per worker × 3 ≈ 477) because the columns are correlated. Harmless with the composite index; without it, it chose a whole-table parallel scan. `CREATE STATISTICS` is not needed once the index exists.
5. **`workspaces.name` is not unique.** The seed's re-run rule relies on its own advisory lock, not a constraint. Fine for a seed-only table; no schema change proposed.
6. **No index on FK referencing columns** (`opportunities.workspace_id`, `opportunity_history.opportunity_id`, `job_items.opportunity_id`, `job_history.job_id`). Nothing deletes parent rows, so this costs nothing today; `job_history.job_id` is covered by the recommended index.
7. Vacuum: `last_autovacuum` on `job_items` was 11:45:20 UTC, before the with-index simulation started (11:46:06), so the 0.26 ms result was measured with no vacuum since 49,000 items left `pending`. The no-index run may have overlapped that autovacuum; I cannot tell from the stats.

No change to the domain model or the API contract is needed.
