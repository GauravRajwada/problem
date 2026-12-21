# Bulk Stage Move — Design

The job moves every deal that matches a filter (stage, owner, status, value range, date range) to one target stage, in the background. Tables are in `migrations/001_init.sql`, endpoints in `README.md`, numbers in `BENCHMARKS.md`. PostgreSQL is the only store and also the queue.

## 1. Chunking, and how the cursor survives a restart

The job runs in two steps.

1. Selection. One transaction marks the job `in_progress` and copies every matching deal into `job_items` with its current stage (`from_stage_id`) and the total. Over 50,000 matches it rolls back and the job fails with `too_many_matches`. It is all or nothing: 763 ms for about 46,000 deals.
2. Batches. Each batch is one transaction. It takes and locks the next 500 `pending` items in deal-id order, locks those deals in the same order, moves the ones still in `from_stage_id`, writes history, marks the items, adds the changed-row counts to the job counters, and commits. Unpaced, a batch takes 15–18 ms.

There is no cursor column. The cursor is `job_items.status = 'pending'`, committed in the same transaction as the moves. A worker killed at 30,000 of 50,000 loses only the open batch, which rolls back. The next worker continues from the first `pending` item.

"Correct" after a resume means: every item is final; every moved deal has exactly one history row for the job (a unique index enforces it); `completed + skipped = total`; no deal outside the job changed. With a SIGKILL at about 61 % and the worker down 5 s, the job completed 14.48 s after the kill and all four held in 3 of 3 runs.

Half done, the user sees `in_progress`, the committed counters, and `health = waiting_for_worker`. `GET /jobs/{id}/items?status=pending` lists the deals not yet handled. `health` separates `slow` (rate under 200 items/s), `stuck` (no committed progress for 60 s, read from `job_history`) and `failed` (`remark` says why). It is computed on each read from committed rows, not from memory.

**The index that makes chunking cheap** is `job_items_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending'`. It has the same key and order as the "next 500" read and holds only unfinished items, so the read costs the same at the start and the end: 0.17 ms at 0 % and 1.9 ms at 90 %, against 8.6 ms at 90 % without it.

Ownership is a PostgreSQL advisory lock per job on the worker's connection. A crash releases it at once. It is not the only guard: the batch updates items only while not final and counts only the rows PostgreSQL changed, so two workers on one job still move each deal once (tested).

`jobs.attempts` counts claims in a row with no committed progress. Every committed selection or batch resets it, so crashes never fail a job that is making progress; a batch that always fails stops after 5 claims.

The gap: the selection cannot resume. A crash during it loses all of it, and six crashes in a row during the selection fail the job with `attempts_exceeded` and nothing moved. The independent evaluation reproduced this.

## 2. Idempotency

- Key: a UUID the client creates once per user action and sends in `Idempotency-Key` on every retry.
- Stored: `jobs.idempotency_key`, unique per workspace, in PostgreSQL. It survives a restart because it is in the database.
- Protects: a second job for one action. Same key and body returns the first job (`200`); same key with another body returns `422`. The filter is stored as typed columns, so `"1000"` equals `"1000.00"` and `+05:30` equals the same instant in `Z`.
- Second guard, for a client that makes a new key per retry: a partial unique index allows one active job per workspace, target and filter (`NULLS NOT DISTINCT`, because unused filter fields are NULL). A duplicate gets the running job back.
- Races: `INSERT … ON CONFLICT DO NOTHING` covers both rules. 20 parallel requests gave one `202`, 19 `200` and one job.
- Where a retry still slips through: a new key after the first job has finished creates a second job. Most deals are already in the target and are not selected, but a deal a person moved out of the filter's stage can still match a filter without a stage, and is moved again.
- Also: a request answered with another key's active job does not store its own key. After that job completes, a retry with that key creates a new job. Closing it needs a change to the data model.

## 3. Concurrency on one opportunity

