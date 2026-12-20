# Bulk Stage Move

A small CRM backend whose main feature is moving many deals ("opportunities") to a new pipeline stage in one action. The move runs as a background job that is idempotent, resumable, observable, safe under manual edits, and fair to other workspaces.

| Document | What it holds |
|---|---|
| `README.md` | How to run, seed, test and call it; what is and is not built; known limits |
| `DESIGN.md` | Why it works this way: chunking, idempotency, concurrency, isolation, scale limits |
| `BENCHMARKS.md` | Measured numbers, hardware and method |
| `LLD.md` | Tables, API contract, worker steps, tests. The engineering hand-off, with "As built" notes |
| `reports/` | Build, QA and performance reports (index at the end) |

## Architecture

| Process | Role |
|---|---|
| `db` | PostgreSQL 16. The only store. It is also the job queue |
| `api` | NestJS HTTP server on port 3000. Validates, writes deals and jobs, reads progress |
| `worker` | Node process with no HTTP. Claims jobs and moves deals in batches |
| `migrate`, `seed`, `test` | One-shot containers |

PostgreSQL is the queue. `POST /jobs` inserts a `jobs` row and sends `pg_notify('jobs', id)`. The worker listens on that channel and also polls every 5 s. There is no Redis or Kafka (`DESIGN.md` section 8).

The worker, per job:

1. **Claim.** Take the job's PostgreSQL advisory lock on a dedicated connection; raise `attempts`.
2. **Select** (once). In one transaction: mark the job `in_progress`, copy every matching deal id and its current stage into `job_items`, set `total_items`. More than 50,000 matches → the job fails with nothing moved.
3. **Batches.** Each batch is one transaction: lock the next 500 `pending` items and their deals, move the deals still in their selected stage, write history, mark the items, add to the job counters, commit. A token bucket paces batches (2,000 rows/s by default).
4. **Rotate.** After 20 batches the slot releases the job so other jobs take turns.

The cursor is `job_items.status = 'pending'`, committed with each batch, so a killed worker loses at most one open batch.

## Prerequisites

Docker with Docker Compose v2 (Docker Desktop, OrbStack or Docker Engine). Nothing else. Node.js and PostgreSQL run in containers. Host port 3000 must be free.

## Run

```bash
docker compose up
```

In order, this:

1. starts `db` (PostgreSQL 16) and waits for it to be healthy;
2. runs `migrate` (applies `migrations/001_init.sql`, `002_speed_indexes.sql` and `003_jobs_list_index.sql`);
3. runs `seed --size small` and starts `api` and `worker` (both wait for `migrate`);
4. runs `test` after the seed: the full test suite against its own database `bulk_test` on the same server, with its own API and worker processes.

`api` and `worker` keep running, so the attached `docker compose up` does not return by itself; stop it with Ctrl+C. `migrate`, `seed` and `test` exit. `up` builds the image only when it does not exist yet; after a code change use `docker compose up --build`.

**Test result.** The `test` container's exit code is the result (0 = all passed). The suite has 34 tests and takes about 35 s (35.3 s locally after the regression fixes). After the regression fixes, `up -d --build` took 12.6 s and the suite ran 34.9 s in the test container. The first build also downloads base images and npm packages; I did not time that from an empty cache.

To run detached and read the result:

```bash
docker compose up -d --build
docker wait $(docker compose ps -aq test)       # prints the exit code; 0 = pass
docker compose logs test | grep -E 'ℹ (tests|pass|fail)'   # ℹ tests 34 / ℹ pass 34 / ℹ fail 0
```

**Ports.** API on `http://localhost:3000`. PostgreSQL is not published to the host. Use `docker compose exec db psql -U postgres -d bulk`.

**Workspace ids.** Every call needs a workspace `reference_id`. The seed prints them:

```bash
docker compose logs seed
# seed-1  | Main workspace        caac106c-6f5a-49b3-bd7f-a7e289c99277  20000
# seed-1  | Small workspace 1     fc2e1e76-44e5-4aa7-935a-6aafc9024faf  2000
```

Stop and delete everything: `docker compose down -v`.

## Seed

| Command | Creates |
|---|---|
| `docker compose up` (runs `seed --size small`) | `Main workspace` (20,000 deals) and `Small workspace 1–5` (2,000 / 2,750 / 3,500 / 4,250 / 5,000) |
| `docker compose run --rm seed --size large` | `Large workspace` (500,000 deals) and `Small workspace 1–5` |

