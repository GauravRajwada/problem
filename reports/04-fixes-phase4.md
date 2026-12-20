# 04 — Fixes, phase 4 (from `reports/02-accuracy.md`)

Branch `feat/bulk-stage-move-impl`. Commits (one per defect):

| Commit | Defect |
|---|---|
| `30b432b` fix(db): survive a dropped connection instead of crashing | 1 HIGH (F-06a/b) |
| `a26aec0` fix(worker): reset attempts when a batch or selection commits | 2 MEDIUM (F-02c) |
| `7afef48` fix(worker): make created_to cover its whole millisecond | 3 LOW (G2-07) |
| `d740e82` fix(api): reject a nul byte in an opportunity name with 400 | 4 LOW (G3-53) |

Whole suite at `d740e82`:

```
$ npx tsc --noEmit -p .            # no output, exit 0
$ npm run build && TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test npm test
ℹ tests 21
ℹ pass 21
ℹ fail 0
```

(18 existing + 3 new. No existing test was changed.)

---

## 1. HIGH — `docker compose restart db` crashes api and worker

**Root cause.** pg emits `'error'` when the server drops a connection (`57P01`):
on the **pool** for an idle client, and on the **client itself** while it is checked out
(`pg/lib/client.js` `_handleErrorEvent` → `this.emit('error')`; pg-pool removes its idle
listener on checkout). The API pool had no pool listener. The worker had a pool listener,
but a slot holds its client across batches and token-bucket waits, and that client had no
listener. Node throws an unhandled `'error'` event and exits. Compose had no restart policy.

**Fix.**
- `src/database/db.ts` — `createPool` (used by both the API pool and the worker pool) logs
  `'error'` on the pool and, via `pool.on('connect')`, on every client it creates. The query
  in flight still rejects, so the slot's turn fails, `runTurn` releases the client with the
  error (destroyed), and the next claim picks the job up again.
- `src/worker/scheduler.ts` — removed the worker-only pool listener (now in `createPool`).
- `docker-compose.yml` — `restart: unless-stopped` on `api` and `worker` (second line).
- Not changed: the LISTEN client (`src/worker/listener.ts`) already handled `'error'`/`'end'`
  and reconnects with backoff 1 s → 30 s; the run below shows it (`listener_error` →
  `listener_ready`). `GET /health` already returns 503 when `SELECT 1` fails; it now stays
  reachable to say so. `scripts/migrate.ts` / `seed.ts` clients are short-lived one-shot
  scripts, not long-lived.

**Verification** (compose stack, `BULK_ROWS_PER_SEC=500` so the job runs ~40 s; script
`/tmp/bsmfix/dbrestart.sh`, not in repo).

```
docker compose -p bsmfix up -d --build
BULK_ROWS_PER_SEC=500 docker compose -p bsmfix up -d api worker   # at final commit d740e82
# POST /jobs {"filter":{"created_to":"<now>"},"target_stage_id":12}  -> 20,000 items
# at 5,000 done:
docker compose -p bsmfix restart db
```

Raw (final commit):

```
before restart: in_progress 20000 5000 0 progressing None
restart db at 13:18:21
13:18:22.279 health=200 job=[in_progress 20000 5000 0 waiting_for_worker None]
13:18:23.986 health=200 job=[in_progress 20000 5500 0 progressing None]
final: completed 20000 20000 0 done None at 13:18:53
bsmfix-api-1 running restarts=0 started=2026-12-20T13:18:06.035951221Z
bsmfix-worker-1 running restarts=0 started=2026-12-20T13:18:05.979000679Z
# id status attempts total completed skipped items pending hist dup_hist completed_not_in_target
job 3 completed 0 20000 20000 0 20000 0 20000 0 0
worker: {"event":"listener_error","error":"terminating connection due to administrator command","retry_in_ms":1000}
worker: {"event":"job_error","slot":1,"job_id":3,"error":"terminating connection due to administrator command","code":"57P01"}
worker: {"event":"connect_error","slot":1,"error":"the database system is shutting down"}
worker: {"event":"listener_ready"}
worker: {"event":"claim","slot":3,"job_id":3,"status":"in_progress","attempts":1}
worker: {"event":"job_completed","slot":3,"job_id":3,...}
```

`RestartCount` 0 on both containers: the code alone handled it, the restart policy never fired.
`docker compose restart db` is under 1 s here, so `/health` never caught it down. A longer
outage (same script with `stop db; sleep 10; start db`, fix-1 commit) shows the 503 window:

```
13:14:40.976 health=200 job=[in_progress 20000 5000 0 progressing None]
13:14:41.637 health=503 ...   (17 probes, all 503)
13:14:51.209 health=503
13:14:51.804 health=200 job=[in_progress 20000 5000 0 waiting_for_worker None]
final: completed 20000 20000 0 done None
bsmfix-api-1 running restarts=0 / bsmfix-worker-1 running restarts=0
job 2 completed 0 20000 20000 0 20000 0 20000 0 0
worker: {"event":"connect_error","slot":0,"error":"getaddrinfo ENOTFOUND db"}  (slots retry on each poll)
worker: {"event":"listener_error","error":"getaddrinfo ENOTFOUND db","retry_in_ms":8000} ... {"event":"listener_ready"}
```

Then `docker compose -p bsmfix down -v`. Pre-fix crash output is QA's F-06 (`exited exit=1 restarts=0`,
`Unhandled 'error' event … 57P01`); I did not rerun the pre-fix stack.

