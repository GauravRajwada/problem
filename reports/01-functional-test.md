# 01 — Functional end-to-end test

Independent QA run of the submitted take-home against `problem.pdf` and `LLD.md` section 4 (API contract). Builder notes in `reports/` were not read.

**Result: 190 checks, 186 PASS, 4 FAIL.** The bulk job itself passed every correctness check: idempotency, the 50,000 cap, all filter fields, concurrent manual edits, SIGKILL and resume, two worker containers, and the data invariants. The 4 failures are one small API contract gap, one misleading health signal and two documentation gaps.

## Environment

| Item | Value |
|---|---|
| Date | 2026-12-20 |
| Host | Apple M3 Pro, 11 cores, 18 GiB RAM (`sysctl`) |
| Docker | Docker Desktop, engine 29.10.2, Compose v5.8.1; Docker VM 11 CPUs, 7.7 GiB |
| Stack | `postgres:16-alpine`, image `bulk-stage-move:local`, Node v24 in container; default settings from `docker-compose.yml` (BATCH_SIZE 500, BULK_ROWS_PER_SEC 2000, WORKER_SLOTS 4, MAX_JOB_ITEMS 50000) |
| Repo | HEAD `7d5b668`, working tree clean before and after (`git status --short` empty) |
| QA scripts | `/Users/gaurav/.claude/jobs/5ea64245/tmp/qa1/` (`api.mjs`, `bulk.mjs`, `health.mjs`, `health2.mjs`, `large.mjs`, `multi.mjs`, raw `results.jsonl`) |
| Workspaces (from `docker compose -p bsmqa logs seed`) | Main `4d48746a-…-542c8914d2e5` (20,000), Small 1 `65d2c977-…` (2,000), Small 2 `596f6fa9-…` (2,750), Small 3 `d74428ff-…` (3,500), Small 4 `7df78245-…` (4,250), Small 5 `58cbe351-…` (5,000); after the large seed, Large `71a4de0e-d30d-4295-9fcf-b0bde5b89497` (500,000) |

## Bring-up and test suite

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| S01 | `docker compose -p bsmqa up -d --build` brings up db, migrate, seed, api, worker, test | all start; api healthy | all started in 7.2 s (image layers cached); api `Up (healthy)`; migrate/seed `Exited (0)` | PASS |
| S02 | `test` container exit code and summary | exit 0, no failures | `exit=0`; `ℹ tests 16 ℹ pass 16 ℹ fail 0 … duration_ms 15821`; `killed at total_items_completed=1800 of 3000` | PASS |
| S03 | Rerun after all checks: `docker compose -p bsmqa run --rm test` | exit 0 | `exit=0`; `ℹ tests 16 ℹ pass 16 ℹ fail 0` (duration 17,593 ms) | PASS |

## Main numbers

| Measure | Value | Source |
|---|---|---|
| Large seed | 500,000 deals in 8,014 ms | `docker compose -p bsmqa run --rm seed --size large` output |
| 50k bulk move (L1) | 49,950 items, wall-clock 29.04 s (`jobs.created_at` → final `updated_at`) = 1,720 items/s; selection saved 0.01 s after submit | SQL on `jobs` / `job_history` |
| Kill and resume (L2) | 49,900 items; SIGKILL at 30,500 (61 %); 8 s down; total wall-clock 34.32 s; done ~10.2 s after `up -d worker` | `large.mjs` |
| Interactive `GET /opportunities` latency, idle | large ws p50 5.9 / p95 7.1 / p99 8.0 ms (n=1693); small ws 1 p50 10.7 / p95 11.7 / p99 12.5 ms (n=929) | one sequential client per workspace |
| Same, during the 50k move | large ws p50 5.9 / p95 7.2 / p99 8.1 ms (n=4898); small ws 1 p50 10.5 / p95 11.4 / p99 12.3 ms (n=2757); 0 errors | same probe |

These are light probes from one client per workspace, not a load test.

## Dataset checks (step 4)

SQL: `select w.name, count(o.*), (select count(*) from stages …), min(created_at), max(created_at) … group by workspace`

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| T01 | Large workspace size | 500,000 | 500,000 | PASS |
| T02 | 12 stages, uneven | 12, uneven | 12 stages: New Lead 109,556 (21.91 %), Contacted 84,621, Qualified 65,010, Discovery 50,295, … Verbal Commit 10,051 (2.01 %), On Hold 10,051 | PASS |
| T03 | Spread ~18 months | ~18 months | 2025-06-20 → 2026-12-20 = 18.0 months; per quarter about 83k | PASS |
| T04 | 5 small workspaces, a few thousand each | 5 × few thousand | 2,000 / 2,750 / 3,500 / 4,250 / 5,000, each 12 stages over 18 months. The small seed's 20,000-deal Main workspace stays as well | PASS |
| T05 | Other fields varied | — | status open 409,179 / won 39,001 / lost 34,138 / abandoned 17,682; 50 owners; value 500.01–499,990.33; 500,000 create history rows | PASS |

## Global data invariants (after all runs)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| N01 | Every completed job: completed + skipped = total_items, no pending items, job_items count = total_items | 0 bad | 26 completed jobs: bad_sum 0, pending 0, items_mismatch 0; 1 failed job (cap) | PASS |
| N02 | `opportunity_history` rows per job = `total_items_completed` | 0 mismatch | 0 | PASS |
| N03 | Every deal's current stage = the stage in its newest history row; every deal has a history row | 0, 0 | 0 mismatches over 540,002 deals; 0 deals without history | PASS |
| N04 | Every job's status and counters = its newest `job_history` row | 0 | 0 | PASS |

## Endpoint and flow checks

Each row was produced by a script in the QA folder. "Actual" is the script's raw output.

### Health and headers

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| A01 | GET /health | 200 | 200 {"status":"ok"} | PASS |
| A02 | GET /stages without X-Workspace-Id | 400 MISSING_WORKSPACE_HEADER | 400 MISSING_WORKSPACE_HEADER | PASS |
| A03 | GET /stages unknown workspace uuid | 404 WORKSPACE_NOT_FOUND | 404 WORKSPACE_NOT_FOUND | PASS |
| A04 | GET /stages non-uuid X-Workspace-Id | 404 WORKSPACE_NOT_FOUND (LLD: unknown -> 404) or 400 | 404 WORKSPACE_NOT_FOUND | PASS |
| A05 | GET /stages shape {items:[{id,name,sort_order,is_active}]} ordered by sort_order, 12 stages | keys match, 12, sorted | 200 keys=items item=id,is_active,name,sort_order n=12 | PASS |