- Every workspace has the same 12 stages (New Lead … On Hold), uneven weights (22 % in New Lead, 2 % in Verbal Commit), `created_at` spread over 548 days (about 18 months), 50 owners, values 500–500,000.
- A workspace whose name already exists is skipped. So `--size large` on a small-seeded database adds only `Large workspace`; Main stays.
- The 500,000 deals take about 8–9 s on the hardware in `BENCHMARKS.md` (8,014–9,008 ms in `reports/01-functional-test.md` and `reports/06-final-accuracy.md`; 8,665 ms in my last check). It prints all workspace ids at the end.
- The seed is random (no fixed seed), so exact per-stage counts differ between runs.

## Tests

| Where | Command |
|---|---|
| In compose (again, on a running stack) | `docker compose run --rm test` |
| Locally against any PostgreSQL 16 | see below |

Locally you need Node 24 and a PostgreSQL 16 server whose user can create a database. `TEST_DATABASE_URL` points at the test database. It is created if missing, migrated, and its leftover active jobs are failed at the start. The tests start their own API and worker processes from `dist/`, so build first.

```bash
npm ci
docker run -d --rm --name bsm-test-pg -p 127.0.0.1:55433:5432 -e POSTGRES_PASSWORD=postgres postgres:16-alpine
sleep 3
npm run build
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55433/bulk_test npm test
docker rm -f bsm-test-pg
```

Without `TEST_DATABASE_URL`, the tests use `postgres://postgres:postgres@localhost:55432/bulk_test`. Tests run one file at a time (`--test-concurrency=1`): their workers claim jobs of any workspace in the shared database.

What the tests cover (34 tests, 10 files in `test/`):

| Area | Tests |
|---|---|
| Idempotency | Same key replay; 10 concurrent same-key requests; same key with a different body → 422; `"1000"` vs `"1000.00"` and two offsets of one instant are the same job; new key while the same filter is active → same job; same filter after completion → new job; same key and body after completion → `200`, same job |
| Resume | SIGKILL the worker at about 60 %, a new worker finishes, every invariant holds; SIGKILL more than `MAX_ATTEMPTS` times, each after a committed batch: the job still completes; two workers × 3 slots on one job: one lock holder at a time, health `progressing` |
| Collision | Two workers on one job: counters exact, no double history; manual move after selection → `stage_changed`; manual move into the target → `already_in_target`; manual move while a selection is open does not wait; a second batch waits for the items an open batch holds, then takes the next ones; the previous `enable_seqscan` is restored |
| Limits | Over `MAX_JOB_ITEMS` → `too_many_matches`, nothing moved; a batch that always errors → `attempts_exceeded`; a setting at 0 or a rate pause ≥ 60 s stops the worker at start; a bad worker setting does not stop the API |
| Ordering | A second job in a workspace waits until the first finishes; a deal created after submit is not moved |
| Isolation | Workspace B's calls succeed during workspace A's job; another workspace's stage in the deal list → 404; a filter without `stage_id` selects only the job's workspace |
| Other | Health: a new job is not `slow`, a stopped job is `slow` then `stuck`; `created_to` covers its whole millisecond; a date past year 9999 in UTC → 400; NUL byte in a name → 400; a job lock on id 727274 does not block migrate; a deal locked outside the worker does not hold the slot, in a batch or in the selection, and a job it blocks shows `stuck` after `STUCK_AFTER_SEC` (`lock-wait`) |

`reports/build-tests.md` lists which guards were proved by removing them (mutation) and which were not.

## API

All paths are relative to `http://localhost:3000`. Full contract: `LLD.md` section 4.

### Conventions

| Item | Rule |
|---|---|
| `X-Workspace-Id` | Required on every call except `GET /health`. The workspace `reference_id`. Missing → `400 MISSING_WORKSPACE_HEADER`; unknown or not a UUID → `404 WORKSPACE_NOT_FOUND` |
| `X-User-Id` | Required on every write. Positive integer. Not verified (auth is out of scope). Missing → `400 MISSING_USER_HEADER` |
| `Idempotency-Key` | Required on `POST /jobs`. A UUID the client makes once per user action and resends on retry. Missing → `400 MISSING_IDEMPOTENCY_KEY`; not a UUID → `400 VALIDATION_FAILED` |
| Values | Ids are numbers. Money is a decimal string with at most 2 decimals (`"50000.00"`). Times are ISO 8601; input needs an offset (`Z` or `±hh:mm`), at most millisecond precision |
| Paging | `page_no` (from 1, default 1) and `limit` (default 50, max 200). Response has `pagination: {page_no, limit, has_next, has_previous}`. No total count |
| Errors | `{"error": {"code", "message", "details"?}}`. Another workspace's record is always `404` |

