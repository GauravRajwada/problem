# Bulk Stage Move — Design

The job: move every deal that matches a filter (stage, owner, status, value range, date range) to one target stage, in the background, safely. Details of tables and endpoints are in `LLD.md`.

## 1. How the job is chunked and how it survives a restart

The job runs in two steps.

1. Selection. The first statement marks the job `in_progress`; if another job of the workspace is running, the database refuses it in about 1 ms, before any deal is read. Then one `INSERT … SELECT` copies every matching deal into `job_items` with the deal's stage at that moment (`from_stage_id`), and sets `total_items`, in the same transaction. If more than 50,000 deals match, the transaction rolls back and the job fails with `too_many_matches`; nothing is moved. The selection either fully happens or not at all, so it needs no resume logic. It does not lock deals for update. The foreign key from `job_items` only takes PostgreSQL's light key-share lock on each selected deal until the selection commits.
2. Batches. Each batch is one transaction: take and lock the next 500 `pending` items, lock those deals in id order, move the ones still in `from_stage_id`, write history, mark the items (only while still `pending`), add the counts PostgreSQL returns to the job counters, commit.

There is no cursor column. The "cursor" is `job_items.status = 'pending'`, and it is committed in the same transaction as the moves. A worker killed at 30,000 of 50,000 loses at most the open batch, which rolls back completely. The next worker continues with the first `pending` item.

"Correct" after a resume means:

- every item has a final status;
- every moved deal has exactly one history row for this job (enforced by a unique rule);
- `total_items_completed + total_items_skipped = total_items`.

There is no item-level `failed`. A batch is one transaction, so an error on any deal rolls back the whole batch and the job retries it; a job that keeps failing ends `failed` as a whole (below).

While the job is half done, the user sees `in_progress`, the counters, and `health = waiting_for_worker` until a worker takes it back (within 5 s). `GET /jobs/{id}/items?status=pending` lists exactly the deals not yet handled.

If the job ends `failed` (too many matches, or 5 claims in a row that ended badly), the work already done stays done, the rest stays `pending`, and the `remark` says why. The user can submit again with a new key; deals already in the target are not selected again.

`health` tells the states apart, checked in a fixed order: `failed` (status), `waiting_for_worker` (no worker holds the lock), `stuck` (lock held, no commit for 60 s), `slow` (lock held, rate over the last 30 s below 200 items/s), `progressing`. The rate uses a recent window, not the lifetime average, so a job that stops moving does not keep showing `progressing`.

The index that makes chunking cheap is `job_items (job_id, id) WHERE status = 'pending'`. It holds only unfinished items, so "next 500" costs the same at item 1 and at item 49,500. It is confirmed in the index review after the first benchmark.

Worker ownership uses a PostgreSQL advisory lock on the job id, held by the worker's connection. A crash closes the connection and releases the lock at once. A frozen worker keeps the lock, so no second worker can run the same job; connection timeouts (60 s) end that state. This replaces lease columns and fencing logic.

The lock is not the only guard. The batch locks its `job_items` rows and updates them only while `pending`, and counts only the rows PostgreSQL says it changed. So even if two workers ever ran the same job (for example after a lock leaked through a reused connection), a deal is moved once and the counters cannot pass the total. The unique index on `opportunity_history (job_id, opportunity_id)` is the last backstop. A connection that had any error is destroyed, never returned to the pool.

A job that kills its worker every time would be retried forever. `jobs.attempts` counts claims in a row that did not end cleanly; it is raised at claim and reset at every clean end. Above 5, the job fails with `attempts_exceeded`.

## 2. Idempotency

- Key: a UUID the client creates once per user action and sends in `Idempotency-Key`. It resends the same key on every retry.
- Stored: `jobs.idempotency_key` (type `uuid`), unique per workspace, in PostgreSQL. It survives restarts because it is in the database, not in memory.
- Protects: creating a second job for the same action. Same key and same body returns the first job (`200`). Same key and a different body is refused (`422`).
- The filter is stored as typed columns, not JSON, so "same body" is a comparison of real values: `"1000"` equals `"1000.00"`, and a time in `+05:30` equals the same instant in `Z`. No hash, no text normalisation to get wrong.
- Second guard, for a client that makes a new key per retry: a partial unique index allows only one active (`created` or `in_progress`) job per workspace, target and filter. It uses `NULLS NOT DISTINCT`, because filter fields that are not used are NULL, and a normal unique index treats two NULLs as different. A duplicate gets the running job back (`200`).
- Concurrent duplicates: `INSERT … ON CONFLICT DO NOTHING`, with no conflict target, covers both unique rules and lets exactly one insert win.
- Where a retry can still slip through: a client that retries with a new key after the first job has finished creates a second job. Most deals are then already in the target and are not selected. But a deal that a person moved out of the filter's stage during the first job can still match a filter without a stage field, and the second job would move it. Two different filters that overlap are also two jobs; that is intended.

## 3. Concurrency on a single opportunity

