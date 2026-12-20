# 03 — Fixes, phase 3

Fixes for the two code failures in `reports/01-functional-test.md` (C13 and L1y). The two documentation failures (X01 README, X02 BENCHMARKS.md) are out of scope here.

| QA ID | Commit | Files |
|---|---|---|
| C13 | `0957ea4 fix(api): return 404 for another workspace's stage in deal list` | `src/opportunities/opportunities.service.ts`, `test/isolation.test.ts` |
| L1y | `d8ea092 fix(jobs): stop reporting slow for a newly started job` | `src/jobs/job-health.ts`, `test/health.test.ts` (new) |

No domain model, path, response shape or error code changed. No test was removed or weakened.

## C13: `GET /opportunities?stage_id=<another workspace's stage>` returned 200

**Root cause.** `OpportunitiesService.list` ran only `... WHERE o.workspace_id = $1 AND o.stage_id = $2`. A stage of another workspace (or no stage at all) matches no deal, so it returned `200` with an empty page. Nothing checked that the stage belongs to the workspace. LLD 4.1: "Other workspace's data: Always 404".

**Fix.** Still one query. It reads the stage with `WHERE s.id = $2 AND s.workspace_id = $1`, then `LEFT JOIN LATERAL` the deal page (same `WHERE`, `ORDER BY o.id`, `LIMIT limit+1 OFFSET`). No row means the stage is not in this workspace, so the API returns `404 NOT_FOUND`. One row with null deal columns means the stage exists and the page is empty, so the API returns `200` with `items: []`. The stage name comes from the stage row, so the per-row join to `stages` is gone.

**Measurement.** `EXPLAIN ANALYZE` on database `bulk_db`, workspace 7, stage 73 with 110,420 deals. Each query ran 5 to 7 times, warm cache.

| Page | Old query | New query |
|---|---|---|
| 1 (offset 0) | 2.37–2.54 ms | 2.33–2.51 ms |
| 2 (offset 50) | 2.35–3.31 ms | 2.39–2.55 ms |
| 500 (offset 24,950) | 13.9–19.1 ms | 10.8–10.9 ms |

Both plans scan `opportunities_pkey` the same way, with 700 shared buffers on page 2. The new plan reads the stage once (1 buffer) instead of materialising it per row. An unknown stage stops after the stage lookup.

**Verification.**

```
$ node --test --test-name-pattern="stage_id is 404" dist/test/isolation.test.js   # with fix
✔ GET /opportunities with another workspace's stage_id is 404; own empty stage is 200 (427.793667ms)
ℹ pass 1
ℹ fail 0

# same test, src/opportunities/opportunities.service.ts restored from HEAD~ (fix removed), rebuilt
✖ GET /opportunities with another workspace's stage_id is 404; own empty stage is 200 (317.176ms)
ℹ pass 0
ℹ fail 1
  200 !== 404
```

The test checks 5 cases: another workspace's stage gives 404 `NOT_FOUND`, a stage id that does not exist gives 404, the workspace's own empty stage gives 200 `[]`, `limit=2` over 3 deals gives `has_next: true` and the stage name, and a page past the end gives 200 `[]`.

## L1y: a healthy, newly started job shows `slow`

**Root cause.** In `src/jobs/job-health.ts`, the recent rate used the oldest `in_progress` `job_history` row as its base when no row was `RATE_WINDOW_SEC` old. That base is the selection row. The worker writes both selection rows in one transaction, and `now()` is the time the transaction started, so the base time is the start of selection. The rate therefore counted the selection time and the wait for the first batch as zero progress. A just-selected job was `0 / secs = 0` rows/s, so it showed `slow`. Any `secs > 0` was judged, even 0.1 s.

**Fix.** Only the rate rule inside `slow` changed. The health values and their order are unchanged. See "Deviations".

**Verification.** `test/health.test.ts` is new and deterministic. It inserts an `in_progress` job and its `job_history` rows with chosen `created_at` values. It holds `pg_advisory_lock(job_id)` from a test connection, so no worker is involved, then reads `GET /jobs/{id}`.

| Case (history rows: seconds ago → processed) | Expected | Old code |
|---|---|---|
| selected 3 s ago, no batch | `progressing` | `slow` |
| selection took 7 s, first batch (500) 1 s ago | `progressing` | `slow` |
| about 2,000 rows/s for 19 s | `progressing` | `progressing` |
| selected 15 s ago, no batch | `slow` | `slow` |
| one batch 12 s ago, then idle | `slow` | `slow` |
| moved 8,000, last commit 35 s ago | `slow` | `slow` |
| last commit 61 s ago | `stuck` | `stuck` |
| lock not held | `waiting_for_worker` | `waiting_for_worker` |