| HTTP | `code` | When |
|---|---|---|
| 400 | `MISSING_WORKSPACE_HEADER`, `MISSING_USER_HEADER`, `MISSING_IDEMPOTENCY_KEY` | Header missing |
| 400 | `VALIDATION_FAILED` | Bad body, query, header value, or malformed JSON |
| 404 | `WORKSPACE_NOT_FOUND`, `NOT_FOUND` | Unknown, or another workspace's record |
| 422 | `STAGE_NOT_IN_WORKSPACE` | Stage of another workspace |
| 422 | `STAGE_INACTIVE` | Target stage is inactive |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same key, different body |
| 500 | `INTERNAL_ERROR` | Anything else, including the database being down |

### Endpoints

| Method and path | Headers | Request | Success | Errors |
|---|---|---|---|---|
| `GET /health` | none | – | `200 {"status":"ok"}` | `503` when `SELECT 1` fails |
| `GET /stages` | workspace | – | `200 {items: [{id, name, sort_order, is_active}]}`, pipeline order | 400, 404 |
| `POST /opportunities` | workspace, user | `{"name", "value"}` | `201` deal. Starts in the first active stage, status `open` | 400, 404, 422 (no active stage) |
| `GET /opportunities?stage_id=&page_no=&limit=` | workspace | `stage_id` required | `200 {items: [deal], pagination}`, by `id` | 400, 404 (stage not in this workspace) |
| `PUT /opportunities/{id}/stage` | workspace, user | `{"stage_id"}` | `200` deal. Same stage: no change, no history row | 400, 404, 422 |
| `POST /jobs` | workspace, user, key | `{"filter": {…}, "target_stage_id"}` | `202 {reference_id, status}` new; `200` replay or same active job | 400, 404, 422 |
| `GET /jobs?page_no=&limit=` | workspace | – | `200 {items: [job], pagination}`, newest first, without `filter` and `health` | 400, 404 |
| `GET /jobs/{reference_id}` | workspace | – | `200` job with `health` and `filter` | 404 |
| `GET /jobs/{reference_id}/items?status=&page_no=&limit=` | workspace | `status`: `pending`, `completed`, `skipped` (optional) | `200 {items: [{id, opportunity_id, opportunity_name, from_stage_id, from_stage_name, status, remark, updated_at}], pagination}` | 400, 404 |

Deal shape: `id, name, value, stage_id, stage_name, status, created_by, updated_by, created_at, updated_at`.

Job shape: `reference_id, status, health, filter, target_stage_id, target_stage_name, total_items, total_items_completed, total_items_skipped, remark, created_by, created_at, updated_by, updated_at`. `total_items` is `null` until the selection commits.

Job filter fields (at least one, combined with AND): `stage_id`, `created_by` (the owner), `status`, `value_min`, `value_max`, `created_from`, `created_to`. Ranges are inclusive. `filter.stage_id` must differ from `target_stage_id`.

Job `status`: `created` → `in_progress` → `completed`, or `failed` (`remark` says why: `too_many_matches: …`, `attempts_exceeded: …`). Job `health`, first match wins:

| `health` | Meaning |
|---|---|
| `done` / `failed` | Final |
| `queued` | Waiting for a slot, or for an earlier job of the same workspace |
| `waiting_for_worker` | `in_progress`, but no worker holds it (worker crashed or the job is between turns). Picked up within the 5 s poll |
| `stuck` | A worker holds it, but no items were processed for 60 s (from `job_history`; claims and lock-wait give-aways do not count) |
| `slow` | A worker holds it, and its recent rate is below 200 items/s. The rate is measured from the first batch commit (from the selection while no batch has committed), and over the last 30 s once the job is older. Judged only after 10 s |
| `progressing` | Anything else that is `in_progress` |