Observation, not fixed (out of scope): while the DB is down, other endpoints (e.g.
`GET /jobs/{ref}`) return 500 `INTERNAL_ERROR` (logged `getaddrinfo ENOTFOUND db`); they
recover by themselves when the DB is back.

## 2. MEDIUM — progressing job failed with `attempts_exceeded`

**Root cause.** `attempts` was reset only on a clean turn end (slice used up, SIGTERM,
completion). Crashes less than one slice apart added up even when every run committed batches.

**Fix.**
- `src/worker/batch.ts` — the batch's existing `updateJob` (counters) also sets
  `attempts = 0`; same statement, so its `job_history` row records it.
- `src/worker/selection.ts` — the committed selection (`total_items = …`) also sets
  `attempts = 0`. A selection that rolls back changes nothing.
- A job whose batch never commits still gets `attempts + 1` per claim and fails after
  `MAX_ATTEMPTS`; the existing `limits.test.ts` poison test passes unchanged.

**Test.** `test/resume.test.ts`, new test: `MAX_ATTEMPTS=2`, `SLICE_BATCHES=1000` (no clean
slice end can reset), 4 SIGKILLs, each after the committed count rose; then a worker finishes;
`assertJobConsistent` + every run claimed.

Without the fix (each new test was run before its fix was applied):
```
ℹ kill 1: committed 200 (was 0)
ℹ kill 2: committed 400 (was 200)
✖ SIGKILL more than MAX_ATTEMPTS times, each after a committed batch: the job still completes
  AssertionError [ERR_ASSERTION]: run 3: job must still be running, got failed attempts_exceeded: 2
```
With the fix:
```
✔ a job whose batch always errors fails with attempts_exceeded after MAX_ATTEMPTS
✔ SIGKILL more than MAX_ATTEMPTS times, each after a committed batch: the job still completes
ℹ kill 1: committed 200 (was 0) … ℹ kill 4: committed 800 (was 600)
ℹ tests 4  ℹ pass 4  ℹ fail 0      (resume + limits files)
```

## 3. LOW — `created_to` excludes sub-millisecond `created_at`

**Root cause.** `created_at` is stored with µs; the API shows and accepts ms. The selection
used `created_at <= $created_to`, so `X.123456 > X.123` was left out.

**Fix.** `src/worker/selection.ts` — `o.created_at < $to::timestamptz + interval '1 millisecond'`
(a plain range on the column, still sargable). `created_from` unchanged (`>=`). No other code
compares `created_to` (grep: only the selection).

**Test.** `test/filter-bounds.test.ts`: deals at `.122999`, `.123456`, `.124`; filter
`created_from = created_to = 2026-03-01T10:00:00.123Z` → only `.123456` selected.

Without the fix:
```
✖ created_to "X.123Z" selects a deal created at X.123456; X.124 and X.122999 stay out
  + actual - expected
  + []
  - [ 73038 ]
```
With the fix: `✔ … (486ms) ℹ pass 1 ℹ fail 0`.

## 4. LOW — NUL byte in `name` returns 500

**Root cause.** PostgreSQL `text` cannot hold `\u0000`; the INSERT failed with `22021` and
reached the exception filter as a 500. The name check only checked length.

**Fix.** `src/opportunities/opportunities.controller.ts` — a name containing `\u0000` is
400 `VALIDATION_FAILED` (same detail `{field: name, issue: invalid}`).

Other text inputs checked, none reaches the DB as free text: headers (`X-Workspace-Id`,
`Idempotency-Key` → UUID regex; `X-User-Id` → int regex), path params (`:id` int regex,
`:reference_id` `isUuid`), query (`stage_id`, `limit`, `page_no` int regex; items `status`
enum), job filter (ids, `status` enum, money regex, ISO regex), unknown JSON keys rejected.

**Test.** `test/opportunities.test.ts`: `{"name":"a\u0000b","value":"1"}` → 400
`VALIDATION_FAILED`, 0 rows in the workspace.

Without the fix:
```
✖ POST /opportunities with a NUL byte in name is 400 VALIDATION_FAILED and stores nothing
  AssertionError [ERR_ASSERTION]: {"error":{"code":"INTERNAL_ERROR","message":"internal error"}}
```
With the fix: `✔ … ℹ pass 1 ℹ fail 0`.

---

## Deviations from LLD

1. **LLD 5.1 step 6 (and 5.4 "Any other error")** — refined. `attempts` is also set to 0 by
   every committed batch (in the batch's own `jobs` UPDATE, recorded in `job_history`) and by a
   committed selection. So `attempts` counts claims in a row **with no committed progress**,
   not claims without a clean turn end. `attempts_exceeded` still fires for a job whose batch
   (or selection) never commits.
2. **LLD 5.2 SQL** — the `created_to` clause is `created_at < $to + interval '1 millisecond'`
   instead of `created_at <= $to`. The API's time precision is milliseconds, so `created_to`
   includes the whole millisecond it names. `created_from` stays `created_at >= $from`.

## Notes

- Before any change, the first baseline run had one failure in `ordering.test.ts`
  ("B must wait while A is …", actual `in_progress`); the immediate rerun and every later full
  run passed. It looks like a pre-existing timing race in that test (it reads job A, then job B);
  not investigated further.