```
$ node --test dist/test/health.test.js   # with fix
✔ health: a newly started job is not slow; a job that stops moving is slow, then stuck (542.294917ms)
ℹ pass 1
ℹ fail 0

# same test, src/jobs/job-health.ts restored from HEAD~ (fix removed), rebuilt
✖ health: a newly started job is not slow; a job that stops moving is slow, then stuck (332.163333ms)
  AssertionError [ERR_ASSERTION]: selected 3 s ago, no batch yet
  + 'slow'
  - 'progressing'
```

## Full suite

```
$ npx tsc --noEmit -p . && echo TSC_OK
TSC_OK
$ npm run build && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test npm test
ℹ tests 18
ℹ pass 18
ℹ fail 0
ℹ duration_ms 18102.267792
```

Before this phase there were 16 tests. The 2 new ones are the C13 and L1y tests above.

## Deviations

### LLD 6, rule 6 (`slow`): how the recent rate is measured

The LLD says: "Recent rate = processed now minus processed in the newest `job_history` row that is at least `RATE_WINDOW_SEC` old, divided by the seconds between the two. If no row is that old yet, the `in_progress` row is used."

The rule now implemented:

1. **Base row.** Take the first match:
   1. the newest `in_progress` row with processed > 0 that is at least `RATE_WINDOW_SEC` old;
   2. else the first `in_progress` row with processed > 0, which is the first batch commit;
   3. else the oldest `in_progress` row, which is the selection, while no batch has committed yet.
2. **Rate** = (processed now − processed at the base row) / seconds since the base row. This part is unchanged.
3. **Minimum span.** If the base row is less than `min(10 s, RATE_WINDOW_SEC)` old, the rate is not judged, and the job is `progressing`. If it is judged and is below `SLOW_BELOW_ROWS_PER_SEC`, the job is `slow`.

`done`, `failed`, `queued`, `waiting_for_worker` and `stuck` are unchanged, and so is the order of the 7 rules.

**Why.**

- Rows with processed = 0 are the selection rows. Their time is the start of the selection transaction, so a base on them counts selection time as zero progress. Once a batch has committed, the first batch row is the real start of movement and is the better base. Step 1.1 has the same restriction so that, at the 30 s mark, the base does not jump back to the selection row.
- A rate over a very short span is noise. Right after the first commit, the base and "now" are the same row, so the rate is 0. Under the defaults (batch 500, threshold 200 rows/s), a job must commit at least every 2.5 s not to be slow. A 10 s span covers at least 4 batches at the threshold, so one late batch does not flip the value. 10 s is also below the 30 s window, so mid-run behaviour is unchanged. It is a constant, not a new setting, because the LLD settings table is not changed in this phase.

**What a job shows when it stops moving (default settings).**

| Situation | Health |
|---|---|
| Selection committed, no batch yet, under 10 s | `progressing` (not judged yet) |
| Selection committed, no batch for 10–60 s | `slow` |
| First batch committed under 10 s ago, nothing since | `progressing` (not judged yet) |
| No commit for 10–60 s after the first batch | `slow` (rate 0 over at least 10 s) |
| Mid-run, then commits stop | `progressing` until the 30 s window rate falls below 200/s, then `slow` (same as the LLD) |
| No commit for more than `STUCK_AFTER_SEC` (60 s) | `stuck` |

**Decision on `slow` before `stuck`.** Kept on purpose. A job with no commit for 10–59 s has a measured rate of 0, below the threshold, so it is slow. That is the honest answer. `stuck` is the stronger signal that comes later, at 60 s with no commit. Showing `progressing` for those 60 s would break the LLD's stated intent: "a job that stops moving does not keep showing progressing". The QA finding K04 (`slow` for 0–58 s, then `stuck`) is therefore expected behaviour. The only change for a blocked job is that its first 10 s now show `progressing` instead of `slow`.

**Trade-off accepted.** A job that is blocked from its very first batch shows `progressing` for up to 10 s. That is a shorter optimistic gap than the window the LLD already accepts mid-run: a job that stops after running fast keeps `progressing` for up to about 30 s.

**Known and unchanged.** A job resumed after a long pause (for example a crashed worker) can use a pre-pause row as its base under step 1.1, because that row is at least the window old. The seconds since that row then include the pause, so the job can show `slow` for up to about `RATE_WINDOW_SEC` after it resumes. During the pause itself it correctly shows `waiting_for_worker`. This was not reported by QA and is not changed here.
