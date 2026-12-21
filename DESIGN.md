# Bulk Stage Move — Design

The job: move every deal that matches a filter (stage, owner, status, value range, date range) to one target stage, in the background, safely. Tables and endpoints are in `LLD.md`; measured numbers are in `BENCHMARKS.md`.

## 1. How the job is chunked and how it survives a restart

The job runs in two steps.

1. Selection. The first statement marks the job `in_progress`; if another job of the workspace is running, the database refuses it in about 1 ms, before any deal is read. Then one `INSERT … SELECT` copies every matching deal into `job_items` with the deal's stage at that moment (`from_stage_id`), and sets `total_items`, in the same transaction. Over 50,000 matches, it rolls back and the job fails with `too_many_matches`; nothing is moved. All or nothing, so no resume logic. The cost: a crash during the selection loses all of it, and each claim counts as an attempt. Six crashes in a row during the selection (about 0.8 s each time) fail the job with `attempts_exceeded` and nothing moved; the independent evaluation reproduced this. It takes only key-share locks on deals (through the `job_items` foreign key). 763 ms for about 46,000 deals.
2. Batches. Each batch is one transaction: take and lock the next 500 `pending` items in `opportunity_id` order, lock those deals in the same order, move the ones still in `from_stage_id`, write history, mark the items (only while not yet final), add the counts PostgreSQL returns to the job counters, commit. Unpaced, a batch takes 15–18 ms.

There is no cursor column. The cursor is `job_items.status = 'pending'`, committed in the same transaction as the moves. A worker killed at 30,000 of 50,000 loses at most the open batch, which rolls back completely. The next worker continues with the first `pending` item.

"Correct" after a resume means:

- every item has a final status;
- every moved deal has exactly one history row for this job (enforced by a unique index);
- `total_items_completed + total_items_skipped = total_items`;
- no deal outside the job changed.

Measured with SIGKILL at about 61 % and the worker down 5 s: the job completed 14.48 s after the kill, and all of these held in 3 of 3 runs (`BENCHMARKS.md`, "Kill and resume").

There is no item-level `failed`: an error rolls back the whole batch and the job retries it.

Half done, the user sees `in_progress`, the committed counters, and `health = waiting_for_worker` until a worker takes it back; `GET /jobs/{id}/items?status=pending` lists exactly the deals not yet handled. A failed job keeps its done work, the rest stays `pending`, and `remark` says why; resubmitting with a new key does not select deals already in the target.

`health` tells the states apart, first match wins: `done`, `failed`, `queued`, `waiting_for_worker` (no worker holds the lock), `stuck` (lock held, no committed progress for 60 s, read from `job_history`, so claims and lock-wait give-aways do not reset it), `slow` (lock held, recent rate below 200 items/s), `progressing`. The rate is measured from the first batch commit (not the selection), over the last 30 s once the job is older, so a job that stops moving does not keep showing `progressing`. It is not judged in the first 10 s: before that rule a healthy new job showed `slow` for its first seconds.

**The index that makes chunking cheap** is `job_items_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending'` (migration 002). It has the same key and order as the "next 500 pending" query, and it holds only unfinished items, so the read costs the same at the first item and the last: 0.17 ms at 0 % and 1.9 ms at 90 % progress, against 8.6 ms at 90 % without it. The order is `opportunity_id`, not item id, so items are taken in the same order as the batch locks their deals (by deal id). An index on `(job_id, id)`, the shape first planned here, would not serve this `ORDER BY`; the planner ignored it.

Worker ownership is a PostgreSQL advisory lock on the job id, held by the worker's connection. A crash releases it at once (QA saw `waiting_for_worker` 0.04 s after the kill). A frozen worker keeps it until the slot connection's 60 s idle timeouts.

The lock is not the only guard. The batch locks its `job_items` rows, updates them only while not final, and counts only the rows PostgreSQL says it changed, so two workers on one job still move each deal once (tested). The unique index on `opportunity_history (job_id, opportunity_id)` is the backstop. A connection that had any error is destroyed, never pooled.

`jobs.attempts` counts claims in a row with no committed progress: a claim raises it; a committed selection or batch, or a clean turn end, resets it. Above 5, the job fails with `attempts_exceeded`. Resetting on every commit matters: when it reset only at a clean turn end, QA saw a job 21,000 of 41,845 done fail after 5 crashes. Now crashes never fail a job that makes progress, and a poison batch still fails after 5 claims (16.6–17.5 s in QA).

