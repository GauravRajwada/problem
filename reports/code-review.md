# Branch Review: feat/bulk-stage-move-impl

**Range:** `main...HEAD` | **Commits:** 43 | **Files changed:** 85 | **Lines:** +11598 / -85
**Effort:** high, all findings, most severe first.
**Test suite at HEAD:** 21/21 pass (`TEST_DATABASE_URL=.../bulk_test npm test`, 19.1 s).

Severity: important (fix before merge) / pre_existing (comes from the LLD contract on `main`, not this branch's code) / nit.
Verdict: CONFIRMED = traced end to end or reproduced; PLAUSIBLE = reasoned, not proven.

## Ranked findings

### 1. important, CONFIRMED (reproduced): a date past year 9999 in UTC gives 500, not 400
- **File:** `src/common/validation.ts:36-51` (`parseIsoWithOffset`), used by `src/jobs/job-filter.ts:94-99`.
- **Summary:** the check is on the year as typed (>= 1000), not on the UTC instant. A negative offset pushes it to year 10000. `toISOString()` then writes `+010000-...`, which PostgreSQL rejects with `time zone displacement out of range`, and the exception filter returns 500.
- **Failure:** `POST /jobs {"filter":{"created_to":"9999-12-31T23:00:00-14:00","created_by":999999},"target_stage_id":<stage>}` → `500 INTERNAL_ERROR`. The same body with `2026-01-01T00:00:00Z` → `202`. `created_from` fails the same way.
- **Fix:** reject when `new Date(ms).getUTCFullYear() > 9999`, which makes it `400 VALIDATION_FAILED`. Add a test.

### 2. important, CONFIRMED (mutation): no test checks the selection's workspace filter
- **File:** `src/worker/selection.ts:57` (`WHERE o.workspace_id = $2`).
- **Summary:** with the condition replaced by `$2::bigint IS NOT NULL`, all 21 tests still pass.
  - Most tests filter by `stage_id`, and a stage id already belongs to one workspace.
  - `test/filter-bounds.test.ts` filters by time, but its fixed timestamps match no other workspace's deals.
- **Failure:** if a refactor drops the condition, a job filtered by `created_by`, `status`, `value_*` or `created_*` selects other workspaces' deals into `job_items`. `GET /jobs/{id}/items` then shows their names, which leaks data across workspaces. The batch then hits the `(workspace_id, stage_id)` foreign key and the job ends with `attempts_exceeded`.
- **Fix:** add a test with two workspaces and a filter that has no `stage_id` (for example `created_by`). Assert that every item belongs to the job's workspace.

### 3. important, CONFIRMED (mutation): no test checks the worker's advisory lock, and one assertion passes for the wrong reason
- **File:** `src/worker/scheduler.ts:123`, plus `test/resume.test.ts`.
- **Summary:** with `pg_try_advisory_lock($1)` replaced by `$1::bigint IS NOT NULL`, all 21 tests still pass.
  - `resume` runs with 1 slot.
  - `collision` calls `processBatch` directly.
  - The resume tests wait for `health === 'waiting_for_worker'`, which is always true when no lock is taken.
- **Failure:** if the lock is lost, every slot and every worker process runs the same job at once. That causes lock-timeout churn, and `health` never shows `progressing`. The batch guards stop a double move, so the damage is throughput and observability, and no test notices.
- **Fix:** run two worker processes with several slots on one job. Assert that only one advisory lock holder exists at a time and that `health === 'progressing'` mid-run.

### 4. important, PLAUSIBLE: the lock-conflict retry has no limit and can hold a slot forever
- **File:** `src/worker/scheduler.ts:197-205`.
- **Summary:** on `55P03` or `40P01` the loop waits and runs `continue`. That increments neither `batches` nor `attempts`, so the slice never ends.
- **Failure:** an outside session (psql, or a long manual transaction) holds a row lock on a deal in the next batch. The slot retries every ~2.2 s for as long as that lock is held. It never rotates to other jobs, `MAX_ATTEMPTS` never trips, and the job shows `stuck`. No data goes wrong.
- **Fix:** count conflict retries towards `sliceBatches`, or end the turn after N conflicts in a row.

### 5. pre_existing (LLD 4.7 step 4), CONFIRMED (reproduced): retrying the same key can start a second job
- **File:** `src/jobs/job-submit.service.ts:65-66`.
- **Summary:** a new key K2 whose filter matches an active job J1 gets `200` with J1, but K2 is not stored, as the LLD requires.
- **Failure:**
  1. K1 creates J1.
  2. K2 with the same body gets `200` with J1.
  3. J1 completes.
  4. A network retry of K2 gets `202` with a new job J2.
  - J2 moves deals that a person moved back into the filter stage since J1, overwriting that manual edit.
  - K2 sent with a different body at that point gets `202`, not `422 IDEMPOTENCY_KEY_REUSED`.
- **Fix:** this needs a data-model change (storing K2 against J1), which the LLD contract does not allow. Flagged only. At minimum, document it in DESIGN.md section 2, which today names only a retry with a new key.

### 6. nit, CONFIRMED (traced): `BATCH_SIZE=0` completes a job without moving anything
- **File:** `src/config/config.ts:5` accepts 0, and `src/worker/batch.ts:30-44` then reads `LIMIT 0` and marks the job `completed`.
- **Failure:** `BATCH_SIZE=0` gives a job with `status=completed` and every item still `pending`, so the counters no longer add up to `total_items`. Separately, `POLL_INTERVAL_MS=0` makes the poll timer spin.
- **Fix:** require both settings to be >= 1 at startup.

### 7. nit, PLAUSIBLE: a long rate-limit wait outlives `idle_session_timeout`
- **File:** `src/worker/scheduler.ts:117` sets `idle_session_timeout = '60s'`; lines 191-193 and 203 pause while holding the session advisory lock.
- **Failure:** when `BATCH_SIZE / BULK_ROWS_PER_SEC` is over 60 s (for example 500 / 5), the server ends the session during the wait. That releases the job lock, and the next `processBatch` fails.
  - The bucket refills only to about zero, so every later turn waits again and is killed again.
  - After the first batch nothing commits, `attempts` climbs, and the job can end `attempts_exceeded`.
  - No double move.
- **Fix:** refuse at startup when `0 < BULK_ROWS_PER_SEC < BATCH_SIZE / 60`, or cap the wait.

### 8. nit, CONFIRMED (traced): migrate and seed lock keys share the job-id keyspace
- **File:** `scripts/migrate.ts:16` (`727274`) and `scripts/seed.ts:103` (`727275`), against `src/worker/scheduler.ts:123` and `src/jobs/job-health.ts:6-15`.
- **Failure:** when job 727274 is in progress and a container restart runs migrate:
  - the migrator blocks until that job's turn ends;
  - while the migrator holds the key, no worker can claim the job, and `GET /jobs/{id}` reports a lock holder (`progressing` or `stuck`) instead of `waiting_for_worker`.
- **Fix:** use the two-integer form `pg_advisory_lock(k1, k2)` for migrate and seed. That is a separate keyspace.

### 9. nit, CONFIRMED (mutation): the idempotency-key unique index is mostly tested through the filter index
- **File:** `test/idempotency.test.ts`.
- **Summary:** with `UNIQUE (workspace_id, idempotency_key)` removed, only the `422` test fails. The concurrent test and the "same key twice" test still pass, because `jobs_one_active_per_filter` removes the duplicate.
- **Failure:** without the key index, a same-key retry after the job completes creates a second job, and no test notices.
- **Fix:** add a test that submits, waits for completion, resubmits with the same key and body, and expects `200` with the same `reference_id`.

### 10. nit, PLAUSIBLE: no test proves a batch is atomic
- **File:** `test/resume.test.ts:24`, `test/limits.test.ts`.
- **Summary:**
  - At 400 rows/s with batch 100, each batch waits about 250 ms for the rate limit, against a few ms in the transaction. A SIGKILL almost always lands between transactions.
  - `limits` fails on the first write.
- **Failure:** a change that splits the batch into two commits would likely still pass.
- **Fix:** add a test trigger that raises on `UPDATE job_items`, after the deals moved. Assert that no deal moved and no history row exists.

### 11. nit, CONFIRMED (EXPLAIN): `GET /jobs` scans every job
- **File:** `src/jobs/jobs.service.ts:37-43`, against `migrations/*.sql`.
- **Failure:** with 300k jobs in total, listing an empty workspace walks `jobs_pkey` backwards, removes 300,042 rows by filter and takes 31.8 ms. The cost grows with the total job count.
- **Fix:** a new migration adding `jobs (workspace_id, id)`. No contract change.

### 12. nit, PLAUSIBLE: pools have no connect timeout or keepalive
- **File:** `src/database/db.ts:14`.
- **Failure:** during a network partition, `pool.connect()` or a query hangs until the OS TCP timeout, which can be minutes. The slot is stuck for that time. The server side frees the advisory lock through its idle timeouts.
- **Fix:** set `connectionTimeoutMillis` and `keepAlive: true`.

### 13. nit, PLAUSIBLE: two submit conflicts in a row give 500
- **File:** `src/jobs/job-submit.service.ts:69`.
- **Failure:** the matching active job finishes and another job with the same filter becomes active, twice inside one request. The service then throws a plain `Error`, which becomes `500`. This is very rare.

### 14. nit, PLAUSIBLE: one key with two bodies sent at once can get two different jobs
- **File:** `src/jobs/job-submit.service.ts:53-66`.
- **Failure:**
  1. Request 1 (key K, filter X) has inserted job J1 but not committed.
  2. Request 2 (key K, filter Y) matches an active job Z with filter Y. `ON CONFLICT DO NOTHING` resolves on Z's filter index without waiting for J1.
  3. Request 2's key lookup cannot see J1 yet, so it returns `200` with Z.
  - K is now answered with both J1 and Z, instead of `422` for request 2. This only happens when the client misuses the key.

### 15. nit, CONFIRMED (reproduced): a body over 100 KB returns 413 with code `VALIDATION_FAILED`
- **File:** `src/common/exception.filter.ts:37-41`.
- **Failure:** an oversized body returns HTTP `413` with code `VALIDATION_FAILED` and the message `bad request`. LLD maps `VALIDATION_FAILED` to 400, and the message gives no reason.
- **Fix:** return a clear message, or document the 413.

### 16. nit, CONFIRMED (mutation/read): smaller test gaps
- With `FOR UPDATE` removed from `src/worker/batch.ts:36`, `collision` and `resume` still pass. Other guards keep the data correct, so this is defence in depth.
- `test/collision.test.ts:171` writes the selection INSERT by hand instead of calling `runSelection`. If selection ever locked deals, this test would not notice.

### 17. nit, PLAUSIBLE: every `GET /jobs/{id}` reads `pg_locks`
- **File:** `src/jobs/job-health.ts:6-15`.
- **Summary:** reading `pg_locks` takes every lock-manager partition lock, so heavy status polling adds contention across the whole database.
- **Fix:** a heartbeat column, which would change the domain model. Flagged only.

### 18. nit, CONFIRMED (traced): `enable_seqscan` does not leak, but is reset to a fixed value
- **File:** `src/worker/batch.ts:93,103`.
- **Summary:** both calls use `set_config(..., true)`, so the setting is local to the transaction. On an error, `ROLLBACK` restores it, and nothing leaks into pooled connections.
- **Minor:** line 103 forces `on` instead of restoring the previous value, so a database-level `enable_seqscan=off` is overridden for the rest of the transaction (the job counter update only).

## Checked, no issue
- **Advisory lock:** every path that does not throw unlocks, and every path that throws destroys the client. Lock and unlock always run on the same connection.
- **Batches:** one transaction each. Items are locked `FOR UPDATE`, deals `FOR NO KEY UPDATE` in id order. A deal moves only if its stage still equals `from_stage_id`. Counters come from `RETURNING` in the same transaction, and `opportunity_history_one_per_job` blocks a second history row.
- **Rollbacks:** `withTransaction`, `processBatch` and `runSelection` all roll back on error. The `busy_workspace` and `too_many` paths roll back before their follow-up transaction.
- **Dropped connections:** error listeners are on both pools and on every client. The LISTEN client reconnects with backoff and wakes the slots.
- **SQL injection:** none. Only fixed code text is interpolated; every user value is a bound parameter.
- **Workspace isolation:** the job, its items, the job list, deal list/move and the stage list return 404 or empty for another workspace's data. Another workspace's stage in a submit gives `422 STAGE_NOT_IN_WORKSPACE`, as the LLD says.
- **Compose and Dockerfile:** startup order is correct (db healthy → migrate → seed/api/worker), and the test service runs from `dist/` after the prune.
- **`scripts/seed.ts`:** safe to re-run. It is serialised by an advisory lock, and each workspace is built in one transaction.

## Verdict
**NEEDS CHANGES.** Nothing moves a deal twice or makes the counters drift at default settings. Before merge, fix the year-overflow 500 (#1), add tests for the workspace filter and the advisory lock (#2, #3), and put a limit on the conflict retry loop (#4). #5 is a gap in the LLD contract and needs a decision, not a code fix.