### POST /opportunities

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| B01 | POST /opportunities -> 201 deal shape, first active stage, status open, created_by=updated_by=X-User-Id | 201, 10 keys, stage_id=13 | 201 keys_ok=true stage=13/New Lead status=open cb=42 ub=42 value=50000.00 | PASS |
| B02 | create writes one opportunity_history row (job_id null) | 1\|13\|null | 1\|13\|null | PASS |
| B03 | POST /opportunities without X-User-Id | 400 MISSING_USER_HEADER | 400 MISSING_USER_HEADER | PASS |
| B04 | POST /opportunities value "abc" | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B05 | POST /opportunities value 3 decimals | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B06 | POST /opportunities negative value | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B07 | POST /opportunities value as number | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B08 | POST /opportunities missing name | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B09 | POST /opportunities unknown field stage_id | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B10 | POST /opportunities malformed JSON | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| B11 | POST /opportunities X-User-Id not an integer | 400 | 400 VALIDATION_FAILED | PASS |
| B12 | POST /opportunities value "1" accepted and returned as "1.00" | 201 "1.00" | 201 1.00 | PASS |

### GET /opportunities

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| C01 | GET /opportunities without stage_id | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| C02 | GET /opportunities default page: limit 50, page_no 1, has_previous false, sorted by id, all in stage, deal shape | 200 pagination {1,50,true,false} | 200 pag={"page_no":1,"limit":50,"has_next":true,"has_previous":false} n=50 | PASS |
| C03 | walk all 7 pages (limit 37) of stage 15: ids equal DB, has_next false only on last, has_previous false only on first | 235 ids, flags ok | 235 ids, equal=true, flags_ok=true | PASS |
| C04 | page past end | items [] has_next false has_previous true | 200 items=0 {"page_no":8,"limit":37,"has_next":false,"has_previous":true} | PASS |
| C05 | very large page_no | 200 items [] (or 400) | 200 0 | PASS |
| C06 | GET /opportunities limit above max 200 | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| C07 | GET /opportunities limit 0 | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| C08 | GET /opportunities page_no 0 | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| C09 | GET /opportunities limit not int | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| C10 | GET /opportunities stage_id not int | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| C11 | limit=200 accepted | 200, limit 200 | 200 200 | PASS |
| C12 | GET /opportunities with another workspace's stage_id | no other-workspace data leaks (404 per "Other workspace data always 404", or empty list) | 200 items=0 | PASS |
| C13 | GET /opportunities with another workspace's stage_id returns 404 (LLD 4.1 "Other workspace's data: Always 404") | 404 | 200 | **FAIL** |

### PUT /opportunities/{id}/stage

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| D01 | PUT stage move -> 200 deal shape, stage updated, updated_by=7, history row (job_id null) | 200 stage=16 ub=7; history 2\|16\|7\|null | 200 stage=16/Discovery ub=7 keys_ok=true; history 2\|16\|7\|null | PASS |
| D02 | PUT same stage is a no-op: 200, no history, updated_at/updated_by unchanged | 200 ub=7 history=2 | 200 ub=7 same_updated_at=true history=2 | PASS |
| D03 | PUT another workspace's deal | 404 NOT_FOUND | 404 NOT_FOUND | PASS |
| D04 | PUT unknown deal id | 404 NOT_FOUND | 404 NOT_FOUND | PASS |
| D05 | PUT to another workspace's stage | 422 STAGE_NOT_IN_WORKSPACE | 422 STAGE_NOT_IN_WORKSPACE | PASS |
| D06 | PUT to non-existent stage id | 422 STAGE_NOT_IN_WORKSPACE (or 400) | 422 STAGE_NOT_IN_WORKSPACE | PASS |
| D07 | PUT to inactive stage | 422 STAGE_INACTIVE | 422 STAGE_INACTIVE | PASS |
| D08 | GET /stages shows inactive stage with is_active false | is_active=false | false | PASS |
| D09 | PUT without X-User-Id | 400 MISSING_USER_HEADER | 400 MISSING_USER_HEADER | PASS |
| D10 | PUT stage_id as string | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| D11 | PUT non-numeric deal id | 400 VALIDATION_FAILED or 404 | 404 NOT_FOUND | PASS |
| D12 | PUT missing stage_id | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |

