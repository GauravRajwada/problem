# Fixes for the regression findings (report 07)

Input: `reports/07-regression-after-review.md`. Branch `feat/bulk-stage-move-impl`, starting HEAD `4c9482e`. Dev database: container `bsm-dev-pg` (PostgreSQL 16, port 55432). Every fix got a test first. Each new test was run on the code before its fix and failed, then passed after it.

| # | Finding | Severity | Commit |
|---|---|---|---|
| 1 | R-W06: a job blocked by an outside row lock never shows `stuck` | Medium | `d1c0ffd fix(health): judge stuck from committed progress in job_history` |
| 2 | X-01: an outside `FOR UPDATE` taken before the selection holds the slot | Low | `1cedbcd fix(worker): give the slot away when the selection waits on a row lock` |
| 3 | X-03: a bad worker-only setting also stops the API | Low | `9c666a7 fix(config): validate worker-only settings only in the worker` |
| 4 | X-02: README says "21 tests" | Low, docs | `da6b008 docs(readme): correct the test count to 34 and list the new tests` |

Suite: 31 → **34 tests**, all passing, locally and in the compose `test` container.

---

## 1. `stuck` measured from committed progress (medium)

**Cause.** `job-health.ts` decided `stuck` from `jobs.updated_at`. Since the lock-wait fix, every lock-wait turn writes `jobs` twice: the claim (`attempts + 1`) and the give-away (`attempts - 1`). That happens about every 11 s at the defaults, so `updated_at` never got older than `STUCK_AFTER_SEC`.

**Fix.** `stuck` now means: `in_progress`, lock held, and processed (`total_items_completed + total_items_skipped`) has not changed for more than `STUCK_AFTER_SEC`. The time of the last progress comes from `job_history`. It is the `created_at` of the first `in_progress` row after the newest row whose processed differs from the job's current value. If there is no such row (no batch has committed yet), it is the selection row. Claims, give-aways and `attempts` resets keep processed the same, so they do not reset the timer. If the query returns no row, a batch committed after the `jobs` row was read, so the job has just progressed and is not `stuck`.

The health values, their order and the other rules are unchanged. `slow` still uses the same rate query.

**One deliberate difference from the brief.** The brief measured from "the newest row whose processed differs". I measure from the row *after* it, which is the commit that reached the current count. The newest differing row is written one step before that commit. It can be the claim row of the same turn, written before up to 4 lock retries (about 9 s), or a batch row written before a pacing pause (up to 59 s with `BATCH_SIZE=59, BULK_ROWS_PER_SEC=1`). Measuring from it could show `stuck` right after real progress. When no batch has committed, both definitions give the selection time.

**Index and plan.** The query uses `job_history_job_id_id (job_id, id)` from migration 002. A plain `job_id = $1 AND id > <x>` made the planner choose the primary key and filter out 29,603 rows (3.0 ms, 1,026 buffers). With `(job_id, id) > ($1, x) AND job_id = $1`, the scan started at the beginning of the job (77 pages read). The final form bounds the scan on both sides with row comparisons:

```sql
SELECT extract(epoch FROM now() - created_at)::float8 AS secs
FROM job_history
WHERE (job_id, id) > ($1, COALESCE((SELECT id FROM job_history
                                    WHERE job_id = $1 AND total_items_completed + total_items_skipped <> $2
                                    ORDER BY id DESC LIMIT 1), 0))
  AND (job_id, id) <= ($1, 9223372036854775807)
  AND status = 'in_progress'
ORDER BY job_id, id LIMIT 1
```

`EXPLAIN (ANALYZE, BUFFERS)` on `bulk_test`. Job 58 has 20,003 history rows; the table has 49,858.

```
 Limit (actual time=0.048..0.050 rows=1 loops=1)
   Buffers: shared hit=7
   InitPlan 1 (returns $0)
     ->  Limit (actual time=0.024..0.026 rows=1 loops=1)
           ->  Index Scan Backward using job_history_job_id_id on job_history job_history_1
                 Index Cond: (job_id = 58)
                 Filter: ((total_items_completed + total_items_skipped) <> 1000000)
                 Rows Removed by Filter: 1
   ->  Index Scan using job_history_job_id_id on job_history (actual time=0.047..0.047 rows=1 loops=1)
         Index Cond: ((ROW(job_id, id) > ROW(58, COALESCE($0, '0'::bigint))) AND (ROW(job_id, id) <= ROW(58, '9223372036854775807'::bigint)))
         Filter: (status = 'in_progress'::text)
 Execution Time: 0.099 ms
```

With another processed value (no row after the differing one): 5 buffers, 0.131 ms.

**New trade-off (documented in LLD 6).** A job that resumes after more than `STUCK_AFTER_SEC` without a worker shows `stuck` from its claim until its first batch commits, which takes one batch.