A manual move takes `SELECT … FOR NO KEY UPDATE` on the deal, then updates and writes history in one transaction. The batch takes the same lock. `FOR UPDATE` would conflict with the key-share lock the selection takes through the `job_items` foreign key, so a manual move would wait for the whole selection (3 s lock timeout, against 0.6 ms now).

The job moves a deal only if its stage still equals `from_stage_id`, checked under the row lock.

| Manual move happens | Result |
|---|---|
| Before selection | The selection sees the new stage |
| After selection, before its batch | Item `skipped`, remark `stage_changed`; the person's stage stays |
| During its batch | Waits for the row lock (one batch, 15–18 ms unpaced), then applies |
| After its batch | A normal move |

The latest human action wins. Under load the worst manual move during a paced job took 27.2 ms. Gap: a deal moved A → B → A by hand passes the check and is moved.

## 4. Snapshot or live set

A snapshot: the deal ids saved when a worker starts the job. Deals created after submit are excluded.

Why: the total stays fixed, so progress is honest and "done" is provable. With a live set the total moves and resume has no fixed end.

Consequence: a deal that starts to match after selection is not moved. A deal whose owner, value or status changes after selection, but not its stage, is still moved.

## 5. Isolation

| Mechanism | Protects |
|---|---|
| One running job per workspace (unique index) | The workspace from parallel bulk load |
| Fixed worker slots; a job gives its slot away every 20 batches | Other workspaces from one large job |
| Token bucket per job, 2,000 rows/s | Database load and interactive latency |
| Separate connection pools for API and worker | API connections from bulk work |
| Short batches and `lock_timeout` | A manual move waits at most one batch |
| Indexes that start with `workspace_id` | A small workspace from a large one's size |

At a fixed 736 + 350 requests/s during a paced job, p95 / p99 was 3.2 / 5.6 ms in the same workspace and 3.0 / 5.3 ms in another, against 3.2 / 6.5 and 3.0 / 6.4 ms with no job.

The holes:

- Filters without a stage (owner, status, value or date only) have no index. The selection scans the whole shared `opportunities` table, every workspace included. On 537,500 deals the independent evaluation measured 959 ms for an owner-only filter and 1,216 ms for a 19-day date range, against 763 ms for the 46,000-deal stage filter.
- One shared API process (about 3,900 requests/s at 106 % of one core). A noisy tenant slows every tenant.
- The token bucket lives in worker memory and starts full after a restart. There is no global cap: total bulk load is up to `WORKER_SLOTS × BULK_ROWS_PER_SEC`.

## 6. What breaks at 10×

Today a 500,000-deal move is refused (cap 50,000). If the cap is raised, the selection fails first.

- Filters without a stage scan the whole shared table inside the selection. At 20M deals that is many seconds in one transaction, loading every workspace. Fix: indexes on `(workspace_id, created_by)` and `(workspace_id, created_at)`, or require a stage.
- Stage filters are indexed by `(workspace_id, stage_id, id)`, but the insert checks two foreign keys per row: about 600 of the 763 ms today. At 500,000 that is about 8–9 s in one transaction (extrapolated, not measured), and a crash wastes all of it. Fix: page the selection by deal id in committed chunks of 5,000, and check the job's own key once.

The batch does not slow down with size: on a 465,330-item job the item update's scan took 0.28 ms.

Next to fail: at 2,000 rows/s a 500,000-deal job runs about 250 s and blocks other bulk jobs in its workspace; `job_items` and history grow about a million rows per large job, never trimmed; `OFFSET` paging slows on deep pages.

## 7. Another week, ranked

1. Paged, resumable selection without per-row foreign-key checks, with a test that kills the worker during selection.
2. Indexes for filters without a stage.
3. Cancel endpoint.
4. Several API processes and a per-workspace request limit.
5. Token bucket state in the database and one global cap.
6. API timeouts, and `503` when the database is down (today `500`).
7. Retention for `job_items` and history.

No Redis or Kafka: job state must live in PostgreSQL anyway, and a second queue adds a write that can disagree with it.