Item `remark`: `null` (moved), `already_in_target`, or `stage_changed: expected <from>, found <now>` (a person moved the deal after selection; their choice is kept).

### Examples

Set a workspace from the seed log first: `WS=<reference_id>`. Stage ids differ per workspace; get them from `GET /stages`. The examples use Small workspace 1 of a fresh small seed, whose stages are 13–24 (New Lead = 13, Qualified = 15).

```bash
# Stages of the workspace
curl -s localhost:3000/stages -H "X-Workspace-Id: $WS"

# Create a deal -> 201
curl -s -X POST localhost:3000/opportunities \
  -H "X-Workspace-Id: $WS" -H 'X-User-Id: 42' -H 'Content-Type: application/json' \
  -d '{"name":"Acme renewal","value":"50000.00"}'
# {"id":37501,"name":"Acme renewal","value":"50000.00","stage_id":13,"stage_name":"New Lead","status":"open",...}

# Move one deal -> 200
curl -s -X PUT localhost:3000/opportunities/37501/stage \
  -H "X-Workspace-Id: $WS" -H 'X-User-Id: 42' -H 'Content-Type: application/json' \
  -d '{"stage_id":15}'

# List deals in a stage -> 200
curl -s "localhost:3000/opportunities?stage_id=15&page_no=1&limit=2" -H "X-Workspace-Id: $WS"
# {"items":[...],"pagination":{"page_no":1,"limit":2,"has_next":true,"has_previous":false}}

# Submit a bulk move -> 202 (send the same request again with the same key -> 200, same reference_id)
curl -s -X POST localhost:3000/jobs \
  -H "X-Workspace-Id: $WS" -H 'X-User-Id: 42' \
  -H "Idempotency-Key: $(uuidgen)" -H 'Content-Type: application/json' \
  -d '{"filter":{"stage_id":13,"status":"open"},"target_stage_id":15}'
# {"reference_id":"94fe302e-b79e-4a9a-b9a2-2b0895c469e9","status":"created"}

# Poll the job -> 200
curl -s localhost:3000/jobs/94fe302e-b79e-4a9a-b9a2-2b0895c469e9 -H "X-Workspace-Id: $WS"
# {"reference_id":"94fe…","status":"completed","health":"done","filter":{"stage_id":13,"status":"open"},
#  "target_stage_id":15,"target_stage_name":"Qualified","total_items":365,"total_items_completed":365,
#  "total_items_skipped":0,"remark":null,...}

# Items of the job (pending ones during a run show what is left) -> 200
curl -s "localhost:3000/jobs/94fe302e-b79e-4a9a-b9a2-2b0895c469e9/items?status=completed&limit=2" -H "X-Workspace-Id: $WS"
```

For a retry, reuse the key you sent first. `$(uuidgen)` makes a new key on every call, which is a new user action.

## Configuration

Environment variables. Compose passes the ones marked "compose" from your shell, so `BULK_ROWS_PER_SEC=0 docker compose up -d worker` restarts the worker with pacing off.

| Variable | Default | Read by | Meaning |
|---|---|---|---|
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/bulk` (compose: `…@db:5432/bulk`) | all | PostgreSQL connection |
| `PORT` | 3000 | api | HTTP port |
| `BATCH_SIZE` | 500 | worker | Items per batch transaction, ≥ 1 (compose) |
| `SLICE_BATCHES` | 20 | worker | Batches before a slot gives the job up (compose) |
| `WORKER_SLOTS` | 4 | worker | Jobs one worker process runs at once, ≥ 1 (compose) |
| `BULK_ROWS_PER_SEC` | 2000 | worker | Token bucket rate per job; 0 = off. `BATCH_SIZE / BULK_ROWS_PER_SEC` must be under 60 s, the worker session's `idle_session_timeout`, or the worker exits at start (compose) |
| `POLL_INTERVAL_MS` | 5000 | worker | Poll for jobs besides `LISTEN`, ≥ 1 (compose) |
| `LOCK_TIMEOUT_MS` | 2000 | worker | `lock_timeout` inside a batch and the selection (compose) |
| `LOCK_RETRY_DELAY_MS` | 200 | worker | Wait before retrying a batch after a lock timeout or deadlock; after 5 in a row the slot gives the job up until the next claim (compose) |
| `MAX_JOB_ITEMS` | 50000 | worker | More matches → job fails `too_many_matches`, ≥ 1 (compose) |
| `MAX_ATTEMPTS` | 5 | worker | Claims in a row with no committed progress before `attempts_exceeded`, ≥ 1 (compose) |
| `STUCK_AFTER_SEC` | 60 | api | No processed items for this long → `stuck` (compose) |
| `SLOW_BELOW_ROWS_PER_SEC` | 200 | api | Rate under this → `slow` (compose) |
| `RATE_WINDOW_SEC` | 30 | api | Window for the recent rate (compose) |
| `API_POOL_SIZE` | 20 | api | API connection pool (compose) |
| `WORKER_POOL_SIZE` | `WORKER_SLOTS` + 2 | worker | Worker connection pool |
| `TEST_DATABASE_URL` | `postgres://postgres:postgres@localhost:55432/bulk_test` (compose: `…@db:5432/bulk_test`) | tests | Test database |

