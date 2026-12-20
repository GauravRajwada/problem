# Build report — API process

Scope: `src/main.ts`, `src/app.module.ts`, `src/common/*` (except `errors.ts`, unchanged), `src/stages/*`, `src/opportunities/*`, `src/jobs/*`. No domain model or API contract change. No new packages.

## Layout

| File | Job |
|---|---|
| `common/db.service.ts` | One `pg` pool for the API (`API_POOL_SIZE`, application_name `bulk-api`), ended on shutdown |
| `common/workspace.guard.ts` | `X-Workspace-Id` check + in-memory cache `reference_id → id` (found workspaces only) |
| `common/request.ts` | `@WorkspaceId()`, `@UserId()` (with the LLD 4.1 comment), `@IdempotencyKey()` |
| `common/exception.filter.ts` | Global filter: error body `{ error: { code, message, details? } }` |
| `common/validation.ts` | UUID, positive int, money, ISO date, paging, `page()` (reads `limit + 1`) |
| `common/health.controller.ts` | `GET /health` |
| `stages/` | `GET /stages` |
| `opportunities/` | create, list, move; `opportunity-history.ts` writes the history row |
| `jobs/job-filter.ts` | `POST /jobs` body validation, filter rebuild for the response |
| `jobs/job-submit.service.ts` | LLD 4.7 steps 1–5 in one transaction |
| `jobs/jobs.service.ts`, `jobs/job-health.ts` | list, detail, items; health (LLD 6) |

## Decisions the LLD leaves open

1. Every constructor parameter uses an explicit `@Inject(Class)`. `tsx` (esbuild) does not emit decorator metadata, so type-based injection would break under `npx tsx src/main.ts`.
2. Header check order: workspace → user → idempotency key → body. Path id → body.
3. `PUT /opportunities/{id}/stage` with an id that is not a positive integer returns `404 NOT_FOUND`, not `400`.
4. `X-User-Id` must match `^[1-9][0-9]{0,15}$` and be a safe integer. Anything else returns `400 VALIDATION_FAILED`.
5. Workspace header: if it is not a UUID, the API returns `404 WORKSPACE_NOT_FOUND` without querying the database. The value is lower-cased before the cache lookup.
6. Unknown body fields are rejected (`400`) on all three write bodies, not only inside `filter`.
7. Money matches `^(0|[1-9]\d{0,11})(\.\d{1,2})?$`, so it is a string, ≥ 0, has at most 2 decimals and fits `numeric(14,2)`. JSON numbers are rejected. `value_min ≤ value_max` is compared exactly, in cents as a BigInt.
8. Dates must look like `YYYY-MM-DDThh:mm[:ss[.fff]]` and carry `Z` or `±hh:mm`. The code checks that the calendar date is real (V8 accepts `2026-02-30`, so this is checked by hand), that the year is 1000–9999, the offset hours ≤ 14, and the precision is at most ms. The value is normalised to UTC ISO before it is stored.
9. Name: trimmed, 1–200 characters.
10. A workspace with no active stage gets `422 STAGE_INACTIVE` on `POST /opportunities`. The LLD does not cover this case.
11. On `GET /opportunities`, a `stage_id` from another workspace, or one that does not exist, returns `200` with an empty list.
12. `GET /stages` is sorted by `sort_order` (the pipeline order) and has no paging. Every paged list is sorted by `id`, and jobs by `id DESC`.
13. Paging: `page_no` is capped so the offset stays a safe integer. A repeated query parameter (`?limit=1&limit=2`) returns `400`.
14. `POST /jobs`: the stage checks (422) run before the idempotency logic. So if a seed or test deactivated the target stage, replaying an old key would return `422` instead of `200`. No API changes stages.
15. `POST /jobs` sets `jobs.updated_by` to the submitting user at create time (`null` = worker), and `job_history.created_by` to the same user.
16. If step 5 (re-insert) conflicts a second time with no matching job, the API returns `500` and logs the error. This has not been seen in tests.
17. Health rate window (LLD 6): the API only looks at `job_history` rows whose status is `in_progress`. Rows from the queued phase do not count, because a job that waited 5 minutes would otherwise show a falsely low rate. The base row is the newest such row that is at least `RATE_WINDOW_SEC` old. If there is none, it is the oldest `in_progress` row. If there is no base row, or 0 seconds have passed since it, the job shows `progressing`. The age used for "stuck" and the rate both come from the database's `now()`, not the API clock.
18. The `pg_locks` query matches LLD 6, except that the parameter is cast with `$1::bigint` so the query is typed.
19. Errors:
    - Malformed JSON: Nest 12 wraps the body-parser error in `BadRequestException` with `cause.type = 'entity.parse.failed'`. The API returns `400 VALIDATION_FAILED "malformed JSON body"`.
    - Other 4xx errors that are not `ApiError` return `VALIDATION_FAILED` with the same status, or `NOT_FOUND` for a 404.
    - Anything else returns `500 INTERNAL_ERROR "internal error"`, and the stack trace goes to the log.
20. `GET /health` returns `200 {"status":"ok"}` after `SELECT 1`. If the database is down it returns `503`, code `INTERNAL_ERROR`.

## Verification (real HTTP, port 3101, DB `bulk_api`; key raw output)

Setup: migration 001 applied to `bulk_api`. Workspace A has stages 1 (Archived, inactive), 2, 3 and 4; workspace B has stages 5 and 6. All were inserted with SQL. Command: `DATABASE_URL=postgres://postgres:postgres@localhost:55432/bulk_api PORT=3101 npx tsx src/main.ts`.

