# 00 — Analysis and build plan

Inputs read in full: `problem.pdf` (5 pages), `LLD.md`, `DESIGN.md`, `README.md`.

## 1. Requirements from problem.pdf

| # | Requirement | Where the LLD answers it |
|---|---|---|
| R1 | Create a deal | LLD 4.4 `POST /opportunities` |
| R2 | Move one deal, record the transition | LLD 4.6 `PUT /opportunities/{id}/stage` + `opportunity_history` |
| R3 | List deals in a stage, simple paging | LLD 4.5 `GET /opportunities?stage_id=` with `page_no`/`limit` |
| R4 | Tenant scope via `X-Workspace-Id` | LLD 4.1 (guard, in-memory cache, `404` across workspaces) |
| R5 | Bulk move by filter (stage, owner, status, value range, date range), up to 50,000 | LLD 4.7, 5.2 (`MAX_JOB_ITEMS`) |
| R6 | Returns at once with a job handle; work in background; poll | `202` + `reference_id`; worker process; LLD 4.9 |
| R7 | Idempotent; dedupe state survives restart | `jobs.idempotency_key` unique + `jobs_one_active_per_filter` (LLD 3.2, 4.7) |
| R8 | Resumable after kill at 30k/50k; define "correct" and half-applied view | `job_items.status = pending` as cursor, batch = 1 transaction (LLD 5.3, DESIGN 1) |
| R9 | Progress from committed state; tell slow / stuck / failed apart | Counters in `jobs`; `health` from `pg_locks` + `job_history` rate (LLD 6) |
| R10 | Correct under concurrent manual edits; snapshot vs live | `from_stage_id` check under `FOR NO KEY UPDATE` (LLD 4.6, 5.3); snapshot (DESIGN 4) |
| R11 | Well-behaved: no starving of same workspace, no effect on others; implemented mechanism | Worker slots, slice rotation, token bucket, separate pools, `lock_timeout` (LLD 5.4, DESIGN 5) |
| R12 | Seed: 1 workspace × 500,000 deals over 12 stages, uneven, ~18 months; 5 small × few thousand | `scripts/seed.ts --size large` |
| R13 | Measure: 50k move wall clock + throughput; interactive p95/p99 same and other workspace; kill+resume time + proof | `BENCHMARKS.md` from `scripts/bench/` |
| R14 | Node.js + TypeScript (NestJS preferred); PostgreSQL | NestJS 12, `pg`, PostgreSQL 16 |
| R15 | One command (`docker compose up`) starts, seeds small data, runs tests | `docker-compose.yml` services: db, migrate, seed, api, worker, test |
| R16 | Tests on the hard parts, which fail if the safety mechanism is removed | LLD 8 (15 tests) |
| R17 | Real commit history; README, DESIGN (2–3 pages), BENCHMARKS | git on branch `feat/bulk-stage-move-impl` |

Out of scope (brief and LLD agree): UI, auth, board view, per-stage counts, events, deployment, cancel endpoint.

## 2. Conflicts between documents and how they are resolved (LLD wins)

| # | Conflict | Resolution |
|---|---|---|
| C1 | DESIGN 1 names the chunking index `job_items (job_id, id) WHERE status='pending'`. LLD 5.3 orders the batch by `opportunity_id`, so that index cannot serve the `ORDER BY`. | LLD order wins. The partial index, if the benchmark confirms it, is `job_items (job_id, opportunity_id) WHERE status='pending'`. DESIGN.md is corrected to match in Phase 8. |
| C2 | LLD 3.5 says "no speed indexes yet, decided after measurement". DESIGN 1 names an index as if present. | LLD wins: migration 001 has only the schema and its three correctness indexes. Speed indexes come in the performance phases, each with a measured before/after. |
| C3 | DESIGN 1 lists health as `failed, waiting_for_worker, stuck, slow, progressing` (no `done`, `queued`). | LLD 6 order is used: `done, failed, queued, waiting_for_worker, stuck, slow, progressing`. |
| C4 | README says `docker compose up` "runs the tests" against the stack. The running `worker` service would claim the tests' jobs and break tests that control workers (kill/resume, two workers). | Not a contract conflict; a gap. Tests use their own database (`bulk_test`) on the same server and start their own API and worker processes. |
| C5 | LLD 2 says PostgreSQL 16; `NULLS NOT DISTINCT` needs 15+. | No conflict. Image `postgres:16-alpine`. |