The 10 s before a rate is judged is a constant (`min(10, RATE_WINDOW_SEC)`), not a setting.

Every setting must be an integer ≥ 0 (≥ 1 where marked). Otherwise the process that reads it (the "Read by" column) exits at start with a message naming the setting; a bad worker setting does not stop the API, and a bad API setting does not stop the worker.

## Design decisions (short)

Full reasoning in `DESIGN.md`.

| Decision | Trade-off |
|---|---|
| PostgreSQL as the queue; job state, cursor and counters in the same transactions as the moves | No second system to disagree with the database. Throughput is bounded by one database |
| Snapshot of matching deal ids at selection; each deal re-checked by stage at move time | Progress has a fixed total and "done" is provable. Deals that start matching later are not moved |
| A person's manual move wins; the job skips that deal with a remark | A deal moved A → B → A by hand passes the check and is moved |
| Idempotency key unique per workspace, plus one active job per filter and target | A new key after the first job finished makes a second job |
| Advisory lock per job + `pending` guard + unique history index | Three guards against a double move. A frozen worker holds its job until connection timeouts (60 s) |
| Token bucket per job, one running job per workspace, slot rotation, separate pools | Per process, in memory; no global cap across workspaces |

## Performance

From `BENCHMARKS.md` (final round, `reports/05-performance-final.md`). Apple M3 Pro, 11 cores, 18 GiB; Docker Desktop VM 11 CPUs / 7.75 GiB; PostgreSQL 16.16 with default settings. Median (min–max) of 3 runs. About 46,000 deals per job, not 50,000.

| Measure | Result |
|---|---|
| Bulk move, default pacing (2,000 rows/s): wall clock | 23.3 s (23.1–23.3); 2,049 rows/s in the batch phase |
| Bulk move, pacing off: wall clock | 2.37 s (2.33–2.37); 29,375 rows/s in the batch phase |
| Interactive p95 / p99 during the paced job, fixed 736 + 350 req/s, same workspace | 3.2 / 5.6 ms (baseline 3.2 / 6.5) |
| Same, different workspace | 3.0 / 5.3 ms (baseline 3.0 / 6.4) |
| Closed loop (API near its CPU ceiling), same / different workspace | 8.2 / 10.7 and 8.1 / 10.7 ms (baselines 7.7 / 10.5) |
| SIGKILL at about 61 %, worker down 5 s: kill → `completed` | 14.48 s (14.38–14.56); every correctness check passes |

### Running the benchmarks

Needs Node 24 on the host, `npm ci`, bash, and ports 3000 and 55499 free. Use a separate compose project: the harness runs `down -v` on it.

```bash
npm ci
export BENCH_PROJECT=bsmbench
scripts/bench/compose.sh build --no-cache
OUT=scripts/bench/results/mine STEPS="a b c d o" bash scripts/bench/run-all.sh
node scripts/bench/summarize.mjs scripts/bench/results/mine
scripts/bench/compose.sh down -v
```

Single scenarios and method: `BENCHMARKS.md` "How to reproduce".

## Assumptions

