# Fixes for the branch code review

Source: `reports/code-review.md` (18 findings). Branch `feat/bulk-stage-move-impl`, commits `a443ff1..` after `1cc6efa`.
No table, column, path, header, response shape or error code changed.

## How each new test was proved

Each new test was run with its mechanism removed for a moment, seen failing, then run again with the code restored and seen passing. Code mutations were made by copying the file aside and writing `git show HEAD:<file>` (or a `sed` edit) over it, then copying it back. `git diff --stat` was clean after each restore. The key-index mutation (#9) was a schema change on the local test database only.

Common commands:

```bash
docker start bsm-dev-pg
npm run build && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test npm test
# one test:
TEST_DATABASE_URL=... node --test --test-name-pattern="<name>" dist/test/<file>.test.js
```

## Fixed

| # | Finding | Fix | Files | Commit |
|---|---|---|---|---|
| 1 | Date past year 9999 in UTC → 500 | `parseIsoWithOffset` also rejects when `new Date(ms).getUTCFullYear() > 9999` → `400 VALIDATION_FAILED`. Only `created_from` and `created_to` take dates | `src/common/validation.ts`, `test/filter-bounds.test.ts` | `a443ff1` |
| 2 | No test for the selection's workspace condition | Test: two workspaces with deals matching `created_by` + `status`, no `stage_id`; only the job's workspace is selected and moved | `test/isolation.test.ts` | `e16105f` |
| 3 | No test for the job advisory lock | Test: 2 workers × 3 slots, `SLICE_BATCHES=2`, one job. Samples `pg_locks` every 10 ms (max holders must be 1), health must show `progressing`, ≥ 2 claims (rotation), invariants exact | `test/resume.test.ts` | `a63507e` |
| 4 | Unbounded lock-conflict retry | After 5 lock conflicts in a row (`LOCK_CONFLICTS_PER_TURN`) the slice ends cleanly: `attempts = GREATEST(attempts - 1, 0)` (the turn takes back its own claim, so waiting is neither a crash nor erases earlier crashes), unlock, the slot claims again oldest `updated_at` first | `src/worker/scheduler.ts`, `test/lock-wait.test.ts`, LLD 5.4, README config | `20616ef` |
| 5 | Same-key retry after an active-job answer | Documented only (needs a data-model change) | `DESIGN.md` section 2, README limitations | `5056eca` |
| 6 | `BATCH_SIZE=0` etc. | `BATCH_SIZE`, `POLL_INTERVAL_MS`, `WORKER_SLOTS`, `MAX_ATTEMPTS`, `MAX_JOB_ITEMS` must be ≥ 1; process exits at start naming the setting. `BULK_ROWS_PER_SEC=0` (off) still allowed | `src/config/config.ts`, `test/limits.test.ts`, LLD 7, README config | `ddb07ca` |
| 7 | Rate pause longer than `idle_session_timeout` | Exit at start when `BULK_ROWS_PER_SEC > 0` and `BATCH_SIZE / BULK_ROWS_PER_SEC >= 60 s`. The 60 s is one constant shared with the scheduler's `SET idle_session_timeout` | `src/config/config.ts`, `src/worker/scheduler.ts`, `test/limits.test.ts`, LLD 7, README config | `da23ff4` |
| 8 | Migrate/seed lock keys in the job-id keyspace | `pg_advisory_lock(727274, 1)` (migrate) and `(727274, 2)` (seed). Two-int keys show `objsubid = 2`; health matches `objsubid = 1` (bigint), so it stays correct | `scripts/migrate.ts`, `scripts/seed.ts`, `test/health.test.ts`, LLD 6 | `cad8e16` |
| 9 | Key unique index tested only through the filter index | Test: same key + body after completion → `200`, original `reference_id`, one job | `test/idempotency.test.ts` | `34a34a9` |
| 11 | `GET /jobs` scans every job | `migrations/003_jobs_list_index.sql`: `jobs_workspace_id_id ON jobs (workspace_id, id)` | migration, LLD 3.5/9/10, README | `f778c73` |
| 16 | No test for `FOR UPDATE` on the pending-item read | Test: a test connection runs a batch's steps on 50 items and their deals without committing; a second `processBatch` must wait on a lock, then take the next 50 | `test/collision.test.ts` | `638926c` |
| 18 | `enable_seqscan` reset to a fixed `on` | Read `current_setting('enable_seqscan')` in the same query that sets `lock_timeout` (no extra round trip) and restore that value. Still `set_config(..., true)`, local to the transaction | `src/worker/batch.ts`, `test/collision.test.ts` | `1d37ec8` |

Also: `14c9e4e` unrefs the timeout side of `Promise.race` in the new start-up and migrate tests. The timers had kept each test file alive 10 s or 5 s after it passed. Suite time went from 43.0 s to 28.5 s.

## Verification, raw key output

### #1
```
=== WITHOUT FIX
  Error: created_to past year 9999 UTC: expected HTTP 400, got 500 {"error":{"code":"INTERNAL_ERROR","message":"internal error"}}
=== WITH FIX
✔ created_to / created_from past year 9999 in UTC is 400 VALIDATION_FAILED (10.454167ms)
```
The same test checks that `9999-12-31T23:59:59.999Z` is still `202`.

### #2 (mutation: `WHERE o.workspace_id = $2` → `WHERE $2::bigint IS NOT NULL`)
```
=== WITHOUT workspace condition
✖ a filter without stage_id selects and moves only the job's workspace deals (1659.331667ms)
  AssertionError [ERR_ASSERTION]: job must complete, got failed attempts_exceeded: 5
=== WITH
✔ a filter without stage_id selects and moves only the job's workspace deals (593.707958ms)
```

### #3 (mutation: `pg_try_advisory_lock($1)` → `$1::bigint IS NOT NULL`, unlock → `SELECT $1::bigint`)
```
=== WITHOUT advisory lock
✖ two workers with several slots on one job: one lock holder at a time, health progressing (1849.217542ms)
  AssertionError [ERR_ASSERTION]: exactly one lock holder at a time, max seen 0
=== WITH
✔ two workers with several slots on one job: one lock holder at a time, health progressing (3779.8515ms)
```

### #4 (`LOCK_TIMEOUT_MS=200`, `WORKER_SLOTS=1`, `MAX_ATTEMPTS=2`; the test holds `FOR NO KEY UPDATE` on job A's first deal)
`FOR NO KEY UPDATE` is used instead of `FOR UPDATE`: it blocks the batch's deal lock but not the selection's foreign-key `KEY SHARE` lock, so job A's selection can finish while the lock is held.
```
=== WITH FIX
✔ a deal locked elsewhere does not hold the slot: other job runs, held job completes after release (4609.416375ms)
=== WITHOUT FIX (scheduler.ts from HEAD)
✖ a deal locked elsewhere does not hold the slot: other job runs, held job completes after release (20717.573084ms)
=== lock-wait turn keeps its claim (mutation: attempts = attempts)
✖ a deal locked elsewhere does not hold the slot: other job runs, held job completes after release (4538.3385ms)
```
So the test catches both the endless retry and a waiting turn that counts towards `attempts_exceeded`.

### #6, #7
```
=== WITH
✔ worker refuses to start with a zero BATCH_SIZE, POLL_INTERVAL_MS, WORKER_SLOTS, MAX_ATTEMPTS or MAX_JOB_ITEMS (955.745833ms)
=== WITHOUT
✖ worker refuses to start with a zero BATCH_SIZE, POLL_INTERVAL_MS, WORKER_SLOTS, MAX_ATTEMPTS or MAX_JOB_ITEMS (10394.10175ms)
=== WITH
✔ worker refuses to start when BATCH_SIZE / BULK_ROWS_PER_SEC is 60 s or more (498.723625ms)
=== WITHOUT
✖ worker refuses to start when BATCH_SIZE / BULK_ROWS_PER_SEC is 60 s or more (10396.470459ms)
```
Messages: `BATCH_SIZE must be an integer >= 1, got "0"` and `BATCH_SIZE / BULK_ROWS_PER_SEC must be under 60 s (the worker's idle_session_timeout), got 500 / 5`.

### #8 (test holds bigint lock 727274, then calls `runMigrations`)
```
=== WITH
✔ a job lock on id 727274 does not block migrate, and the migrate lock is not a job lock (427.833041ms)
=== WITHOUT (migrate.ts from HEAD)
✖ a job lock on id 727274 does not block migrate, and the migrate lock is not a job lock (5398.997875ms)
```

### #9 (mutation on the test database: `ALTER TABLE jobs DROP CONSTRAINT jobs_workspace_id_idempotency_key_key`)
```
=== WITHOUT key index
✖ same key and body after the job completed is a 200 replay of the first job (522.472459ms)
=== WITH
✔ same key and body after the job completed is a 200 replay of the first job (667.205583ms)
```
Restored with `ADD CONSTRAINT ... UNIQUE (workspace_id, idempotency_key)`. First, the one duplicate job created during the mutated run got a new random key (`UPDATE 1`, local test database only). `pg_get_constraintdef` → `UNIQUE (workspace_id, idempotency_key)`.

### #11: EXPLAIN (ANALYZE), scratch database `bulk_explain`, dropped afterwards
Data: 300,000 completed jobs in 200 workspaces (1,500 each, ids interleaved), plus one empty workspace, `ANALYZE`d. The query is the `GET /jobs` query with a literal workspace id, `LIMIT 21`.
```
=== BEFORE ws=100 (empty)
   Index Scan Backward using jobs_pkey on jobs j (actual time=16.214..16.214 rows=0 loops=1)
     Rows Removed by Filter: 300000
 Execution Time: 16.251 ms
=== BEFORE ws=1 (1500 jobs)
   Index Scan Backward using jobs_pkey on jobs j (actual time=0.019..0.231 rows=21 loops=1)
     Rows Removed by Filter: 4179
 Execution Time: 0.284 ms
=== AFTER ws=100 (empty)
   Index Scan Backward using jobs_workspace_id_id on jobs j (actual time=0.031..0.031 rows=0 loops=1)
 Execution Time: 0.062 ms
=== AFTER ws=1 (1500 jobs)
   Index Scan Backward using jobs_workspace_id_id on jobs j (actual time=0.027..0.038 rows=21 loops=1)
 Execution Time: 0.082 ms
```
Residual, measured: in a second layout, one workspace holds the 15,000 lowest ids and 19 others hold the remaining 285,000. For that old workspace the planner still picks `jobs_pkey` after 003: 15.0 ms, 285,000 rows removed. Its cost model assumes ids are spread evenly (cost 21.22 against 32.58 for the new index). Rewriting `ORDER BY` as `(workspace_id, id)` did not help, because the planner drops the constant column. This is listed in README "Known limitations".

### #16 (mutation: `FOR UPDATE` removed from the pending-item read)
```
=== WITH
✔ second batch waits for the items an open batch holds, then takes the next ones (450.239208ms)
=== WITHOUT FOR UPDATE
✖ second batch waits for the items an open batch holds, then takes the next ones (338.991416ms)
  AssertionError [ERR_ASSERTION]: the second batch must take the next 50 items
    actual: { completed: 0, skipped: 0, done: false },
```
It is deterministic: the test waits until `pg_stat_activity` shows the second batch's backend waiting on a `Lock`, then commits the first.

### #18 (test sets the session's `enable_seqscan = off` and reads it just before the job counter update through a `Proxy` on the client)
```
=== WITH
✔ batch restores the previous enable_seqscan after the item update (437.120917ms)
=== WITHOUT FIX
✖ batch restores the previous enable_seqscan after the item update (327.548375ms)
  AssertionError [ERR_ASSERTION]: enable_seqscan during the job counter update
```

### Full suite after every commit
Run after each code or test commit (the docs-only commits were not run): 22, 23, 24, 25, 26, 27, 28, 29, 29 (#11, no new test), 30, 31, 31 tests, `fail 0` every time. Final run:
```
ℹ tests 31
ℹ pass 31
ℹ fail 0
ℹ duration_ms 28532.827583
```

### Clean bring-up
`docker compose -p bsmrevfix up -d --build`, then `docker wait` on the test container, then `docker compose -p bsmrevfix down -v`:
```
0
migrate exited Exited (0)      migrate-1 | applied: 001_init.sql, 002_speed_indexes.sql, 003_jobs_list_index.sql
seed exited Exited (0)         seed --size small: created 6 in 984 ms
test exited Exited (0)         ℹ tests 31  ℹ pass 31  ℹ fail 0  ℹ duration_ms 27668.33418
```
After `down -v`, no `bsmrevfix` containers or volume remained.

## Not fixed, and why

All of these are listed in README "Known limitations".

| # | Why not |
|---|---|
| 5 | Storing a second key against an existing job needs a data-model change. The contract does not allow one. Documented in DESIGN section 2 |
| 10 | Batch atomicity is still tested only through SIGKILL timing. Left open by decision |
| 12 | No pool connect timeout or keepalive. Left open by decision |
| 13 | Two submit conflicts in a row → `500`. Very rare. Left open by decision |
| 14 | One key with two bodies at once can get two jobs. Client misuse. Left open by decision |
| 15 | Body over 100 KB → `413` with code `VALIDATION_FAILED`. Left open by decision |
| 17 | `pg_locks` read on every `GET /jobs/{id}`. The fix (a heartbeat column) changes the data model |