### POST /jobs

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| E01 | POST /jobs new -> 202 {reference_id, status:"created"} | 202 keys reference_id,status | 202 {"reference_id":"28fa228b-46e7-4448-886c-831c36caa24a","status":"created"} | PASS |
| E02 | POST /jobs same key + same body -> 200 same reference_id | 200 28fa228b-46e7-4448-886c-831c36caa24a | 200 28fa228b-46e7-4448-886c-831c36caa24a | PASS |
| E03 | same key, "1000" vs "1000.00" -> 200 same job | 200 28fa228b-46e7-4448-886c-831c36caa24a | 200 28fa228b-46e7-4448-886c-831c36caa24a | PASS |
| E04 | same key, different body | 422 IDEMPOTENCY_KEY_REUSED | 422 IDEMPOTENCY_KEY_REUSED | PASS |
| E05 | new key, same filter+target while first job active -> 200 same job | 200 28fa228b-46e7-4448-886c-831c36caa24a | 200 28fa228b-46e7-4448-886c-831c36caa24a | PASS |
| E06 | 10 concurrent POST /jobs same key -> one job, 1x202 + 9x200, no 500 | 1 ref, statuses 202x1 200x9 | 1 ref, statuses 200,200,200,200,200,200,200,200,200,202 | PASS |
| E07 | POST /jobs without Idempotency-Key | 400 MISSING_IDEMPOTENCY_KEY | 400 MISSING_IDEMPOTENCY_KEY | PASS |
| E08 | POST /jobs non-UUID Idempotency-Key | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E09 | POST /jobs without X-User-Id | 400 MISSING_USER_HEADER | 400 MISSING_USER_HEADER | PASS |
| E10 | POST /jobs empty filter | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E11 | POST /jobs missing filter | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E12 | POST /jobs unknown filter field | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E13 | POST /jobs money 3 decimals | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E14 | POST /jobs money as number | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E15 | POST /jobs value_min > value_max | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E16 | POST /jobs created_from > created_to | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E17 | POST /jobs date without offset | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E18 | POST /jobs impossible date | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E19 | POST /jobs invalid status | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E20 | POST /jobs filter.stage_id == target_stage_id | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E21 | POST /jobs missing target_stage_id | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E22 | POST /jobs unknown top-level field | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E23 | POST /jobs created_by not integer | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| E24 | value_min > value_max error body matches LLD example (details[].field = "filter.value_min") | details field filter.value_min | {"error":{"code":"VALIDATION_FAILED","message":"value_min must be less than or equal to value_max","details":[{"field":"filter.value_min","issue":"greater than value_max"}]}} | PASS |
| E25 | POST /jobs target stage of another workspace | 422 STAGE_NOT_IN_WORKSPACE | 422 STAGE_NOT_IN_WORKSPACE | PASS |
| E26 | POST /jobs filter.stage_id of another workspace | 422 STAGE_NOT_IN_WORKSPACE | 422 STAGE_NOT_IN_WORKSPACE | PASS |
| E27 | POST /jobs target stage inactive | 422 STAGE_INACTIVE | 422 STAGE_INACTIVE | PASS |
| E28 | POST /jobs with offset dates and 1-decimal money accepted | 202 | 202 | PASS |
| E29 | same Idempotency-Key in another workspace makes its own job (key scoped by workspace) | 202, ref != 28fa228b-46e7-4448-886c-831c36caa24a | 202 4ec651c3-53c1-41be-bb4b-d281d57c2d2d | PASS |
| E30 | same filter+target after first job completed, new key -> 202 new job | 202 != 28fa228b-46e7-4448-886c-831c36caa24a | 202 647e0e74-a845-40a6-88df-549532a3c5ca | PASS |
| E31 | repeat job selects 0 (moved deals already in target) and completes with total_items 0 | completed total 0 | completed total=0 | PASS |
| E32 | original key replayed after job finished -> 200 same job (not a new job) | 200 28fa228b-46e7-4448-886c-831c36caa24a | 200 28fa228b-46e7-4448-886c-831c36caa24a status=completed | PASS |
| E33 | POST /jobs non-existent target stage | 422 STAGE_NOT_IN_WORKSPACE (or 400) | 422 STAGE_NOT_IN_WORKSPACE | PASS |

### GET /jobs/{id} and items access

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| F01 | GET /jobs/{id} job shape (14 keys), status created, health queued, total_items null | keys ok, created/queued | 200 keys=created_at,created_by,filter,health,reference_id,remark,status,target_stage_id,target_stage_name,total_items,total_items_completed,total_items_skipped,updated_at,updated_by status=created health=queued total=null | PASS |
| F02 | filter echo lists only sent fields, money as "1000.00" | {"stage_id":13,"value_min":"1000.00"} | {"stage_id":13,"value_min":"1000.00"} | PASS |
| F03 | filter echo: dates in ISO UTC, value_max "90000.50" | created_from 2025-06-01T00:00:00.000Z, created_to 2026-06-01T00:00:00.000Z, value_max 90000.50 | {"stage_id":13,"value_max":"90000.50","created_from":"2025-06-01T00:00:00.000Z","created_to":"2026-06-01T00:00:00.000Z"} | PASS |
| F04 | GET /jobs/{unknown uuid} | 404 NOT_FOUND | 404 NOT_FOUND | PASS |
| F05 | GET /jobs/{id} of another workspace | 404 NOT_FOUND | 404 NOT_FOUND | PASS |
| F06 | GET /jobs/{non-uuid} | 400 VALIDATION_FAILED or 404 NOT_FOUND | 404 NOT_FOUND | PASS |
| F07 | GET /jobs/{id}/items of another workspace | 404 NOT_FOUND | 404 NOT_FOUND | PASS |
| F08 | GET items of a queued job (no selection yet) | 200 items [] | 200 0 | PASS |

### GET /jobs

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| G01 | GET /jobs newest first, list shape (no filter/health), pagination | first 2 = dc103c47-82f7-4b2b-9893-2d80ece98721,5d1a6d41-e38a-45f3-9112-b3b7109273cd; has_next true | 200 dc103c47-82f7-4b2b-9893-2d80ece98721,5d1a6d41-e38a-45f3-9112-b3b7109273cd keys_ok=true {"page_no":1,"limit":2,"has_next":true,"has_previous":false} | PASS |
| G02 | GET /jobs page past end | items [] has_next false | 200 0 {"page_no":50,"limit":2,"has_next":false,"has_previous":true} | PASS |
| G03 | GET /jobs is workspace scoped | W2 sees only its 1 job | 1 | PASS |

### Job progress

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| H01 | job runs to completion after worker start; health done | completed/done | completed/done; seen created/queued completed/done | PASS |
| H02 | counters add up when completed | completed+skipped = total | 414+0 vs 414 | PASS |
| H03 | completed job: updated_by null (worker) | null | null | PASS |

### GET /jobs/{id}/items

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| I01 | items?status=completed: only completed, item shape, remark null | 200 items | 200 n=200 keys_ok=true all_completed=true | PASS |
| I02 | items?status=pending on completed job | [] | 200 0 | PASS |
| I03 | items?status=bogus | 400 VALIDATION_FAILED | 400 VALIDATION_FAILED | PASS |
| I04 | items paging: walk 17 pages, ids sorted by id equal DB, flags | 414 ids | 414 equal=true flags_ok=true | PASS |
| I05 | items page past end | [] has_next false | 0 {"page_no":18,"limit":25,"has_next":false,"has_previous":true} | PASS |

