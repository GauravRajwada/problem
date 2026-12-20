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
