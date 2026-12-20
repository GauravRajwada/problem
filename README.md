# Bulk Stage Move

A small CRM backend whose main feature is moving many deals ("opportunities") to a new pipeline stage in one action. The move runs as a background job that is idempotent, resumable, observable, safe under manual edits, and fair to other workspaces.

- `DESIGN.md` — why it works this way (chunking, idempotency, concurrency, isolation, scale limits).
- `LLD.md` — tables, API contract, worker steps, tests. The engineering hand-off.
- `BENCHMARKS.md` — measured numbers, hardware and method (added after the build).

## Status

Design is final. Implementation has not started. The commands below are the target.

| Part | State |
|---|---|
| Data model, API contract, worker design | Done (`LLD.md`), reviewed and updated |
| API, worker, migrations, seed | Not started |
| Tests, benchmarks | Not started |

## Run

Requires Docker with Docker Compose v2 (Docker Desktop, OrbStack or Docker Engine). Docker is mandatory: nothing else needs to be installed, and Node.js and PostgreSQL run inside the containers.

```bash
docker compose up
```

This starts PostgreSQL, runs migrations, seeds a small dataset, starts the API and the worker, and runs the tests.

```bash
docker compose run --rm seed --size large   # 1 workspace with 500,000 deals + 5 small workspaces
docker compose run --rm test                # run the tests again
```

API: `http://localhost:3000`. Example:

```bash
curl -X POST http://localhost:3000/jobs \
  -H 'X-Workspace-Id: <workspace reference_id>' \
  -H 'X-User-Id: 42' \
  -H 'Idempotency-Key: 9b2e4c1a-7d3f-4e8a-b5c6-1a2b3c4d5e6f' \
  -H 'Content-Type: application/json' \
  -d '{"filter":{"stage_id":1,"status":"open"},"target_stage_id":3}'
```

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
12. Value and date ranges are inclusive at both ends. Money is sent as a decimal string, dates as ISO 8601 with an offset.
13. While a job with the same filter and target is `created` or `in_progress`, a new request with a different key gets that job back (`200`). After it ends, the same request makes a new job.
14. A deal a person moved to another stage after selection is `skipped` (remark `stage_changed`). Items are only `completed` or `skipped`; real errors fail the batch, and after 5 bad attempts the whole job is `failed`.
15. Only one job runs per workspace. Others wait in the order they were sent.

## Implemented / not implemented

| Implemented (when built) | Not implemented (out of scope) |
|---|---|
| Create, list and move deals | UI, real authentication |
| Bulk stage move job with progress, item list and health | Board or summary views, per-stage counts |
| Deal and job history | Events to other systems |
| Seed script, end-to-end tests, benchmarks | Deployment, CI, Kubernetes |
| | Cancel endpoint, data retention (see `DESIGN.md` section 7) |