### Bulk flow, Main workspace (20,000 deals)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| J1a | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): job completes | completed/done | completed/done total=8595 completed=8595 skipped=0 wall=5.35s healths=[created/queued in_progress/slow in_progress/progressing completed/done] | PASS |
| J1b | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 8595 ids | 8595 ids, equal=true | PASS |
| J1c | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): counters add up (completed+skipped=total_items) and match job_items | 8595 | 8595+0; items completed=8595 skipped=0 pending=0 | PASS |
| J1d | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): every completed item's deal now in target 3 | 0 not in target | 0 not in target | PASS |
| J1e | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): exactly one opportunity_history row per moved deal for this job | 8595\|8595\|0, set == completed items | 8595\|8595\|0, set_equal=true | PASS |
| J1f | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): no deal outside the selection changed stage | 0 | 0 | PASS |
| J1g | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): no deal status changed by the bulk move (20001 deals compared) | 0 | 0 | PASS |
| J1h | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| J1i | filter status=open,value 1000..60000 -> 3 (worker stopped; matching deal created after submit, before selection): deal created after submit (matches filter) is not selected or moved | not in items, still stage 1 | in_items=false stage=1 | PASS |
| J2a | filter created_by=8 -> 10: job completes | completed/done | completed/done total=365 completed=365 skipped=0 wall=0.04s healths=[completed/done] | PASS |
| J2b | filter created_by=8 -> 10: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 365 ids | 365 ids, equal=true | PASS |
| J2c | filter created_by=8 -> 10: counters add up (completed+skipped=total_items) and match job_items | 365 | 365+0; items completed=365 skipped=0 pending=0 | PASS |
| J2d | filter created_by=8 -> 10: every completed item's deal now in target 10 | 0 not in target | 0 not in target | PASS |
| J2e | filter created_by=8 -> 10: exactly one opportunity_history row per moved deal for this job | 365\|365\|0, set == completed items | 365\|365\|0, set_equal=true | PASS |
| J2f | filter created_by=8 -> 10: no deal outside the selection changed stage | 0 | 0 | PASS |
| J2g | filter created_by=8 -> 10: no deal status changed by the bulk move (20002 deals compared) | 0 | 0 | PASS |
| J2h | filter created_by=8 -> 10: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| J3a | filter status=won -> 7: job completes | completed/done | completed/done total=1611 completed=1611 skipped=0 wall=0.29s healths=[in_progress/progressing completed/done] | PASS |
| J3b | filter status=won -> 7: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 1611 ids | 1611 ids, equal=true | PASS |
| J3c | filter status=won -> 7: counters add up (completed+skipped=total_items) and match job_items | 1611 | 1611+0; items completed=1611 skipped=0 pending=0 | PASS |
| J3d | filter status=won -> 7: every completed item's deal now in target 7 | 0 not in target | 0 not in target | PASS |
| J3e | filter status=won -> 7: exactly one opportunity_history row per moved deal for this job | 1611\|1611\|0, set == completed items | 1611\|1611\|0, set_equal=true | PASS |
| J3f | filter status=won -> 7: no deal outside the selection changed stage | 0 | 0 | PASS |
| J3g | filter status=won -> 7: no deal status changed by the bulk move (20002 deals compared) | 0 | 0 | PASS |
| J3h | filter status=won -> 7: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| J4a | filter value 200000.00..300000.50 -> 5: job completes | completed/done | completed/done total=1147 completed=1147 skipped=0 wall=0.16s healths=[in_progress/progressing completed/done] | PASS |
| J4b | filter value 200000.00..300000.50 -> 5: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 1147 ids | 1147 ids, equal=true | PASS |
| J4c | filter value 200000.00..300000.50 -> 5: counters add up (completed+skipped=total_items) and match job_items | 1147 | 1147+0; items completed=1147 skipped=0 pending=0 | PASS |
| J4d | filter value 200000.00..300000.50 -> 5: every completed item's deal now in target 5 | 0 not in target | 0 not in target | PASS |
| J4e | filter value 200000.00..300000.50 -> 5: exactly one opportunity_history row per moved deal for this job | 1147\|1147\|0, set == completed items | 1147\|1147\|0, set_equal=true | PASS |
| J4f | filter value 200000.00..300000.50 -> 5: no deal outside the selection changed stage | 0 | 0 | PASS |
| J4g | filter value 200000.00..300000.50 -> 5: no deal status changed by the bulk move (20002 deals compared) | 0 | 0 | PASS |
| J4h | filter value 200000.00..300000.50 -> 5: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| J5a | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: job completes | completed/done | completed/done total=3293 completed=3293 skipped=0 wall=1.07s healths=[in_progress/slow in_progress/progressing completed/done] | PASS |
| J5b | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 3293 ids | 3293 ids, equal=true | PASS |
| J5c | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: counters add up (completed+skipped=total_items) and match job_items | 3293 | 3293+0; items completed=3293 skipped=0 pending=0 | PASS |
| J5d | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: every completed item's deal now in target 1 | 0 not in target | 0 not in target | PASS |
| J5e | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: exactly one opportunity_history row per moved deal for this job | 3293\|3293\|0, set == completed items | 3293\|3293\|0, set_equal=true | PASS |
| J5f | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: no deal outside the selection changed stage | 0 | 0 | PASS |
| J5g | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: no deal status changed by the bulk move (20002 deals compared) | 0 | 0 | PASS |
| J5h | filter created 2026-01-01..2026-03-31 (+05:30 offset) -> 1: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| J6a | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: job completes | completed/done | completed/done total=7376 completed=7356 skipped=20 wall=3.35s healths=[in_progress/slow in_progress/progressing completed/done] | PASS |
| J6b | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 7376 ids | 7376 ids, equal=true | PASS |
| J6c | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: counters add up (completed+skipped=total_items) and match job_items | 7376 | 7356+20; items completed=7356 skipped=20 pending=0 | PASS |
| J6d | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: every completed item's deal now in target 12 | 0 not in target | 0 not in target | PASS |
| J6e | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: exactly one opportunity_history row per moved deal for this job | 7356\|7356\|0, set == completed items | 7356\|7356\|0, set_equal=true | PASS |
| J6f | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: no deal outside the selection changed stage | 0 | 0 | PASS |
| J6g | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: no deal status changed by the bulk move (20002 deals compared) | 0 | 0 | PASS |
| J6h | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=20 | PASS |
| J6j | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: 10 deals moved by hand to another stage during the run -> skipped "stage_changed: expected X, found 8", person's stage kept | 10 skipped, stage kept | PUT statuses 200; pending at edit=7376; 37503:skipped:stage_changed: expected 3, found 8:now8 ; 20000:skipped:stage_changed: expected 3, found 8:now8 ... | PASS |
| J6k | combination stage=3,status=open,value<=300000,created>=2025-08-01 -> 12, with 20 concurrent manual edits: 10 deals moved by hand INTO the target during the run -> skipped already_in_target; no job history row for any edited deal | 10 skipped, 0 job history rows | skipped:already_in_target ; skipped:already_in_target ...; job history rows for edited=0 | PASS |