1. Filters combine with AND. At least one filter field is required.
2. The date range filter uses `created_at`.
3. One job moves at most 50,000 deals (`MAX_JOB_ITEMS`). If more match, the job fails with `too_many_matches` and moves nothing; the user narrows the filter.
4. A bulk move changes only the stage, never the status. Moving to "Closed Won" does not set `won`.
5. Deals already in the target stage are not selected.
6. One pipeline per workspace. A workspace is always created together with its stages.
7. The owner of a deal is the user who created it (`created_by`). The bulk "owner" filter is `filter.created_by`. There is no API to change the owner.
8. The user is sent in `X-User-Id` because auth is out of scope. It is not verified.
9. A new deal starts in the first active stage with status `open`.
10. Workspaces and stages are created only by the seed. No API creates or changes them.
11. A filter stage equal to the target stage is rejected.
12. Value and date ranges are inclusive at both ends. Money is sent as a decimal string, dates as ISO 8601 with an offset. The API shows and accepts milliseconds, so `created_to` covers its whole millisecond (a deal stored at `.123456` matches `created_to = .123Z`).
13. While a job with the same filter and target is `created` or `in_progress`, a new request with a different key gets that job back (`200`). After it ends, the same request makes a new job.
14. A deal a person moved to another stage after selection is `skipped` (remark `stage_changed`). Items are only `completed` or `skipped`; real errors fail the batch. A job fails with `attempts_exceeded` after `MAX_ATTEMPTS` (5) claims in a row with no committed selection or batch. A worker crash after committed progress does not count towards it.
15. Only one job runs per workspace. Others wait in the order they were sent.
16. `GET /health` needs no headers. It is for the compose health check.

## Implemented / not implemented

| Implemented | Not implemented |
|---|---|
| Create, list and move deals, with history | UI, real authentication (out of scope) |
| Bulk stage move job: submit, progress, health, item list, job list | Board or summary views, per-stage counts (out of scope) |
| Idempotent submit, resume after crash, snapshot selection, collision rules | Events to other systems, deployment, CI, Kubernetes (out of scope) |
| Token bucket pacing, slot rotation, one running job per workspace | Cancel endpoint |
| Seed (small and large), 34 end-to-end tests, benchmark harness | Data retention for `job_items` and history |
| Recovery from a database restart (`restart: unless-stopped`, connection error handling) | Global cap on bulk load across workspaces; multi-process API |

## Known limitations

From the QA and performance reports. None breaks the job's correctness; every QA invariant sweep was clean (`reports/06-final-accuracy.md`).

| Limitation | Effect | Source |
|---|---|---|
| Database down → data endpoints return `500 INTERNAL_ERROR` | `503` would say "retry". `/health` returns 503, but with code `INTERNAL_ERROR`. Calls recover by themselves when the database is back | 02 round 2 B, 06 |
| No API connect or statement timeout | While the database is paused (not down), API calls wait as long as it hangs: 10.17 s in a 10 s pause | 02 round 2 B, 06 |
| Token bucket in worker memory | After a restart or a turn on another process, the bucket starts full: 4 batches in 55 ms, then back on pace | 05 C, DESIGN 5 |
| No global cap | Up to `WORKER_SLOTS × BULK_ROWS_PER_SEC` total bulk load per worker process | DESIGN 5 |
| One API process | It is the throughput ceiling: about 106 % of one core at about 3,900 req/s in a closed loop. A noisy tenant can fill it | 04 section 5 |
| `OFFSET` paging | Deep pages cost more (about 2 ms at page 200 of a large stage). While a job runs, a stage's pages can skip or repeat a deal | 04 section 5, DESIGN 8 |
| A → B → A gap | A deal a person moved away and back before its batch is moved by the job | DESIGN 3 |
| Plain `CREATE INDEX` in migrations 002 and 003 | Fine for a new database. On a live one it blocks writes during the build; use `CREATE INDEX CONCURRENTLY` by hand first | fixes-perf-1 section 9 |
| Selection foreign-key checks | About 590–620 ms of the 0.76 s selection is two FK checks per inserted item. Accepted at 50,000; first to grow at 10× | fixes-perf-1 section 6, fixes-perf-2 section 4 |
| Health refinements | A job blocked from its first batch shows `progressing` for up to 10 s. A job resumed after a long pause can show `slow` for up to about 30 s | fixes-phase3 |
| Second worker container | With jobs ≤ the first container's slots, a second container may claim nothing (correct, no load spreading) | 02 round 2 D |
| Item list with a `status` filter | Reads all of the job's items (about 3 ms for 50,001) | fixes-perf-1 section 5 |
| Benchmark generator | Open-loop baselines include generator start-up (max 74–182 ms). The closed loop measures the API process, not the job | 05 section 5 |
| Batch atomicity tested only through SIGKILL timing | A kill almost always lands between batch transactions, so a change that split a batch into two commits would likely still pass | code-review 10 |
| No connect timeout or keepalive on the pools (worker too) | During a network partition a query or `connect()` waits for the OS TCP timeout; the slot is stuck that long. The server's idle timeouts free the job lock | code-review 12 |
| Two submit conflicts in a row | If the matching active job finishes and another with the same filter becomes active twice inside one request, the submit returns `500`. Very rare | code-review 13 |
| One key, two bodies sent at once | Can be answered with two different jobs instead of `422` for one of them. Only when a client misuses the key | code-review 14 |
| Body over 100 KB | `413` with code `VALIDATION_FAILED` and message `bad request` | code-review 15 |
| `GET /jobs/{id}` reads `pg_locks` | Heavy status polling adds lock-manager contention across the database. A heartbeat column would avoid it, but changes the data model | code-review 17 |
| Same key retried after an active-job answer | Creates a new job once that job completes (DESIGN section 2) | code-review 5 |
| Selection blocked by a row lock shows `queued` | The blocked selection rolls back and the job stays `created`, so health is `queued`, not `stuck`, for as long as an outside session holds a lock on a matching deal. Other workspaces keep running | 07 round 2 N-01 |
| Job list for an old, busy workspace | With most of its jobs at the lowest ids, the planner can still walk `jobs_pkey` (estimate assumes ids spread evenly); index 003 fixes empty and small workspaces | fixes-code-review 11 |