No conflict touches the domain models or the API contract.

## 3. Gaps the LLD leaves open (decided here)

| Gap | Decision | Reason |
|---|---|---|
| Package manager | npm | The `node` image ships it; no extra tool in the container. |
| TypeScript version | 5.9.3 (not 7.x `latest`) | NestJS needs `emitDecoratorMetadata`; 5.x is proven with it. |
| Test runner | Built-in `node:test` | No extra dependency; tests are end-to-end over HTTP and SQL. |
| How tests force a batch error (LLD 8 "batch always errors") | A test-only trigger on `opportunities` in the test database | No fault-injection code in the product. |
| "Two workers on one job" test | Run the batch function from two connections at once, bypassing the advisory lock | Proves the `pending` guard alone keeps counters exact. |
| Migrations | Plain SQL files, applied in order by `scripts/migrate.ts` under an advisory lock | Hand-written SQL per LLD 2; no ORM. |
| `bigint` in JSON | Parsed as JS number | IDs stay far below 2^53; LLD 4.1 wants numbers. |

## 4. Risks

| Risk | Effect | Plan |
|---|---|---|
| Selection on 500k-deal workspace with no index is a sequential scan | Slow job start; long transaction | Measure in Phase 5; add `opportunities (workspace_id, stage_id, id)` if it helps. |
| `GET /opportunities` with no index scans 500k rows | Bad interactive p95 in the large workspace | Phase 5 measures and indexes. |
| Batch `pending` lookup without the partial index is O(items) per batch | Throughput falls as the job goes on | Phase 5 measures and indexes (C1). |
| Docker Desktop has 8 GB RAM, 11 CPUs | 500k seed and benchmarks share the laptop | State hardware in BENCHMARKS.md; run once at a time. |
| Advisory lock leak through pooled connection | Two workers on one job | Destroy errored connections; slot connections are dedicated; `pending` guard + unique history index as backstop. |
| Kill/resume test timing is flaky | Test passes or fails at random | Kill on committed progress (poll `total_items_completed`), with a low `BULK_ROWS_PER_SEC`. |

## 5. Build plan — parallel workstreams

The skeleton is committed first so all streams share one base: `src/config/config.ts`, `src/database/db.ts`, `src/common/errors.ts`, `migrations/001_init.sql` (LLD 3.2 as written), `scripts/migrate.ts`, npm scripts. Development PostgreSQL 16 runs in container `bsm-dev-pg` on port 55432, one database per stream.

| Stream | Agent | Owns (disjoint files) |
|---|---|---|
| A. Database | Database expert | `scripts/seed.ts`, review of `migrations/001_init.sql` and of every SQL statement for locks and plans, `reports/db-notes.md` |
| B. Worker and runtime | System design engineer | `src/worker.ts`, `src/worker.module.ts`, `src/worker/*`, `Dockerfile`, `docker-compose.yml`, `.dockerignore` |
| C. API | Coding engineer | `src/main.ts`, `src/app.module.ts`, `src/common/*` (except `errors.ts`), `src/stages/*`, `src/opportunities/*`, `src/jobs/*` |
| D. Tests | Test engineer (not a builder) | `test/*` — the 15 LLD section 8 tests, written from the LLD and brief only |

Then: integrate, build from a clean checkout, `docker compose up`, commit per stream. Phases 3–9 follow the goal file.

## 6. Resolution log

Added in the documentation phase. Each line: what came up, how it was resolved, where the evidence is.

