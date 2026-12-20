# Build report: end-to-end tests

The tests cover all 15 rows of LLD section 8, in 16 tests across 6 files. They use real PostgreSQL 16, real `dist/src/main.js` and `dist/src/worker.js` processes, and `node:test`. No npm packages were added.

## Files

| File | What it holds |
|---|---|
| `test/helpers/db.ts` | Creates the test database if missing, runs `runMigrations`, and fails jobs left active by earlier files or runs (workers claim jobs from any workspace). Also creates workspaces with 12 stages, inserts deals with `generate_series` plus their create-history rows, and has `assertJobConsistent` (the shared check that a finished job is exact) |
| `test/helpers/procs.ts` | Starts the API on a free port and waits for `/health` to return 200. Starts workers with env overrides. Kills processes with SIGKILL, and `killAll` runs in every `after()`. Has `waitFor`, which prints the process logs on timeout |
| `test/helpers/http.ts` | `fetch` client that sends the headers, measures latency, reads every page of the items list, and has `waitForJob` |
| `test/idempotency.test.ts` | LLD rows 1–5 |
| `test/resume.test.ts` | Row 6, plus `waiting_for_worker` and the pending item list |
| `test/collision.test.ts` | Rows 7–10. No worker process: the tests call `runSelection` and `processBatch` directly |
| `test/limits.test.ts` | Rows 11–12 |
| `test/ordering.test.ts` | Rows 13–14 |
| `test/isolation.test.ts` | Row 15 |

## Tests mapped to LLD 8

"Proved by mutation" means the guard was removed from a copy of `dist/` and the test failed. The real tree was not touched (see the next section).

| Test | LLD row | Mechanism guarded | How it fails if the mechanism is removed |
|---|---|---|---|
| same key twice → 202 then 200 replay, same `reference_id`, health `queued` | 1 | `UNIQUE (workspace_id, idempotency_key)` + `ON CONFLICT DO NOTHING` | A second row appears (count by key ≠ 1), or a 500 from the unique violation |
| 10 concurrent requests, same key | 1 | Same, under concurrency | More than one 202, more than one `reference_id`, or a 500 |
| same key, different filter or target → 422 `IDEMPOTENCY_KEY_REUSED` | 2 | Comparison of filter columns on replay | Returns 200 with the old job instead of 422 |
| `"1000"` vs `"1000.00"`, `+05:30` vs `Z` → 200, same job | 3 | Typed `filter_*` columns | A text or JSON compare sees a different body and returns 422 |
| new key, same filter + target, first job active → 200, same job, 1 job in the workspace | 4 | `jobs_one_active_per_filter` (NULLS NOT DISTINCT) | A second job is created (202, count 2) |
| same filter after the first job completed → 202, new job | 5 | The rule is partial (`created`/`in_progress` only) | The insert conflicts with the finished job, so the reply is 200 with the old job or an error, not 202 |
| SIGKILL at ~60 % (1800/3000), new worker finishes | 6 | Batch = one transaction; advisory lock released by the crash | Before resume: deals in target must equal completed items, and pending items must equal the deals still in the from stage. Health must become `waiting_for_worker`. After resume: every item final, one history row per completed item and none for skipped, counters = item counts = `total_items` |
| two `processBatch` loops on one job from two connections | 7 | `pending` guard in select and update; counters from `RETURNING` | **Proved by mutation** (both `pending` checks removed): counters go past the item counts |
| manual move after selection → `stage_changed: expected <from>, found <now>`, person's stage kept | 8 | `from_stage_id` check | **Proved by mutation** (check replaced by `true`): the deal is moved, the item is `completed` |
| person moves the deal into target first → `already_in_target`, no job history row | 9 | The skipped branch | **Proved by mutation** (same as row 8): the item is `completed` and gets a history row |
| PUT stage while a selection `INSERT … SELECT` into `job_items` is open and not committed | 10 | `FOR NO KEY UPDATE` in the PUT | **Proved by mutation** (`FOR UPDATE`): the PUT blocks and hits the 5 s abort; the test needs it under 1 s |
| filter matches 80 > `MAX_JOB_ITEMS` = 50 | 11 | Cap in the selection | **Proved by mutation** (cap removed): the job completes and moves deals |
| test-only `BEFORE UPDATE` trigger raises for this workspace; `MAX_ATTEMPTS` = 3 | 12 | `attempts` raised at claim, `attempts_exceeded` | Without the counter the job is retried forever, and the 60 s wait fails. The remark must match `attempts_exceeded: <n>` with n = 3 or 4 |
| job B in the same workspace stays `created`/`queued` while A runs; B starts only after A completes (checked in `job_history`) | 13 | `jobs_one_in_progress_per_workspace` + the claim query | With 2 slots free, B would run in parallel and the polled assertion fails. The check against history timestamps also fails |
| deal created via POST after submit is not moved and not in `job_items` | 14 | `o.created_at <= job.created_at` | **Proved by mutation** (clause removed): the late deal is selected and moved |
| workspace A job (4000 deals) running; 61 calls in workspace B (50 GET, 5 POST, 5 PUT, 1 GET stages) | 15 | Worker slots, separate pools | Any non-2xx, or a call ≥ 2 s, fails. A must still be `in_progress` after B's calls, or the test fails as not proving anything. Also checks that B gets 404 for A's job. Latency goes to the test output |