Stale statistics were a trap: after any earlier job, the planner walked every pending item on each batch's item update; on a new database it scanned the table. The update is now written so it cannot use the partial index, with seq scans off for that one statement: 2.30–2.36 ms per 500 items with any statistics. Off for the whole batch made the deal update slower (a cached foreign-key plan).

Database restarts: every connection has an error listener, so a dropped connection fails the query in flight instead of crashing the process; the next claim continues the job, and `LISTEN` reconnects with backoff. Compose also restarts `api` and `worker`. QA restarted the database mid-job: no process restarted, and the job completed with every invariant intact.

## 2. Idempotency

- Key: a UUID the client creates once per user action and sends in `Idempotency-Key`. It resends the same key on every retry.
- Stored: `jobs.idempotency_key` (`uuid`), unique per workspace, in PostgreSQL. It survives restarts because it is in the database, not in memory.
- Protects: a second job for the same action. Same key and body → the first job (`200`); same key, different body → `422`.
- The filter is stored as typed columns, not JSON, so "same body" compares real values: `"1000"` equals `"1000.00"`, and a time in `+05:30` equals the same instant in `Z`. No hash, no text normalisation to get wrong.
- Second guard, for a client that makes a new key per retry: a partial unique index allows only one active (`created` or `in_progress`) job per workspace, target and filter. It uses `NULLS NOT DISTINCT`, because unused filter fields are NULL, and a normal unique index treats two NULLs as different. A duplicate gets the running job back (`200`).
- Concurrent duplicates: `INSERT … ON CONFLICT DO NOTHING` (no conflict target) covers both unique rules; exactly one insert wins. 20 parallel requests gave one `202`, 19 `200`, one job.
- Where a retry can still slip through: a client that retries with a new key after the first job has finished creates a second job. Most deals are then already in the target and are not selected. But a deal that a person moved out of the filter's stage during the first job can still match a filter without a stage field, and the second job would move it. Two different filters that overlap are also two jobs; that is intended.
- The same gap with one key: a request with key K2 that is answered with an active job J1 (same filter, other key) does not store K2. If J1 completes and the client retries K2, the retry creates a new job J2, and K2 with a different body then gets `202`, not `422`. Closing it needs K2 stored against J1, which is a data-model change.

## 3. Concurrency on a single opportunity

- Manual move: `SELECT … FOR NO KEY UPDATE` on the deal, then update and write history, in one transaction. Two manual moves at once run one after the other; the last one wins and both are in history.
- Why `FOR NO KEY UPDATE` and not `FOR UPDATE`: it is the lock PostgreSQL itself takes for an `UPDATE` that does not change a key. The selection's insert into `job_items` takes a key-share lock on every selected deal through the foreign key. `FOR UPDATE` conflicts with that lock, so a manual move would wait for the whole selection (shown: 3 s lock timeout with `FOR UPDATE`, 0.6 ms with `FOR NO KEY UPDATE`). The batch uses the same lock.
- Job vs manual move: the job moves a deal only if its stage still equals `from_stage_id`, checked under the same row lock.

| Manual move happens | Result |
|---|---|
| Before selection | The selection sees the new stage |
| During selection | Not blocked. If the selection commits first, the batch later reports `stage_changed` |
| After selection, before its batch | Item `skipped`, remark `stage_changed`; the person's stage stays. Not counted as a failure |
| During its batch | Waits for the row lock (one batch, 15–18 ms unpaced), then applies; the person's choice is final |
| After its batch | A normal move |

The latest human action always wins. Under load the worst manual move during a paced job was 27.2 ms. Known gap: a deal moved A → B → A by hand passes the check and is moved.

## 4. Snapshot or live set

We use a snapshot: the deal ids saved at selection time, which is when a worker starts the job, not at submit. Deals created after submit are excluded. Deals that leave the filter afterwards are re-checked by stage at move time.

Why: the total stays fixed, so progress is honest and "done" is provable. With a live set, the total changes while the job runs and resume has no fixed end.

Consequence: a deal that starts matching the filter after selection is not moved. A deal whose owner, value or status changes after selection, but not its stage, is still moved.

## 5. Isolation