| # | Item | Resolution | Evidence |
|---|---|---|---|
| C1 | Chunking index shape `(job_id, id)` vs the batch's `ORDER BY opportunity_id` | Built as `job_items_pending (job_id, opportunity_id) WHERE status = 'pending'` in migration 002; DESIGN 1 now names it | `reports/fixes-perf-1.md` 4 |
| C2 | Speed indexes named before measurement | Migration 001 kept correctness indexes only; 4 speed indexes added in 002 after round 1 measured them; LLD 3.5 "As built" lists them | `reports/03-performance-1.md`, `reports/fixes-perf-1.md` |
| C3 | DESIGN health list missing `done`, `queued` | LLD 6 order used in code; DESIGN 1 now lists all 7 | `src/jobs/job-health.ts` |
| C4 | Compose worker would claim the tests' jobs | Tests use `bulk_test` and start their own API and worker | `reports/build-tests.md` |
| R1 | `npm test` passed a directory, which Node 24 rejects | Script uses the glob `"dist/test/*.test.js"` | `reports/build-worker.md`, `reports/build-tests.md`, `package.json` |
| R2 | `scripts/migrate.ts` found `migrations/` only from `dist/` | Looks in both locations | `reports/build-db.md` 4, `scripts/migrate.ts` |
| R3 | Another workspace's stage in `GET /opportunities` returned `200 []` (build choice) | Returns `404`, as LLD 4.1 says | `reports/fixes-phase3.md` C13 |
| R4 | Healthy new job showed `slow` for its first seconds | Rate based on the first batch commit, judged after 10 s; LLD 6 "As built" | `reports/fixes-phase3.md` L1y, `reports/01-functional-test.md` round 2 |
| R5 | `docker compose restart db` crashed api and worker | Error listeners on every pool and client; `restart: unless-stopped` | `reports/fixes-phase4.md` 1, `reports/02-accuracy.md` round 2 |
| R6 | A progressing job failed after 5 crashes (`attempts_exceeded`) | `attempts` reset by every committed batch and selection; LLD 5.1 step 6 "As built" | `reports/fixes-phase4.md` 2 |
| R7 | `created_to` dropped deals stored with sub-millisecond time | `created_at < $to + 1 ms`; LLD 5.2 "As built" | `reports/fixes-phase4.md` 3 |
| R8 | NUL byte in a deal name returned `500` | `400 VALIDATION_FAILED` | `reports/fixes-phase4.md` 4 |
| R9 | Batch item update became a 3 s nested loop after any earlier job | Single-table update by id | `reports/fixes-perf-1.md` 2 |
| R10 | Item update still depended on `job_items` statistics (stale or missing) | `status NOT IN ('completed','skipped')` and `enable_seqscan` off for that statement only; LLD 5.3 step 6 "As built" | `reports/fixes-perf-2.md` 3 |
| R11 | Item list joined names before paging | Page first, then join | `reports/fixes-perf-1.md` 5 |
| R12 | Proposed `ANALYZE job_items` after selection | Rejected: lock serialises selections; still depends on a sample | `reports/fixes-perf-1.md` 2, `reports/fixes-perf-2.md` 4 |
| R13 | Proposed dropping per-row FK checks (selection, history insert) | Rejected for now: schema change; listed for paged selection at 10× (DESIGN 6, 7) | `reports/fixes-perf-1.md` 6, `reports/fixes-perf-2.md` 4 |
| R14 | Proposed multi-process API | Rejected for this scope: does not change the job's effect on interactive requests; listed in DESIGN 7 | `reports/fixes-perf-2.md` 4 |
| R15 | README said "Implementation has not started"; `BENCHMARKS.md` missing (X01, X02) | README rewritten; `BENCHMARKS.md` added from the final report | `reports/01-functional-test.md`, `reports/05-performance-final.md` |
| R16 | LLD and DESIGN drifted from the code (D1–D4) | LLD "As built" notes and section 10; DESIGN aligned | `reports/06-final-accuracy.md` 7 |
| R17 | Build plan named `reports/db-notes.md` | Written as `reports/build-db.md` | `reports/build-db.md` |
| R18 | Observations not fixed: DB down → `500`; no API timeouts; second worker container may idle | Documented as known limitations (README) and in DESIGN 7 | `reports/02-accuracy.md` round 2, `reports/06-final-accuracy.md` |