### Health states

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| K03 | job resumes after worker restart and completes; counters add up | completed, sum=total | completed/done 2820+0=2820; last worker log on stop: {"ts":"2026-12-20T12:09:34.323Z","event":"worker_stopped"} | PASS |
| K04 | health=stuck when worker holds the job lock but cannot commit for > STUCK_AFTER_SEC (a person holds a row lock 85 s) | stuck appears after ~60 s, then job completes when lock released | stuck polls=12 first=60s:in_progress/stuck:0; final 85s:completed/done:3418; healths=created/queued,in_progress/slow,in_progress/stuck,completed/done | PASS |
| K05 | after the lock wait, counters add up and the locked deal handled | completed+skipped=total | 3418+0=3418; deal 28251 stage=60 | PASS |
| K11 | health=slow when worker throttled to 50 rows/s (BULK_ROWS_PER_SEC=50, BATCH_SIZE=50; threshold 200/s) | slow on (nearly) every poll after start, counters rising | slow on 19/20 polls; timeline queued:0 slow:250 slow:550 slow:800 | PASS |
| K12 | health=waiting_for_worker after worker stopped (SIGTERM), counters frozen at committed value | in_progress/waiting_for_worker, counters equal DB | in_progress/waiting_for_worker processed 1050->1050; db=1050 | PASS |
| K13 | job resumes after worker restart and completes; counters add up | completed, sum=total | completed/done 4007+0=4007; last worker log on stop: {"ts":"2026-12-20T12:11:40.786Z","event":"worker_stopped"} | PASS |

### Large dataset: cap, 50k move, kill and resume

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| L01 | Filter matching 50,295 deals (> MAX_JOB_ITEMS) -> job failed, remark "too_many_matches: more than 50000", health failed, nothing selected or moved | failed/failed, too_many_matches: more than 50000, items 0, history 0 | failed/failed remark="too_many_matches: more than 50000" total_items=null items\|history=0\|0 | PASS |
| L1a | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: job completes | completed/done | completed/done total=49950 completed=49950 skipped=0 wall=29.04s healths=[created/queued in_progress/slow in_progress/progressing completed/done] | PASS |
| L1b | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 49950 ids | 49950 ids, equal=true | PASS |
| L1c | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: counters add up (completed+skipped=total_items) and match job_items | 49950 | 49950+0; items completed=49950 skipped=0 pending=0 | PASS |
| L1d | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: every completed item's deal now in target 77 | 0 not in target | 0 not in target | PASS |
| L1e | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: exactly one opportunity_history row per moved deal for this job | 49950\|49950\|0, set == completed items | 49950\|49950\|0, set_equal=true | PASS |
| L1f | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: no deal outside the selection changed stage | 0 | 0 | PASS |
| L1g | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: no deal status changed by the bulk move (500000 deals compared) | 0 | 0 | PASS |
| L1h | Large ws: stage New Lead AND value<=11669.24 (~50k) -> Demo Scheduled: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| L1x | Large ws ~50k move: total wall-clock (jobs.created_at -> final updated_at) and throughput | completes; BULK_ROWS_PER_SEC=2000 cap => >= 25 s | total_items=49950 wall=29.04s => 1720 items/s; submit->selection saved \| selection->done (s) = 0.01\|29.03 | PASS |
| L1y | Large ws ~50k move: health over time | progressing while running at ~2000/s (slow only if rate < 200/s) | 1s:queued:0 4s:slow:500 7s:progressing:4500 10s:progressing:10500 13s:progressing:16500 16s:progressing:22500 19s:progressing:28500 22s:progressing:34500 25s:progressing:40500 28s:progressing:46500 ; slow ticks=5 [2s:slow:0 3s:slow:0 4s:slow:500 5s:slow:500 6s:slow:500] | **FAIL** |
| L1z | Interactive GET /opportunities latency during the 50k run (sequential client per workspace) | no errors; recorded | idle baseline: same n=1693 p50=5.9 p95=7.1 p99=8.0 ms; other n=929 p50=10.7 p95=11.7 p99=12.5 ms \|\| during job: same(large ws) n=4898 p50=5.9 p95=7.2 p99=8.1 ms; other(small ws 1) n=2757 p50=10.5 p95=11.4 p99=12.3 ms; errors=0 | PASS |
| L2a | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: job completes | completed/done | completed/done total=49900 completed=49900 skipped=0 wall=34.32s healths=[created/queued in_progress/progressing completed/done] | PASS |
| L2b | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: selected set == SQL filter evaluated just before submit (filter AND stage<>target) | 49900 ids | 49900 ids, equal=true | PASS |
| L2c | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: counters add up (completed+skipped=total_items) and match job_items | 49900 | 49900+0; items completed=49900 skipped=0 pending=0 | PASS |
| L2d | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: every completed item's deal now in target 79 | 0 not in target | 0 not in target | PASS |
| L2e | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: exactly one opportunity_history row per moved deal for this job | 49900\|49900\|0, set == completed items | 49900\|49900\|0, set_equal=true | PASS |
| L2f | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: no deal outside the selection changed stage | 0 | 0 | PASS |
| L2g | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: no deal status changed by the bulk move (500000 deals compared) | 0 | 0 | PASS |
| L2h | Large ws: stage Qualified AND value<=98346.33 (~50k) -> Negotiation, SIGKILL worker at ~60%: every skipped item has a valid remark; completed remark null | 0 bad | 0 bad skipped; completed with remark=0; skipped=0 | PASS |
| L2x | After SIGKILL: GET /jobs/{id} shows in_progress, health waiting_for_worker, counters frozen and equal to committed DB state (items done == completed+skipped, history rows == completed) | in_progress/waiting_for_worker; counters == DB; frozen | killed at 30500/49900; samples: in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 ; in_progress/waiting_for_worker c=30500 s=0 db_done\|hist=30500\|30500 | PASS |
| L2y | Kill and resume: time to completion | completes after restart | job wall-clock (created->done) 34.32s incl. 8 s down; restart -> observed done ~10.2s (poll 300 ms) | PASS |
| L2z | After resume: jobs.attempts reset to 0 on clean end | 0 | 0 | PASS |

### Two workers, queueing

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| M01 | Two worker containers (--scale worker=2): second job in same workspace waits (queued) until first completes; job in other workspace runs in parallel | B queued while A runs; B starts after A done; C overlaps A | API polling: B created/queued while A in_progress=true; B selection only after A completed=true. Cross-workspace overlap proven from DB (API poll at 300 ms missed C, which ran 0.6 s): job_history A(40) batches 15:16.632..15:34.389, C(42) 15:16.176..15:16.778 (history ids interleaved 573..584) | PASS |
| M02 | Two worker containers: all 3 jobs complete, counters add up, history rows == completed, no duplicate history | all ok | c4c47133-53e8-4b0f-ac3e-0e90b1fecccd:completed:36944:36944:0:36944:0 \| 52249133-77f2-41fd-9e91-0c28903cf390:completed:30169:30169:0:30169:0 \| 93343c1f-93e8-475a-bcd7-ca23322378e5:completed:2199:2199:0:2199:0 | PASS |