```
GET /stages (no header)              -> 400 MISSING_WORKSPACE_HEADER
GET /stages X-Workspace-Id: nope     -> 404 WORKSPACE_NOT_FOUND   (unknown uuid: same)
POST /opportunities no X-User-Id     -> 400 MISSING_USER_HEADER;  "abc" / "0" -> 400 VALIDATION_FAILED
POST /opportunities {"name":"Acme renewal","value":"50000"} -> 201 {"id":1,...,"value":"50000.00","stage_id":2,"stage_name":"New Lead","status":"open","created_by":42,"updated_by":42,"created_at":"2026-12-20T11:48:33.897Z",...}
value "1.234" | 50 | "-1" | "9999999999999", name "  " -> 400 VALIDATION_FAILED
body '{"name":"x"' -> 400 {"error":{"code":"VALIDATION_FAILED","message":"malformed JSON body"}};  '[1]' -> 400
GET /nope -> 404 NOT_FOUND
GET /opportunities?stage_id=2&limit=2 -> 200 ... "pagination":{"page_no":1,"limit":2,"has_next":true,"has_previous":false}
  page_no=3 -> 1 item, has_next false; page_no=4 -> "items":[] has_next false
  no stage_id / limit=201 / page_no=0 / limit twice -> 400
PUT /opportunities/1/stage {"stage_id":3} -> 200 stage 3 "Contacted", updated_by 43; repeat -> 200, no history row
  stage 1 (inactive) -> 422 STAGE_INACTIVE; stage 5 (ws B) -> 422 STAGE_NOT_IN_WORKSPACE; "3" -> 400
  deal 6 (ws B) / "abc" / 999 -> 404 NOT_FOUND
opportunity_history: 6 create rows + 1 move row (1,3,open,null,43)
```

`POST /jobs`:

```
no key -> 400 MISSING_IDEMPOTENCY_KEY; key "nope" -> 400 VALIDATION_FAILED
{} / filter {} / filter.foo / no target / bad status / "1.001" / min>max / no offset / 2026-02-30 /
  from>to / filter.stage_id = target / filter null / extra top-level field          -> 400 VALIDATION_FAILED
filter.stage_id 5 (ws B) / target 5 -> 422 STAGE_NOT_IN_WORKSPACE; target 1 -> 422 STAGE_INACTIVE
filter.stage_id 1 (inactive) target 4 -> 202
K1 {"stage_id":2,"value_min":"1000","created_from":"2026-01-01T05:30:00+05:30"},3 -> 202 7a59e957-...
K1 same body                                       -> 200 7a59e957-...
K1 "1000.00" + "2026-01-01T00:00:00.000Z"          -> 200 7a59e957-...
K1 value_min "1000.01" / target 4                  -> 422 IDEMPOTENCY_KEY_REUSED
K2 (new key) same filter, fields reordered, "1000.0" -> 200 7a59e957-...  (key K2 not stored)
K1 in workspace B                                  -> 202 (new job; keys are per workspace)
after job 7a59e957 set completed by SQL, new key same filter -> 202 605a1019-... (new job)
10 concurrent, same key:            1x 202 + 9x 200, all reference_id 78134b43-...; 1 row in jobs
10 concurrent, 10 keys, same filter: 1x 202 + 9x 200, all c544c9f0-...; 1 row in jobs
API log: 0 ERROR lines.  LISTEN jobs: notifications only for new jobs (payloads "9", "20")
```

Reads and health. Job states were set with SQL; the advisory lock was held from another psql session with `pg_advisory_lock(20)`:

```
GET /jobs?limit=2 -> newest first, no filter/health keys, has_next true; page_no=3 -> has_previous true
GET /jobs/{completed} -> "health":"done","filter":{"stage_id":2,"value_min":"1000.00","created_from":"2026-01-01T00:00:00.000Z"}
created -> queued; failed (ws B, via B) -> failed with remark; ws-B job via A / "not-a-uuid" -> 404 NOT_FOUND
in_progress, no lock -> waiting_for_worker
pg_locks: advisory | classid 0 | objid 20 | objsubid 1 | granted t
lock, updated_at 90 s ago                         -> stuck
lock, 2 processed vs row 60 s old (0.03/s)         -> slow
lock, 15000 processed vs row 60 s old (250/s)      -> progressing
lock, only row is 10 s old (fallback), 15000       -> progressing; 1000 (100/s) -> slow
GET /jobs/{ref}/items?limit=3 -> opportunity_name, from_stage_name, remark "stage_changed: expected 2, found 3"; has_next true
  ?status=skipped -> 1 item; ?status=failed -> 400; from workspace B -> 404
SIGTERM: process exited; bulk-api connections in pg_stat_activity 1 -> 0
```

`npx tsc --noEmit -p .` printed nothing, so it is clean for the whole tree at the time of the run.

## Open issues

- The bulk_api database was migrated by hand: `001_init.sql` + a `schema_migrations` row, applied through psql. At that time `scripts/migrate.ts` resolved `migrations/` only from `dist/`. The coordinator says that is now fixed. I did not re-run it.
- No automated tests come from this stream. The checks above were manual curl runs, so the test stream should cover LLD 8.
- No test reached the step 5 re-insert path, which needs a job to finish between step 1 and step 4.
- Jobs with health `slow` are reported per LLD 6. Right after selection, the fallback row is about 0 s old, so a job may show `slow` for its first moment before the first batch commits.
- `GET /health` has no DB timeout. If the database hangs without refusing connections, the request hangs too, until the docker healthcheck's own timeout.
- No speed indexes (LLD 3.5). Job reads and the active-filter lookup scan without them.