## Repository layout

```text
.
├── docker-compose.yml  Dockerfile  package.json  tsconfig.json
├── README.md  DESIGN.md  LLD.md  BENCHMARKS.md
├── migrations/      001_init.sql (schema + correctness indexes), 002_speed_indexes.sql, 003_jobs_list_index.sql
├── src/
│   ├── main.ts  app.module.ts          API process
│   ├── worker.ts  worker.module.ts     worker process
│   ├── config/      env settings
│   ├── database/    pool with connection error handling, transaction helper
│   ├── common/      workspace guard + cache, headers, validation, errors, /health
│   ├── stages/  opportunities/  jobs/  (submit, list, detail, items, health)
│   └── worker/      scheduler (claim, slots, slices), selection, batch, job-write, listener, token-bucket
├── scripts/
│   ├── migrate.ts  seed.ts
│   └── bench/       benchmark harness (run.mjs, run-all.sh, load, openloop, explain, summarize)
├── test/            34 end-to-end tests + helpers
└── reports/         build, QA and performance reports
```

## Reports

| File | What it is |
|---|---|
| `reports/00-analysis.md` | Requirements map, document conflicts and how they were resolved, build plan, resolution log |
| `reports/build-db.md` | Seed design, SQL review with candidate indexes, lock behaviour proof |
| `reports/build-worker.md` | Worker and runtime build: layout, decisions beyond the LLD, verification |
| `reports/build-api.md` | API build: decisions the LLD left open, manual verification |
| `reports/build-tests.md` | The tests mapped to LLD 8, and which guards were proved by mutation |
| `reports/01-functional-test.md` | Independent functional QA, rounds 1 and 2 |
| `reports/fixes-phase3.md` | Fixes for functional QA: foreign stage → 404, health rate rule |
| `reports/02-accuracy.md` | Independent accuracy QA (boundaries, concurrency, failure), rounds 1 and 2 |
| `reports/fixes-phase4.md` | Fixes for accuracy QA: database restart, attempts reset, `created_to`, NUL byte |
| `reports/03-performance-1.md` | Performance round 1: harness, results, ranked bottlenecks |
| `reports/fixes-perf-1.md` | Performance fixes 1: item update, migration 002 indexes, item list paging |
| `reports/04-performance-2.md` | Performance round 2: re-measurement, open loop, CPU ceiling |
| `reports/fixes-perf-2.md` | Performance fixes 2: item update independent of statistics |
| `reports/05-performance-final.md` | Final measurement, 3+ runs per case; source of `BENCHMARKS.md` |
| `reports/06-final-accuracy.md` | Final regression QA after the performance changes |
| `reports/code-review.md` | Branch code review, 18 ranked findings |
| `reports/fixes-code-review.md` | Fixes for the code review: what changed, the failing-first proof per test, what was not fixed and why |