### Deliverables (docs)

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| X01 | README states what is and is not implemented (assignment deliverable 2) | status reflects the built system | `README.md` lines 11-17: "Design is final. Implementation has not started." and the table says "API, worker, migrations, seed: Not started", "Tests, benchmarks: Not started". All of these are built and run | **FAIL** |
| X02 | `BENCHMARKS.md` exists (assignment deliverable 4; README line 7 refers to it) | file present | `ls` of repo root: no `BENCHMARKS.md` | **FAIL** |

## Failures, with reproduction

### C13: list with another workspace's `stage_id` returns 200, not 404 (low)

LLD 4.1: "Other workspace's data: Always `404`". No data leaks (C12 PASS), but the status code differs from the contract.

```bash
curl -s "localhost:3000/opportunities?stage_id=25" -H "X-Workspace-Id: 65d2c977-8fc5-4563-bd2d-0e79928919de"
# stage 25 belongs to Small workspace 2
{"items":[],"pagination":{"page_no":1,"limit":50,"has_next":false,"has_previous":false}}   # HTTP 200
```

### L1y: a healthy job reports `health: "slow"` for its first seconds (low, assignment item 3)

During the 50k move at full speed (about 2,000 rows/s), `GET /jobs/{id}` returned `slow` at 2 s, 3 s, 4 s, 5 s and 6 s, and then `progressing`. Timeline (`second:health:processed`): `1s:queued:0 2s:slow:0 3s:slow:0 4s:slow:500 5s:slow:500 6s:slow:500 7s:progressing:4500 … 28s:progressing:46500`.

This follows the LLD section 6 formula: with no `job_history` row older than `RATE_WINDOW_SEC`, the rate is measured from the `in_progress` row, so it starts near 0. But a user cannot tell a job that just started from a really slow one. In K04, a job blocked on a row lock also showed `slow` for 0–58 s before `stuck` at 60 s. In this run the first batches were also slow: `job_history` shows 500 at 0.655 s, 1,000 at 2.995 s and 1,500 at 5.287 s, then about 500 every 0.02–0.25 s. A later rerun in the same workspace did not reproduce the stall, so its cause is not confirmed.

Reproduce: submit a ~50k job in the large workspace and poll `GET /jobs/{id}` every second (`large.mjs`). Query: `select total_items_completed, created_at - (select created_at from jobs where id=<job>) from job_history where job_id=<job> order by id`.

### X01 / X02: README status is out of date, and BENCHMARKS.md is missing (medium for grading, no runtime impact)

See rows X01 and X02. The assignment asks for a README with "what is and is not implemented" and for a `BENCHMARKS.md` with the hardware and method.

## Notes (not failures)

- Several LLD rules allow two answers, and both were accepted: non-UUID `X-Workspace-Id` returns 404 `WORKSPACE_NOT_FOUND`, and a non-numeric deal id or job id returns 404 `NOT_FOUND`.
- `stuck` is reachable (K04: a person held a row lock for 85 s, `stuck` from 60 s, then the job completed correctly). A crashed or stopped worker shows `waiting_for_worker` instead (K12, L2x), which the LLD defines.
- `jobs.updated_at` and `job_history.created_at` use `now()`, the transaction start time, so they can be slightly earlier than commit. This is visible in M01, where a selection committed about 0.4 s after its recorded time.
- No speed indexes exist on `opportunities` (only the primary key). LLD 3.5 says this is deliberate for now. At 500k deals, interactive list latency was still under 10 ms p99 in these probes.
- The first test-container run used cached image layers. No clean-machine build without cache was done.

## Failures by severity

1. **X02 (medium)**: `BENCHMARKS.md`, a required deliverable, is missing.
2. **X01 (medium)**: README says implementation has not started, and its implemented/not-implemented table is wrong.
3. **L1y (low)**: `health` says `slow` for the first ~5 s of a healthy job, and for the first 60 s of a stuck one. It follows the LLD formula but blurs "slow" for the user.
4. **C13 (low)**: `GET /opportunities?stage_id=<other workspace's stage>` returns `200 []`, but LLD 4.1 says 404.

---

# Round 2