**Files.**
- `src/jobs/job-health.ts`: `updated_at` age replaced by `IDLE_SQL`.
- `src/jobs/jobs.service.ts`: dropped the now-unused `idle_sec` column.
- `test/lock-wait.test.ts`: new test, plus `STUCK_AFTER_SEC=5` for the file's API.
- `LLD.md`: 6 "As built, rule 5", the trade-off, and a row in section 10.
- `DESIGN.md`: the health line.
- `README.md`: the health table and `STUCK_AFTER_SEC`.

**Test** ("a job blocked by a row lock shows stuck after STUCK_AFTER_SEC, and completes after release"):
- Setup: worker with 1 slot, `LOCK_TIMEOUT_MS=200`, `LOCK_RETRY_DELAY_MS=50`; API with `STUCK_AFTER_SEC=5`; 120 deals.
- The last deal is held `FOR NO KEY UPDATE` (so the selection is not blocked), then upgraded to `FOR UPDATE` once the selection commits.
- The first batch commits 100 items. The test asserts that `stuck` appears within `STUCK_AFTER_SEC + 10` s of the first lock conflict, and not before `STUCK_AFTER_SEC - 1` s.
- After the release, the job completes and passes `assertJobConsistent`, with 120 completed.

Before the fix:
```
ℹ tests 2
ℹ pass 1
ℹ fail 1
  Error: timed out after 15000 ms waiting for health stuck while the lock is held
```
After:
```
✔ a job blocked by a row lock shows stuck after STUCK_AFTER_SEC, and completes after release (5284.518584ms)
ℹ tests 4
ℹ pass 4
ℹ fail 0
```
(That run included `health.test.ts`. Its fixture cases, `stuck` at 61 s and `slow` at 35 s, still pass on the new query.)

---

## 2. `lock_timeout` in the selection (low)

**Cause.** The selection's `INSERT … SELECT` takes a foreign-key `KEY SHARE` lock on each matching deal. An outside `FOR UPDATE` blocks it, and the selection had no `lock_timeout`, so the slot was held for as long as the outside lock was.

**Fix.**
- `runSelection` now starts its transaction with `set_config('lock_timeout', LOCK_TIMEOUT_MS, true)`, the same setting the batch uses.
- On `55P03` or `40P01`, the transaction rolls back, so nothing is selected and the job stays `created`.
- The scheduler then handles it like a batch's lock wait. It runs `attempts = GREATEST(attempts - 1, 0)` (status `created`), logs `selection … result: lock_wait`, unlocks, destroys the connection and claims again.
- The give-away write is now one `giveAway()` helper that the batch path and the selection path share.

**Files.**
- `src/worker/selection.ts`: new `lockTimeoutMs` argument, and the lock timeout is set.
- `src/worker/scheduler.ts`: catches the lock conflict and calls `giveAway()`.
- `test/collision.test.ts`: the one direct call site of `runSelection`, updated for the new argument.
- `test/lock-wait.test.ts`: new test.
- `LLD.md`: 5.2 "As built", 5.4, and a row in section 10.
- `README.md`: the `LOCK_TIMEOUT_MS` row.

**Test** ("a deal locked FOR UPDATE before submit does not hold the slot during selection"):
- Setup: 1 slot and `MAX_ATTEMPTS=2`. A deal in workspace A is held `FOR UPDATE` before job A is submitted. Job B is submitted in workspace B.
- B completes while the lock is held.
- A is claimed more than `MAX_ATTEMPTS + 1` times and is still `created`, with `total_items` null.
- After the release, A completes and passes `assertJobConsistent`, with 120 completed.

Before the fix:
```
✖ a deal locked FOR UPDATE before submit does not hold the slot during selection (20125.315792ms)
ℹ tests 3
ℹ pass 2
ℹ fail 1
  Error: timed out after 20000 ms waiting for job 6c01325c-51a3-4597-bee2-5ddfd7bd3666 completed while A waits
```
After (full suite):
```
✔ a deal locked FOR UPDATE before submit does not hold the slot during selection (880.144167ms)
ℹ tests 33
ℹ pass 33
ℹ fail 0
```

---

## 3. Worker settings validated only in the worker (low)

**Cause.** There was one config module, imported by both processes, and it parsed and checked every setting when it loaded.

**Fix.** The settings are split by the process that reads them:
- `src/config/config.ts`: `DATABASE_URL` and the shared `int()` parser. All processes and the scripts use it.
- `src/config/api-config.ts`: `PORT`, `STUCK_AFTER_SEC`, `SLOW_BELOW_ROWS_PER_SEC`, `RATE_WINDOW_SEC`, `API_POOL_SIZE`.
- `src/config/worker-config.ts`: the worker's settings, `IDLE_SESSION_TIMEOUT_SEC` and the 60 s pacing check.

The worker still fails fast with the same messages. The API no longer parses worker settings, and the worker no longer parses API settings.

**Files.**
- `src/config/config.ts`, plus the new `api-config.ts` and `worker-config.ts`.
- Imports updated in `src/main.ts`, `src/common/db.service.ts`, `src/jobs/job-health.ts`, `src/worker.module.ts` and `src/worker/scheduler.ts`.
- `test/limits.test.ts`: new test.
- `LLD.md` 7 and `README.md`: configuration notes.