Health values asserted: `queued` (row 1), `waiting_for_worker` (row 6), `done` (rows 5, 6, 8), `failed` (rows 11, 12). The `pending` item list is checked during a killed job (row 6) and on a failed job (row 12).

Not proved by mutation: rows 1–5, 6, 12, 13 and 15. Rows 1–5 are guarded by schema rules, which a mutation cannot remove without changing the migration. For row 6, removing the advisory lock or the batch transaction cannot be done cleanly in compiled code. Rows 12 and 13 were not tried because of time. For these rows, the "how it fails" column is reasoning, not an observed failure.

## Mutation check method

I copied `dist/`, `migrations/` and `package.json` to `/tmp`, edited one guard in the copied JS with `perl`, and ran the matching test file against `bulk_test`.

| Mutation | Result |
|---|---|
| M1 `FOR NO KEY UPDATE` → `FOR UPDATE` in `opportunities.service.js` | Row 10 failed (5015 ms). Other collision tests passed |
| M2 both `status = 'pending'` checks removed in `batch.js` | Rows 7, 8 and 9 failed |
| M3 `created_at <= job.created_at` removed in `selection.js` | Row 14 failed |
| M4 `count > maxJobItems` → `false` | Row 11 failed |
| M5 `from_stage_id` check → `true` | Rows 8 and 9 failed |

The sandbox was deleted afterwards.

## How to run

```bash
npm run build
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_test \
  node --test --test-concurrency=1 'dist/test/*.test.js'
```

**Product issue (package.json, not mine to change):** `npm test` (`node --test --test-concurrency=1 dist/test/`) fails on Node 24.16 with `Cannot find module '.../dist/test'`. Node 24 treats the argument as a file or glob, not a directory. Suggested script: `node --test --test-concurrency=1 "dist/test/*.test.js"` (the quotes let Node expand the glob, not the shell). `--test-concurrency=1` must stay, because every file runs workers against one shared database.

## Last run (2026-12-20, local macOS, PostgreSQL 16 in Docker `bsm-dev-pg`)

`npx tsc --noEmit -p .` printed no errors. `npm run build` succeeded.

```
✔ two workers on one job at once: counters exact, no double history (648.752916ms)
✔ manual move after selection: item skipped with stage_changed, person stage kept (34.354625ms)
✔ person moves a selected deal into the target first: item skipped already_in_target (19.678417ms)
✔ manual move while a selection transaction is open returns without waiting (12.412667ms)
✔ same key twice returns the same job; second call is a 200 replay (287.818709ms)
✔ 10 concurrent requests with the same key create one job, no 500 (21.465208ms)
✔ same key with a different body is refused with 422 IDEMPOTENCY_KEY_REUSED (8.552541ms)
✔ same key, value_min "1000" vs "1000.00" and the same instant in two offsets is the same job (6.60825ms)
✔ new key, same filter and target while the first job is still active returns the same job (6.467375ms)
✔ same filter again after the first job completed creates a new job (202) (226.461208ms)
✔ job in workspace A running, API calls in workspace B succeed during it (6122.905292ms)
ℹ workspace B during A's job: n=61 p50=1.7ms p95=3.3ms max=4.1ms
✔ filter matching more than MAX_JOB_ITEMS fails with too_many_matches and moves nothing (456.70475ms)
✔ a job whose batch always errors fails with attempts_exceeded after MAX_ATTEMPTS (395.072584ms)
✔ second job in the same workspace stays created (queued) until the first finishes, then runs (1765.896041ms)
✔ deal created after submit is not moved (233.113792ms)
✔ SIGKILL the worker at ~60 %, a new worker finishes the job correctly (7267.635ms)
ℹ killed at total_items_completed=1800 of 3000
ℹ tests 16  pass 16  fail 0  duration_ms 17891
```

`npm test` as written: `Cannot find module '.../dist/test'`, pass 0, fail 1 (the script issue above).

## Notes and assumptions

- Row 12 accepts n = `MAX_ATTEMPTS` or `MAX_ATTEMPTS + 1` in `attempts_exceeded: <n>`, because LLD 5.1 does not say which value is written.
- Row 7 retries `processBatch` on `55P03` and `40P01` (lock timeout, deadlock), as the worker does under LLD 5.4. Any other error fails the test.
- Row 10 holds the selection open with its own `INSERT … SELECT` into `job_items` (the same statement as LLD 5.2), so the foreign-key key-share locks are really held while the PUT runs.
- Each file creates its own workspaces. `prepareDatabase` fails any job left `created` or `in_progress` from earlier files or runs, so leftover jobs cannot take worker slots.