- Manual move: `SELECT … FOR NO KEY UPDATE` on the deal, then update and write history, in one transaction. Two manual moves at once run one after the other; the last one wins and both are in history.
- Why `FOR NO KEY UPDATE` and not `FOR UPDATE`: it is the lock PostgreSQL itself uses for an `UPDATE` that does not change a key, and `stage_id` is not a key. The selection's insert into `job_items` takes a key-share lock on every selected deal through the foreign key. `FOR UPDATE` conflicts with that lock, so a manual move would wait until the whole selection commits. `FOR NO KEY UPDATE` does not conflict with it, and still blocks other moves of the same deal. The batch uses the same lock.
- Job vs manual move: the job moves a deal only if its stage still equals `from_stage_id`. The batch locks its deals in id order, so the two never interleave on one row.

| Manual move happens | Result |
|---|---|
| Before selection | The selection sees the new stage |
| During selection | Not blocked; the selection only holds key-share locks. If it commits first, the job sees the deal in its old stage and the batch later reports `stage_changed` |
| After selection, before its batch | Item `skipped`, remark `stage_changed`; the person's stage stays. A person's choice is not an error, so it is not counted as a failure |
| During its batch | Waits a few milliseconds for the row lock, then applies; the person's choice is final |
| After its batch | A normal move |

The latest human action always wins. Known gap: a deal moved A → B → A by hand passes the check and is moved.

## 4. Snapshot or live set

We use a snapshot: the deal ids saved at selection time. Deals created after the job was submitted are excluded. Deals that leave the filter afterwards are re-checked by stage at move time.

The snapshot is taken when a worker starts the job, not at submit. A job that waits behind another job of its workspace selects later, so it sees the deals as they are then, minus deals created after submit.

Why: the total stays fixed, so progress is honest and "done" is provable. With a live set, the total changes while the job runs and resume has no fixed end.

Consequence: a deal that starts matching the filter after selection is not moved. A deal whose owner, value or status changes after selection, but not its stage, is still moved.

## 5. Isolation

| Mechanism | Protects |
|---|---|
| One `in_progress` job per workspace (unique rule) | The same workspace from parallel bulk load |
| Claim query leaves out waiting jobs that cannot start | Other workspaces from a pile of queued jobs in one workspace |
| Fixed worker slots; a job gives its slot away every 20 batches | Other workspaces from one large job |
| Token bucket per job (`BULK_ROWS_PER_SEC`). Only one job runs per workspace, so it is in effect a per-workspace limit | Database load and interactive latency |
| Separate connection pools for API and worker | API connections are never used by bulk work |
| Short batches and `lock_timeout` | A manual move waits at most one batch for a row |

The holes:

- All workspaces share one database server's CPU, memory and disk. A heavy job in workspace A still makes workspace B a little slower. We measure this ("p95/p99 in a different workspace" in `BENCHMARKS.md`). Separate databases per large tenant would remove it.
- The token bucket lives in worker memory. A restart, or a turn taken by another worker process, starts with a full bucket, so the job can run one burst above the rate. With `WORKER_SLOTS` jobs of different workspaces running at once, the total load is up to `WORKER_SLOTS × BULK_ROWS_PER_SEC`; there is no global cap.

## 6. What breaks at 10× (500,000-deal move, 20M deals in the workspace)

Today a 500,000-deal move is refused with `too_many_matches` (cap: 50,000). Raising `MAX_JOB_ITEMS` to allow it shows what fails.

First to fail: the selection statement. It reads the whole workspace and inserts 500,000 rows in one transaction. That is a long transaction, a burst of disk writes, and a slow start for the job.

Fix: run the selection in pages of 5,000 deals by id (resume from the largest selected `opportunity_id`), and add `opportunities (workspace_id, stage_id, id)` so filters with a stage do not scan the workspace.

Next to fail:

- `job_items` and the history tables grow by about a million rows per large job. Add retention or partition by month.
- One `in_progress` job per workspace means a 500,000-deal job blocks every other bulk job in that workspace for a long time.

## 7. Another week, ranked

1. Paged selection (section 6), so large jobs start fast and the 50,000 cap can be raised.
2. Cancel endpoint.
3. Token bucket state in the database, plus one global cap across workspaces, so a restart cannot burst and total bulk load is bounded.
4. Adaptive pacing: slow the token bucket when API p95 rises.
5. Retention for `job_items` and history.
6. Real auth for `X-User-Id`.
7. Metrics (rate, queue length, lock waits) exported for monitoring.

## 8. Choices not made

- No Redis or Kafka queue. The job state must live in PostgreSQL anyway. A queue would add a second write that can disagree with the database. Any queue also needs a timer for dead workers.
- No Redis cache. The workspace lookup is cached in memory per API process; the mapping never changes. Redis is the next step only when many API servers need one shared cache.
- No keyset paging. Lists use `page_no` and `limit` with `OFFSET`, because the brief asks only for simple pagination. The known cost: while a job moves deals, pages of a stage can skip or repeat a deal, and a very large `page_no` is a slow scan. Keyset paging (`id > last_id`) fixes both and is the next step if lists matter.