**Test** ("a bad worker-only setting does not stop the API"): the API is started twice, first with `BATCH_SIZE=0 WORKER_SLOTS=0 POLL_INTERVAL_MS=abc MAX_ATTEMPTS=0 MAX_JOB_ITEMS=0`, then with `BATCH_SIZE=500 BULK_ROWS_PER_SEC=5`. Both times it must serve `/health 200`.

Before the fix:
```
✖ a bad worker-only setting does not stop the API (205.628417ms)
  Error: api exited with code 1 before /health was ready:
  Error: WORKER_SLOTS must be an integer >= 1, got "0"
```
After: `✔ a bad worker-only setting does not stop the API (471.340916ms)`. The two existing tests, which check that the worker refuses to start, still pass.

Both processes run by hand with a bad worker setting, after the fix:
```
$ BATCH_SIZE=0 PORT=3999 node dist/src/main.js &  ;  curl localhost:3999/health
{"status":"ok"} 200
$ BATCH_SIZE=0 node dist/src/worker.js
Error: BATCH_SIZE must be an integer >= 1, got "0"
worker exit=1
$ BATCH_SIZE=500 BULK_ROWS_PER_SEC=5 node dist/src/worker.js
Error: BATCH_SIZE / BULK_ROWS_PER_SEC must be under 60 s (the worker's idle_session_timeout), got 500 / 5
worker exit=1
```

---

## 4. Test count (low, docs)

- `README.md`: the two "21" spots (the `logs test` comment and the scope table) and the three "31" spots now say 34. The suite time and the bring-up timing now match the runs below. The coverage table lists the 3 new tests.
- `LLD.md` 8: 31 → 34, "15 added" → "18 added", with a row for each new test. Section 10 row 8 says 34 tests.
- `DESIGN.md` and `BENCHMARKS.md` contain no test count. I checked with `grep`.

---

## Verification

Full local suite after all changes (`npm run build && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test npm test`):
```
✔ a bad worker-only setting does not stop the API (471.340916ms)
✔ a deal locked elsewhere does not hold the slot: other job runs, held job completes after release (4543.90425ms)
✔ a job blocked by a row lock shows stuck after STUCK_AFTER_SEC, and completes after release (5109.209291ms)
✔ a deal locked FOR UPDATE before submit does not hold the slot during selection (880.144167ms)
ℹ tests 34
ℹ pass 34
ℹ fail 0
ℹ duration_ms 35259.277167
```

Clean bring-up: `docker compose -p bsmfix3 up -d --build` (exit 0, 12.6 s).
- `ps`: db healthy; migrate and seed `Exited (0)`; api and worker running.
- `docker wait bsmfix3-test-1` → `0`.
- `ℹ tests 34 / ℹ pass 34 / ℹ fail 0 / ℹ duration_ms 34931.319974`.

**Finding 1 reproduced on the stack** (defaults: `STUCK_AFTER_SEC=60`, 4 slots, 2,000 rows/s):
- Job: Small workspace 1, `{stage_id: 2}` → 10, 3,389 items.
- Locked deal: 19998, the highest id, so it falls in the last batch. It was held `FOR NO KEY UPDATE` during submit, then `FOR UPDATE` for 90 s.
- Health was polled every 2 s.
- Script: `/tmp/bsmfix3/repro.sh`. Output: `/tmp/bsmfix3/repro.out`.

```
submitted 70406709-8a99-4faa-ad80-b2df62cd71b1 at +1s
+1s created queued 0/null
+3s in_progress progressing 3000/3389
+13s in_progress progressing 3000/3389
+15s in_progress slow 3000/3389
…
+63s in_progress stuck 3000/3389
…
+94s in_progress stuck 3000/3389
health counts while held: slow 23 queued 1 stuck 16 progressing 6
first stuck at +63s
forupdate 19998 at 2026-12-20 20:08:50.405446+00
released at 2026-12-20 20:10:20.446905+00
after release: "status":"completed","health":"done" "total_items":3389,"total_items_completed":3389,"total_items_skipped":0
```

`stuck` appeared 60 s after the last committed batch (+3 s) and stayed until the release. Report 07 had 0 `stuck` polls over 90 s.

SQL invariants after completion:
```
job | 1 | completed | 3389 | 3389 | 0 | 0              -- status, total, completed, skipped, attempts
items n/c/s/pending | 3389 | 3389 | 0 | 0
opp_history rows | 3389
bad completed/bad skipped/not in target | 0 | 0 | 0   -- completed items without exactly 1 history row / skipped with any / completed not in target
last job_history = jobs | 1
locked deal | 19998 | completed | 10                    -- moved to the target after the release
job_history rows / lock-wait give-aways | 28
```

`docker compose -p bsmfix3 down -v`: containers, volume and network removed. `docker ps -a --filter name=bsmfix3` lists 0 containers.

## Not done / limits

- Finding 2 was not reproduced on the compose stack. Its suite test runs in the stack's test container (34/34 above).
- The test for fix 3 starts the API only. The refusal by the worker is covered by the two existing `limits` tests and by the manual run above.