Independent re-test on 2026-12-20, fresh context. Builder notes in `reports/` were not read (only this file). Repo HEAD `11b3562` (fix commits `0957ea4` list 404, `d8ea092` health), `git status --short` empty. Same host and Docker as round 1. Stack: `docker compose -p bsmqa2`, default settings unless a row says otherwise. Scripts and raw output: `/Users/gaurav/.claude/jobs/5ea64245/tmp/qa2/` (`r2.mjs`, `r2h.mjs`, `r2filters.mjs`, `r2kill.mjs`; round 1 `api.mjs`, `bulk.mjs`, `lib.mjs` copied and re-pointed to project `bsmqa2`; `bulk.mjs` got one change: the "late deal stays in first stage" check takes the workspace's first stage instead of a fixed `1`). Raw rows: `qa2/results.jsonl`, logs `qa2/*.out`.

Workspaces (from `docker compose -p bsmqa2 logs seed`): Main `05aa9a70-…-84be6b9f656a` (db 1, 20,000), Small 1 `232808d3-…` (db 2, 2,000), Small 2 `a92ec803-…` (db 3, 2,750), Small 3 `e0743d6f-…` (db 4), Small 4 `2c82c929-…` (db 5), Small 5 `e9b1f1bb-…-39d0855334cd` (db 6, 5,000).

**Result: 174 checks, 171 PASS, 1 FAIL, 2 DEFERRED.** Both round 1 code failures (C13, L1y) are fixed. The one new failure is documentation: LLD section 6 still describes the old health rate rule, and the new rule changes what a user sees for the first 10 s of a slow job.

## Round 2 table

| ID | Check | Expected | Actual | Result |
|---|---|---|---|---|
| R2-S01 | `docker compose -p bsmqa2 up -d --build` | all services start, exit 0 | `exit=0`; db healthy, migrate/seed `Exited (0)`, api `health: starting` → healthy, worker up | PASS |
| R2-S02 | `docker wait bsmqa2-test-1` and test summary | exit 0, 0 failures | `0`; `ℹ tests 18 ℹ pass 18 ℹ fail 0 … duration_ms 16243.188966`; includes new tests "health: a newly started job is not slow; a job that stops moving is slow, then stuck" and "GET /opportunities with another workspace's stage_id is 404; own empty stage is 200"; `killed at total_items_completed=1800 of 3000` | PASS |
| **Round 1 FAIL re-checks** | | | | |
| R2-C13 | (was C13) `GET /opportunities?stage_id=25` (Small 2's stage) as Small 1 | 404 NOT_FOUND | `404 NOT_FOUND {"error":{"code":"NOT_FOUND","message":"stage not found"}}` | PASS |
| R2-C14 | `GET /opportunities?stage_id=1` (Main's stage, 4,411 deals) as Small 2 | 404 NOT_FOUND, no items | `404 NOT_FOUND {"error":{"code":"NOT_FOUND","message":"stage not found"}}` | PASS |
| R2-C15 | `GET /opportunities?stage_id=999999` (non-existent) | 404 NOT_FOUND | `404 NOT_FOUND {"error":{"code":"NOT_FOUND","message":"stage not found"}}` | PASS |
| R2-C16 | `stage_id=9223372036854775807` | 404 or 400, never 500 | `400 VALIDATION_FAILED` | PASS |
| R2-C17 | `stage_id=99999999999999999999` | 400 or 404, never 500 | `400 VALIDATION_FAILED` | PASS |
| R2-C18 | own stage 24, `page_no=100000` (no own empty stage existed) | 200 `[]`, has_next false, has_previous true | `200 n=0 {"page_no":100000,"limit":50,"has_next":false,"has_previous":true}` | PASS |
| R2-C19 | own stage 14 `limit=3` after the query rewrite | ids = DB `20004,20007,20008`, has_next true | `200 ids 20004,20007,20008 {"page_no":1,"limit":3,"has_next":true,"has_previous":false}` | PASS |
| R2-H1 | (was L1y) Main, `{value_min:"0.00"}` → stage 9 (19,583 deals), default worker 2000 rows/s; poll `GET /jobs/{id}` every 250 ms submit → done | no `slow`; queued → progressing → done | `completed/done total=19583 c=19583 s=0; polls=39; slow polls=0; other=0`; runs: `created/queued 0.04-0.29s (2) \| in_progress/progressing 0.54-9.36s (36) \| completed/done 9.61-9.61s (1)` | PASS |
| R2-H2 | Same check on a job long enough to pass the new 10 s guard and the 30 s window: Main `{stage_id:9}` → 8 (20,000), worker `BULK_ROWS_PER_SEC=500` (above the 200/s threshold), poll 250 ms | no `slow` | `completed/done total=20000; polls=162; slow=0`; runs: `created/queued 0.06-0.31s n=2 \| in_progress/progressing 0.56-40.31s n=159 processed 500->20000 \| completed/done 40.56s` | PASS |
| R2-H3 | `slow` still reachable after the fix: Small 3 `{status:"open"}` → 48, worker `BULK_ROWS_PER_SEC=50 BATCH_SIZE=50`, poll 250 ms for 30 s | `slow` on every in_progress poll ≥ 11 s after the first batch | `judged polls (>=11 s after first batch)=76, slow among them=76`; runs: `created/queued 0.04s \| in_progress/progressing 0.29-9.86s n=39 processed 50->500 \| in_progress/slow 10.11-30.22s n=81 processed 550->1550` | PASS |
| R2-D3 | LLD section 6 (contract for `health`) matches the code | rule text = `src/jobs/job-health.ts` | LLD.md line 581 still says: "newest `job_history` row that is at least `RATE_WINDOW_SEC` old … If no row is that old yet, the `in_progress` row is used." Code now ignores rows with processed = 0 when a batch row exists, falls back to the first batch row, and does not judge a rate over less than `min(10, RATE_WINDOW_SEC)` s. Visible effect (R2-H3): a job at 50 rows/s, 4× below the threshold, shows `progressing` for its first 9.86 s; by LLD section 6 it should show `slow` | **FAIL** (low, docs) |
| X01 | (was X01) README status | — | README lines 11-17 still say "Implementation has not started" | DEFERRED (docs phase) |
| X02 | (was X02) `BENCHMARKS.md` exists | — | `ls: BENCHMARKS.md: No such file or directory` | DEFERRED (docs phase) |
| **Regression: endpoints (LLD 4)** | | | | |
| A01–I05, E30–E33 | Round 1 `api.mjs` rerun unchanged against Small 1 / Small 2: `/health`, headers, `/stages`, `POST /opportunities` (12 checks), `GET /opportunities` (13, incl. C12/C13), `PUT …/stage` (12), `POST /jobs` (33: idempotent replay, 10 concurrent same key, key reuse 422, active-duplicate 200, all validation 400s, 422 stage rules), `GET /jobs/{id}` (8), `GET /jobs` (3), run to completion (3), items (5) | as in round 1 rows | `94` lines `PASS`, `0` other lines (`grep -c '^PASS' api.out` → 94; `grep -v '^PASS'` → only the `refs` line). Samples: `C13 … act: 404`; `E06 … 1 ref, statuses 200,200,200,200,200,200,200,200,200,202`; `E04 … 422 IDEMPOTENCY_KEY_REUSED`; `F05 … 404 NOT_FOUND`; `E31 … completed total=0` | PASS (94) |
| **Regression: one bulk move per filter field (Small 5), each checked by SQL** | | | | |
| R2-J1a–i | `status=open, value 1000..60000` → 63; worker stopped, matching deal created after submit | completes; selection = SQL; counters add up; 1 history row per moved deal; nothing outside moved; late deal not moved | `completed/done total=2076 completed=2076 skipped=0`; `2076 ids, equal=true`; history `2076\|2076\|0, set_equal=true`; outside moved `0`; status changed `0` (5000 compared); late deal `in_items=false stage=61` | PASS (9) |
| R2-J2a–h | `created_by=8` → 70 | same | `total=102`, `102 ids, equal=true`, history `102\|102\|0`, outside `0` | PASS (8) |
| R2-J3a–h | `status=won` → 67 | same | `total=372`, `372 ids, equal=true`, history `372\|372\|0`, outside `0` | PASS (8) |
| R2-J4a–h | `value 200000.00..300000.50` → 65 | same | `total=275`, `275 ids, equal=true`, history `275\|275\|0`, outside `0` | PASS (8) |
| R2-J5a–h | `created 2026-01-01T00:00:00+05:30 .. 2026-03-31T23:59:59.999Z` → 61 | same | `total=752`, `752 ids, equal=true`, history `752\|752\|0`, outside `0` | PASS (8) |
| R2-J6a–k | `stage_id=63, status=open, value<=300000, created>=2025-08-01` → 72, worker 100 rows/s, 20 manual PUTs during the run (10 to stage 68, 10 into target) | 1919 moved + 20 skipped with correct remarks; person's stage kept; no job history row for edited deals | `total=1939 completed=1919 skipped=20`; `1939 ids, equal=true`; history `1919\|1919\|0`; `PUT statuses 200; pending at edit=1839; 37500:skipped:stage_changed: expected 63, found 68:now68`; `skipped:already_in_target`; `job history rows for edited=0` | PASS (10) |
| **Regression: SIGKILL + restart** | | | | |
| R2-Ka–h | Main `{stage_id:8}` (20,000) → 1, `docker compose kill -s SIGKILL worker` at ≥ 60 %, then `up -d worker` | completes; selection = SQL; counters add up; 1 history row per deal; nothing else moved | `completed/done total=20000 completed=20000 skipped=0 wall=26.79s healths=[created/queued in_progress/progressing completed/done]`; `20000 ids, equal=true`; history `20000\|20000\|0, set_equal=true`; outside `0`; status changed `0` | PASS (8) |
| R2-Kx | While killed: GET /jobs/{id} | in_progress/waiting_for_worker; counters frozen and = DB | `killed at 12000/20000; worker after kill: worker:exited:Exited (137)`; 6 samples 1 s apart all `in_progress/waiting_for_worker c=12000 s=0 db_done\|hist=12000\|12000` | PASS |
| R2-Ky | Resume time; attempts reset | completed; attempts 0 | `job wall-clock 26.79s incl. 6 s down; restart -> observed done ~4.3s; attempts=0` | PASS |
| **Global invariants (SQL, after all runs)** | | | | |
| R2-N01 | completed jobs: completed+skipped = total_items, no pending items, item count = total_items | 0 bad, 0 unfinished | `N01\|15\|0\|0\|0\|0` (15 completed, 0 bad sum, 0 pending, 0 count mismatch, 0 not completed) | PASS |
| R2-N02 | history rows per job = total_items_completed | 0 | `N02\|0` | PASS |
| R2-N03 | each deal's stage = its newest history row; every deal has history | 0, 0 | `N03\|0\|0\|37503` | PASS |
| R2-N04 | each job's status/counters = newest job_history row | 0 | `N04\|0` | PASS |

Counts: 10 + 94 + 51 + 10 scripted rows in `results.jsonl` (165, all `"pass":true`), plus S01, S02, N01–N04 (6 PASS), R2-D3 (FAIL), X01, X02 (DEFERRED) = 174.

## Round 2 commands and key raw output

```bash
cd /Users/gaurav/Downloads/Personal/se-dev/high
docker compose -p bsmqa2 up -d --build            # exit=0
docker wait bsmqa2-test-1                         # 0
docker logs bsmqa2-test-1 | tail                  # ℹ tests 18 ℹ pass 18 ℹ fail 0
cd /Users/gaurav/.claude/jobs/5ea64245/tmp/qa2
node r2.mjs <Main> <Small1> <Small2>              # R2-H1, R2-C13..C19
node r2h.mjs R2-H2 <Main> 1 '{"stage_id":9}' 8 500 500 healthy
node r2h.mjs R2-H3 <Small3> 4 '{"status":"open"}' 48 50 50 slow 30
docker compose -p bsmqa2 up -d worker             # back to defaults (2000/500)
node api.mjs <Small1> <Small2>                    # 94 PASS
node r2filters.mjs <Small5>                       # R2-J1..J6
node r2kill.mjs <Main>                            # R2-K*
```

R2-H1 full 250 ms timeline (`seconds:status/health:processed`):

```
0.04s:created/queued:0 0.29s:created/queued:0 0.54s:in_progress/progressing:2000 0.79s:in_progress/progressing:2500 …
4.56s:in_progress/progressing:10000 … 9.36s:in_progress/progressing:19500 9.61s:completed/done:19583
```

`job_history` for that job (`seconds after created:status:processed`): `0.000:created:0 0.005:created:0 0.007:in_progress:0 0.007:in_progress:0 0.313:in_progress:500 0.336:in_progress:1000 … 9.317:in_progress:19583 9.568:completed:19583`. The job lasted 9.6 s, so under the new code its rate was never judged (guard 10 s); R2-H2 is the run that exercises the rate path for a healthy job.

R2-H3 timeline (every 4th poll): `0.04s:queued:0 1.05s:progressing:50 … 9.10s:progressing:450 10.11s:slow:550 … 30.22s:slow:1550`.

## Round 2 notes

- Harness incident, no product effect: a first launch of the filter script was named `r2bulk.mjs`, which ends in `bulk.mjs`, so `bulk.mjs`'s own main block also ran, with a wrong workspace argument. Its 6 rows (J1a–J6a, all `404 WORKSPACE_NOT_FOUND` on submit; the script then crashed before its own checks ran) were removed from `results.jsonl`; `select count(*) from jobs where workspace_id=6` was `0` afterwards, and it had stopped the worker, which was restarted with default settings (`2000/500` read back) before the real run. The script was renamed `r2filters.mjs`.
- New behaviour from the health fix, by design of commit `d8ea092`: any job's rate is not judged until 10 s after the base row, so a job that is really slow (R2-H3) or blocked from its first batch shows `progressing` for up to ~10 s. `stuck` (after `STUCK_AFTER_SEC`) is checked before the rate and is not affected. The `stuck` scenario (round 1 K04, 85 s row lock) was not re-run in round 2.
- Round 1 L1/L2 (500k large seed, 50k move, latency probes) and the two-worker run (M01, M02) were not re-run; the fixes touch only `opportunities.service.ts` list and `job-health.ts`.
- Kill-and-resume wall-clock 26.79 s includes the 6 sampling seconds plus the SQL and `compose up` time; resumed job reached `done` about 4.3 s after `up -d worker` returned.

## Round 2 failures by severity

1. **R2-D3 (low, docs)**: LLD section 6 rate rule no longer matches `job-health.ts`. Update the LLD (base row choice and the `min(10 s, RATE_WINDOW_SEC)` guard) and state the trade-off: a really slow job reads `progressing` for its first ~10 s.
2. X01, X02: DEFERRED (docs phase).