| Mechanism | Protects |
|---|---|
| One `in_progress` job per workspace (unique index) | The same workspace from parallel bulk load |
| Claim query leaves out waiting jobs that cannot start | Other workspaces from a pile of queued jobs in one workspace |
| Fixed worker slots; a job gives its slot away every 20 batches | Other workspaces from one large job |
| Token bucket per job (`BULK_ROWS_PER_SEC`, 2,000). One running job per workspace makes it a per-workspace limit | Database load and interactive latency |
| Separate connection pools for API and worker | API connections are never used by bulk work |
| Short batches and `lock_timeout` | A manual move waits at most one batch for a row |
| Indexes that scope every interactive query to its workspace | A small workspace does not pay for a large one. Before `(workspace_id, stage_id, id)`, a small workspace's list scanned all 537,500 deals |

Measured at a fixed 736 + 350 req/s during a paced job: p95 / p99 3.2 / 5.6 ms in the same workspace and 3.0 / 5.3 ms in another, against 3.2 / 6.5 and 3.0 / 6.4 ms with no job. No measurable effect in either.

The holes:

- One shared API process: about 106 % of one core at about 3,900 req/s. A noisy tenant's requests slow every tenant (the bulk job cannot; it runs in the worker).
- Filters without a stage (owner, status, value or date only) have no index. The selection reads the whole shared `opportunities` table, every workspace included. On 537,500 deals the independent evaluation measured 959 ms for an owner-only filter and 1,216 ms for a 19-day date range, against 763 ms for the 46,000-deal stage filter.
- One shared database server. With pacing off, a job adds about +1 ms p95 for about 3 s in both workspaces.
- The token bucket lives in worker memory and starts full after a restart (4 batches in 55 ms). There is no global cap: total bulk load is up to `WORKER_SLOTS × BULK_ROWS_PER_SEC` per worker process.

## 6. What breaks at 10× (500,000-deal move, 20M deals in the workspace)

Today a 500,000-deal move is refused (cap: 50,000). Raising `MAX_JOB_ITEMS`, the first to fail is the selection: one transaction that inserts every item. Of its 763 ms for 46,000 deals, about 590–620 ms is two foreign-key checks per inserted row; the read itself is 14–18 ms. At 500,000 that is about 8–9 s in one transaction (extrapolated, not measured), with a burst of disk writes and a slow start.

Fix: page the selection by deal id (5,000 at a time, resume from the largest selected `opportunity_id`), and check the job's own foreign key once instead of per row. For filters without a stage, the selection's read fails first: it scans the whole shared table, so at 20M deals it takes many seconds inside one transaction and loads every workspace. Fix: indexes on `(workspace_id, created_by)` and `(workspace_id, created_at)`, or require a stage. A stage filter's read is already indexed by `(workspace_id, stage_id, id)`.

Measured to hold: the batch's cost does not grow with job size. On a 465,330-item job with stale statistics, the item update's scan takes 0.28 ms on the first batch, where the earlier statement took 76 ms.

Next to fail:

- Duration. At 2,000 rows/s, 500,000 deals take 250 s, and one running job per workspace blocks every other bulk job there for that long.
- `job_items` and the history tables grow by about a million rows per large job, never trimmed. Add retention or partition by month.
- At 20M deals, `OFFSET` paging on a big stage costs more per page; keyset paging fixes it.

## 7. Another week, ranked

1. Paged selection without per-row FK checks (section 6), so large jobs start fast, a crash during selection resumes instead of using up attempts, and the cap can be raised. Plus a test that kills the worker during selection.
2. Indexes for filters without a stage (section 6), so they stop scanning every workspace.
3. Cancel endpoint.
4. Several API processes and a per-workspace request limit: the API process is the measured ceiling and the isolation hole above the database.
5. Token bucket state in the database, plus one global cap across workspaces.
6. API connect and statement timeouts, and `503` for "database unavailable": today a paused database makes calls wait (10.17 s in a 10 s pause), and a stopped one returns `500`.
7. Adaptive pacing: slow the token bucket when API p95 rises.
8. Retention for `job_items` and history.
9. Real auth for `X-User-Id`, and metrics (rate, queue length, lock waits).

## 8. Choices not made

- No Redis or Kafka. Job state must live in PostgreSQL anyway; a queue adds a second write that can disagree with it. The workspace lookup is cached in memory per API process.
- No `ANALYZE` after the selection for stale statistics: its lock serialises selections across workspaces, and it still depends on a sample.
- No keyset paging. `OFFSET` paging, because the brief asks for simple pagination. The cost: while a job runs, a stage's pages can skip or repeat a deal, and deep pages are slower.
