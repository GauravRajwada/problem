# Bulk Stage Move — Low Level Design

Status: implemented. Read with `DESIGN.md` (the why) and `README.md` (assumptions, how to run). The domain model and API contract are unchanged from the design. Where the implementation differs in detail, an **As built** note says so; section 10 lists every deviation with its reason.

## 1. Scope

- Part 1: create a deal, move one deal, list deals in a stage.
- Part 2: move every deal that matches a filter to one target stage, as a background job that is idempotent, resumable, observable, safe under manual edits, and fair to other traffic.
- Out of scope: UI, real auth, board views, per-stage counts, events to other systems, deployment, Kubernetes.

## 2. Stack

| Part | Choice |
|---|---|
| Language | Node.js + TypeScript + NestJS |
| Database | PostgreSQL 16, plain `pg` driver, hand-written SQL |
| Queue | The `jobs` table. Wake-up by `LISTEN/NOTIFY`, plus one 5 s check per worker process |
| Cache | In-memory map in each API process (workspace `reference_id` → `id`) |
| Processes | `api` (HTTP) and `worker` (no HTTP), same codebase, separate containers |

## 3. Data model

### 3.1 Tables

| Table | One row means |
|---|---|
| `workspaces` | One tenant |
| `stages` | One step of a workspace's pipeline |
| `opportunities` | One deal and its current state |
| `opportunity_history` | One change to a deal (stage or status), including the create |
| `jobs` | One bulk stage move request and its progress |
| `job_history` | One change to a job (status or counters), including the create |
| `job_items` | One deal selected by one job |

### 3.2 Schema

```sql
CREATE TABLE workspaces (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stages (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id bigint NOT NULL REFERENCES workspaces(id),
  name         text NOT NULL,
  sort_order   int NOT NULL,           -- order of the stage in the pipeline
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, sort_order),
  UNIQUE (workspace_id, id)
);

CREATE TABLE opportunities (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id bigint NOT NULL REFERENCES workspaces(id),
  stage_id     bigint NOT NULL,
  name         text NOT NULL,
  value        numeric(14,2) NOT NULL CHECK (value >= 0),
  status       text NOT NULL DEFAULT 'open'
               CHECK (status IN ('open','won','lost','abandoned')),
  created_by   bigint NOT NULL,          -- also the owner (see README assumptions)
  updated_by   bigint NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, stage_id) REFERENCES stages (workspace_id, id)
);

CREATE TABLE jobs (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference_id          uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  workspace_id          bigint NOT NULL REFERENCES workspaces(id),
  idempotency_key       uuid NOT NULL,
  -- the filter, one typed column per field; null = field not used
  filter_stage_id       bigint,
  filter_created_by     bigint,
  filter_status         text CHECK (filter_status IN ('open','won','lost','abandoned')),
  filter_value_min      numeric(14,2),
  filter_value_max      numeric(14,2),
  filter_created_from   timestamptz,
  filter_created_to     timestamptz,
  target_stage_id       bigint NOT NULL,
  status                text NOT NULL DEFAULT 'created'
                        CHECK (status IN ('created','in_progress','completed','failed')),
  attempts              int NOT NULL DEFAULT 0,  -- claims that did not end cleanly, in a row
  total_items           int,             -- null until the selection is saved
  total_items_completed int NOT NULL DEFAULT 0,
  total_items_skipped   int NOT NULL DEFAULT 0,  -- already in target, or moved by a person first
  remark                text,            -- why the job failed
  created_by            bigint NOT NULL,
  updated_by            bigint,          -- null = changed by the worker
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id, target_stage_id) REFERENCES stages (workspace_id, id),
  CHECK (num_nonnulls(filter_stage_id, filter_created_by, filter_status, filter_value_min,
                      filter_value_max, filter_created_from, filter_created_to) >= 1)
);
CREATE UNIQUE INDEX jobs_one_in_progress_per_workspace
  ON jobs (workspace_id) WHERE status = 'in_progress';
CREATE UNIQUE INDEX jobs_one_active_per_filter
  ON jobs (workspace_id, target_stage_id, filter_stage_id, filter_created_by, filter_status,
           filter_value_min, filter_value_max, filter_created_from, filter_created_to)
  NULLS NOT DISTINCT
  WHERE status IN ('created','in_progress');

CREATE TABLE job_history (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id                bigint NOT NULL REFERENCES jobs(id),
  status                text NOT NULL,
  attempts              int NOT NULL,
  total_items           int,
  total_items_completed int NOT NULL,
  total_items_skipped   int NOT NULL,
  created_by            bigint,          -- null = worker
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE job_items (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id         bigint NOT NULL REFERENCES jobs(id),
  opportunity_id bigint NOT NULL REFERENCES opportunities(id),
  from_stage_id  bigint NOT NULL,        -- deal's stage when selected
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','completed','skipped')),
  remark         text,                   -- null on success
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, opportunity_id)
);

CREATE TABLE opportunity_history (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  opportunity_id bigint NOT NULL REFERENCES opportunities(id),
  stage_id       bigint NOT NULL,
  status         text NOT NULL,
  job_id         bigint REFERENCES jobs(id),  -- null = manual change
  created_by     bigint NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX opportunity_history_one_per_job
  ON opportunity_history (job_id, opportunity_id) WHERE job_id IS NOT NULL;
```

### 3.3 Rules

- Every write to `opportunities` writes one `opportunity_history` row in the same transaction. Every write to `jobs` writes one `job_history` row in the same transaction.
- A workspace is created only together with its stages, in one transaction (seed only, no API).
- Deals and jobs can only point to an active stage as the target. Deals already in an inactive stage stay there.
- Stored values are `text` with `CHECK`, not PostgreSQL enum types.
- The filter is stored as typed columns, not JSON. PostgreSQL then compares real values: `"1000"` equals `"1000.00"`, and `+05:30` equals the same instant in `Z`. No hash or text normalisation is needed.
- `jobs_one_active_per_filter` uses `NULLS NOT DISTINCT` (PostgreSQL 15+). Without it, two filters with the same empty field count as different, because a unique index treats NULLs as different by default.

### 3.4 Status values

| Field | Values |
|---|---|
| `jobs.status` | `created` → `in_progress` → `completed`. `failed` from `created` or `in_progress`. Final: `completed`, `failed`. A `created` job waits while another job of its workspace is `in_progress`. |
| `job_items.status` | `pending` → `completed` or `skipped`. Final after the first change. There is no item-level `failed`: a batch is one transaction, so an error rolls back the whole batch and the job retries it (section 5.4). |
| `opportunities.status` | `open`, `won`, `lost`, `abandoned`. Bulk moves never change it. |

`job_items.remark` values (prefix is a code, rest is detail):

| Remark | When |
|---|---|
| `null` | `completed`: moved |
| `already_in_target` | `skipped`: a person or another job moved it into the target first |
| `stage_changed: expected <from>, found <now>` | `skipped`: a person moved the deal to another stage after selection. The person's choice is kept. This is not an error. |

`jobs.remark` values (set only when the job is `failed`):

| Remark | When |
|---|---|
| `too_many_matches: more than <MAX_JOB_ITEMS>` | The filter matched more than `MAX_JOB_ITEMS` (50,000) deals. Nothing was selected or moved. |
| `attempts_exceeded: <n>` | The job was claimed `MAX_ATTEMPTS` (5) times in a row without a clean end (worker crash, lost connection, repeated error). |
| `error: <message>` | Any other job-level error. |

Counters always add up: `total_items_completed + total_items_skipped = total_items` when the job is `completed`.

A job that `failed` during batches keeps what it already did. Its moved deals stay moved, their items stay `completed` or `skipped`, and the rest stay `pending`. The user sees `status = failed`, the `remark`, the counters, and the `pending` items in `GET /jobs/{reference_id}/items?status=pending`. To try again, the user submits again with a new `Idempotency-Key`; deals already in the target are not selected again.

### 3.5 Indexes

No speed indexes yet. They are decided after every query is written and measured.

The three `CREATE UNIQUE INDEX` lines in the schema stay. They are correctness rules (one in-progress job per workspace, one active job per filter, one history row per deal per job), not speed indexes.

**As built:** after measurement, `migrations/002_speed_indexes.sql` adds four speed indexes (`reports/fixes-perf-1.md`):

| Index | Serves | Measured reason |
|---|---|---|
| `opportunities_workspace_stage_id ON opportunities (workspace_id, stage_id, id)` | `GET /opportunities` (4.5) and the selection's stage filter (5.2) | Without it, a small workspace's list scanned all 537,500 deals: 8.440 ms → 0.065 ms. Small-workspace list p50 under load 24.2 → 2.5 ms |
| `job_items_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending'` | The batch's next-pending read (5.3 step 2): same key and order, only unfinished items | Read at 90 % progress 8.590 → 1.947 ms. The `(job_id, id)` shape first named in `DESIGN.md` has the wrong order for this `ORDER BY` and was ignored by the planner |
| `job_items_job_id_id ON job_items (job_id, id)` | `GET /jobs/{id}/items` (4.10), ordered by item id | Page 1 of a job behind 300,000 older items: about 26 → 0.12 ms |
| `job_history_job_id_id ON job_history (job_id, id)` | The health rate base (6) | With 1.1 M history rows: 22.3 → 0.145 ms |

They are plain `CREATE INDEX`, because the migrator runs each file in a transaction. On a live database, build them by hand with `CREATE INDEX CONCURRENTLY` first.

**As built:** `migrations/003_jobs_list_index.sql` adds `jobs_workspace_id_id ON jobs (workspace_id, id)` for `GET /jobs` (4.8). With 300,000 jobs in 200 workspaces, an empty workspace's list walked `jobs_pkey` backwards over every job: 16.25 → 0.06 ms (`reports/fixes-code-review.md` 11).

## 4. API contract

### 4.1 Conventions

| Rule | Value |
|---|---|
| `X-Workspace-Id` | Required on every call. Value = `workspaces.reference_id`. Missing → `400`, unknown → `404`. |
| `X-User-Id` | Required on every write. Integer. Comment in code: "Taken from the auth token later. Auth is out of scope, so the client sends it by hand." Not verified. |
| `Idempotency-Key` | Required on `POST /jobs`. UUID made by the client once per user action, resent on retry. Not a UUID → `400 VALIDATION_FAILED`. |
| Names | JSON keys and query parameters = column names, snake_case. Stages shown as `<x>_stage_id` + `<x>_stage_name`. |
| Values | IDs as numbers. Money as decimal string `"50000.00"`. Times ISO 8601 UTC. |
| Paging | `page_no` (from 1, default 1) and `limit` (default 50, max 200). Response has a `pagination` object (below). |
| Other workspace's data | Always `404` |

Error body:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "value_min must be less than or equal to value_max",
    "details": [{ "field": "filter.value_min", "issue": "greater than value_max" }]
  }
}
```

| HTTP | `code` | When |
|---|---|---|
| 400 | `MISSING_WORKSPACE_HEADER`, `MISSING_USER_HEADER`, `MISSING_IDEMPOTENCY_KEY` | Header missing |
| 400 | `VALIDATION_FAILED` | Bad body or query |
| 404 | `WORKSPACE_NOT_FOUND`, `NOT_FOUND` | Unknown, or another workspace's record |
| 422 | `STAGE_NOT_IN_WORKSPACE` | Stage from another workspace |
| 422 | `STAGE_INACTIVE` | Target stage is inactive |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Same key, different body |

Pagination object (every list endpoint, sorted by `id`):

```json
"pagination": {
  "page_no": 2,
  "limit": 50,
  "has_next": true,
  "has_previous": true
}
```

- No total count and no total pages, so no list runs a `COUNT`.
- Every list reads `limit + 1` rows: if the extra row exists, `has_next` is `true`, and it is not returned. `has_previous` is `page_no > 1`.
- A page past the end returns `"items": []` and `"has_next": false`.
- Known limit: while a job moves deals, pages of `GET /opportunities` can skip or repeat a deal, because deals leave and enter the stage between calls. A job's item list does not change after selection, so it is stable (except when filtered by `status` during a run).

### 4.2 Endpoints

| Method and path | Purpose | Responses |
|---|---|---|
| `GET /health` | Liveness for docker compose | `200` (**As built:** no headers needed; `503` when `SELECT 1` fails) |
| `GET /stages` | Pipeline of the workspace | `200` |
| `POST /opportunities` | Create a deal | `201`, `400` |
| `GET /opportunities` | List deals in a stage | `200`, `400` |
| `PUT /opportunities/{id}/stage` | Move one deal | `200`, `404`, `422` |
| `POST /jobs` | Submit a bulk stage move | `202` new, `200` replay, `400`, `422` |
| `GET /jobs` | List jobs, newest first | `200` |
| `GET /jobs/{reference_id}` | One job: details, counters, health | `200`, `404` |
| `GET /jobs/{reference_id}/items` | Items of one job | `200`, `404` |

### 4.3 `GET /stages`

Response `200`:

```json
{
  "items": [
    { "id": 1, "name": "New Lead", "sort_order": 1, "is_active": true },
    { "id": 2, "name": "Contacted", "sort_order": 2, "is_active": true }
  ]
}
```

### 4.4 `POST /opportunities`

Request:

```json
{
  "name": "Acme renewal",
  "value": "50000.00"
}
```

Response `201` (the deal shape, used by every deal endpoint):

```json
{
  "id": 101,
  "name": "Acme renewal",
  "value": "50000.00",
  "stage_id": 1,
  "stage_name": "New Lead",
  "status": "open",
  "created_by": 42,
  "updated_by": 42,
  "created_at": "2026-12-20T10:00:00.000Z",
  "updated_at": "2026-12-20T10:00:00.000Z"
}
```

Logic: stage = active stage with the lowest `sort_order`. Status = `open`. `created_by` = `updated_by` = `X-User-Id`. Insert deal + history row in one transaction.

### 4.5 `GET /opportunities?stage_id=1&page_no=2&limit=50`

`stage_id` is required. Response `200`:

```json
{
  "items": [ { "id": 151, "name": "Acme renewal", "...": "deal shape" } ],
  "pagination": { "page_no": 2, "limit": 50, "has_next": true, "has_previous": true }
}
```

Logic: `WHERE workspace_id = $ws AND stage_id = $stage ORDER BY id LIMIT $limit + 1 OFFSET ($page_no - 1) * $limit`.

**As built:** one query reads the stage (`WHERE s.id = $stage AND s.workspace_id = $ws`) and `LEFT JOIN LATERAL` the page above. No row → the stage is not in this workspace → `404 NOT_FOUND` (4.1, "Other workspace's data: Always 404"). One row with null deal columns → empty page, `200`.

### 4.6 `PUT /opportunities/{id}/stage`

Request:

```json
{ "stage_id": 3 }
```

Response `200`: the deal shape.

Logic, one transaction:

1. `SELECT … FROM opportunities WHERE id = $id AND workspace_id = $ws FOR NO KEY UPDATE`. None → `404`. `FOR NO KEY UPDATE` is the lock PostgreSQL itself takes for an `UPDATE` that does not change a key column. It blocks other moves of the same deal, but not the key-share lock that the `job_items` foreign key takes during a selection. `FOR UPDATE` would make this request wait until a whole selection commits.
2. Stage must be in the workspace (`422 STAGE_NOT_IN_WORKSPACE`) and active (`422 STAGE_INACTIVE`).
3. Same stage → return the deal, write nothing.
4. Update `stage_id`, `updated_by`, `updated_at`. Insert history (`job_id` null).

Two people at once: the row lock orders them, the last one wins, both are in history.

### 4.7 `POST /jobs`

Headers: `X-Workspace-Id`, `X-User-Id`, `Idempotency-Key`.

Request (at least one filter field; fields combine with AND):

```json
{
  "filter": {
    "stage_id": 1,
    "created_by": 42,
    "status": "open",
    "value_min": "1000.00",
    "value_max": "90000.00",
    "created_from": "2025-06-01T00:00:00.000Z",
    "created_to": "2026-06-01T00:00:00.000Z"
  },
  "target_stage_id": 3
}
```

Response `202` (new) or `200` (same key replayed, or the same filter and target already has an active job):

```json
{
  "reference_id": "5d2f8a90-3c1b-4b7e-a8f1-0c9e7d6b4a21",
  "status": "created"
}
```

Validation: one or more filter fields; unknown filter fields rejected; money as a decimal string with at most 2 decimals; dates ISO 8601 with an offset (`Z` or `±hh:mm`); `value_min` ≤ `value_max`; `created_from` ≤ `created_to`; valid `status`; stages in the workspace; target active; `filter.stage_id` ≠ `target_stage_id`. Ranges are inclusive at both ends.

Each filter field is saved in its own `filter_<field>` column. The response builds the `filter` object back from these columns.

Logic, one transaction:

1. `INSERT INTO jobs … ON CONFLICT DO NOTHING RETURNING id`. With no conflict target, this covers both unique rules: the same `idempotency_key`, and the same active filter and target (`jobs_one_active_per_filter`).
2. Row returned: insert `job_history`, `SELECT pg_notify('jobs', id::text)`, commit, `202`.
3. No row: read the job with the same `idempotency_key`.
   - Found, same filter columns and target → `200` with it.
   - Found, different filter or target → `422 IDEMPOTENCY_KEY_REUSED`.
4. Not found by key: read the active job (`created` or `in_progress`) with the same filter and target → `200` with it. The new key is not stored.
5. Not found either (the matching job finished between step 1 and step 4): run step 1 again, once.

Concurrent requests: the unique rules let exactly one insert win. The others wait for it to commit (READ COMMITTED), then find it in step 3 or step 4.

**As built:** the stage checks (`422 STAGE_NOT_IN_WORKSPACE`, `422 STAGE_INACTIVE`) run before step 1. So a replay whose target stage was deactivated since would get `422`, not `200`. No API changes stages, so this cannot happen today.

### 4.8 `GET /jobs?page_no=1&limit=20`

Newest first. Each item is the job shape (4.9) without `filter` and `health`. Response `200`:

```json
{
  "items": [
    {
      "reference_id": "5d2f8a90-3c1b-4b7e-a8f1-0c9e7d6b4a21",
      "status": "in_progress",
      "target_stage_id": 3,
      "target_stage_name": "Qualified",
      "total_items": 50000,
      "total_items_completed": 29940,
      "total_items_skipped": 60,
      "remark": null,
      "created_by": 42,
      "created_at": "2026-12-20T10:00:00.000Z",
      "updated_by": null,
      "updated_at": "2026-12-20T10:00:17.000Z"
    }
  ],
  "pagination": {
    "page_no": 1,
    "limit": 20,
    "has_next": false,
    "has_previous": false
  }
}
```

Logic: `WHERE workspace_id = $ws ORDER BY id DESC LIMIT $limit + 1 OFFSET ($page_no - 1) * $limit`.

### 4.9 `GET /jobs/{reference_id}`

Response `200` (the job shape):

```json
{
  "reference_id": "5d2f8a90-3c1b-4b7e-a8f1-0c9e7d6b4a21",
  "status": "in_progress",
  "health": "progressing",
  "filter": { "created_by": 42 },
  "target_stage_id": 3,
  "target_stage_name": "Qualified",
  "total_items": 50000,
  "total_items_completed": 29940,
  "total_items_skipped": 60,
  "remark": null,
  "created_by": 42,
  "created_at": "2026-12-20T10:00:00.000Z",
  "updated_by": null,
  "updated_at": "2026-12-20T10:00:17.000Z"
}
```

`health` is the only calculated field (section 6). `filter` lists only the fields that were sent.

### 4.10 `GET /jobs/{reference_id}/items?status=skipped&page_no=1&limit=50`

`status` is optional: `pending`, `completed`, `skipped`.

**As built:** the page of `job_items` is taken first in a subquery (`WHERE job_id AND status ORDER BY id LIMIT OFFSET`), then joined to `opportunities` and `stages` for the names. Same rows and order; page 200 no longer joins 10,000 rows to return 50 (`reports/fixes-perf-1.md` section 5).

Response `200`:

```json
{
  "items": [
    {
      "id": 9001,
      "opportunity_id": 102,
      "opportunity_name": "Beta expansion",
      "from_stage_id": 1,
      "from_stage_name": "New Lead",
      "status": "skipped",
      "remark": "stage_changed: expected 1, found 2",
      "updated_at": "2026-12-20T10:00:09.000Z"
    }
  ],
  "pagination": {
    "page_no": 1,
    "limit": 50,
    "has_next": false,
    "has_previous": false
  }
}
```

## 5. Worker

### 5.1 Wake-up and claim

1. On start: one dedicated connection runs `LISTEN jobs`. This connection has no idle timeout, because a listening connection counts as idle and would be cut. Start `WORKER_SLOTS` slots. A timer runs every `POLL_INTERVAL_MS`. **As built:** the listener reconnects with backoff (1 s doubling to 30 s) and wakes every slot after it reconnects, because notifications sent while it was down are lost.
2. On a signal or the timer, each free slot takes a dedicated connection and reads candidates. The query leaves out a `created` job whose workspace has a running job or an older waiting job, so blocked jobs never fill the list and jobs in a workspace start in the order they were sent:

   ```sql
   SELECT j.id
   FROM jobs j
   WHERE j.status = 'in_progress'
      OR (j.status = 'created'
          AND NOT EXISTS (SELECT 1 FROM jobs r
                          WHERE r.workspace_id = j.workspace_id AND r.status = 'in_progress')
          AND NOT EXISTS (SELECT 1 FROM jobs o
                          WHERE o.workspace_id = j.workspace_id AND o.status = 'created' AND o.id < j.id))
   ORDER BY j.updated_at
   LIMIT 20;
   ```

3. For each candidate: `SELECT pg_try_advisory_lock(id)`. The first `true` wins; re-read the job. If it is now final, unlock and try the next one.
4. Claim, in its own committed transaction: `attempts = attempts + 1`, `updated_at = now()`, insert `job_history`. If `attempts` is now above `MAX_ATTEMPTS`: set `failed`, `remark = 'attempts_exceeded: <n>'`, insert history, unlock.
5. The lock is held by the connection. Crash or closed connection → PostgreSQL releases it at once. Slot connections set `idle_in_transaction_session_timeout` and `idle_session_timeout` to 60 s, so a frozen worker also loses the lock.
6. A clean end of a turn (job done, slice used up, `SIGTERM`) sets `attempts = 0` in the same transaction as its last write. So `attempts` counts only claims in a row that ended badly.

   **As built:** every committed batch (5.3 step 7) and the committed selection (5.2 step 5) also set `attempts = 0`, in the same `UPDATE jobs` as their counters. So `attempts` counts claims in a row **with no committed progress**. A job that keeps making progress is never failed by crashes; a job whose selection or batch never commits still fails after `MAX_ATTEMPTS` claims. The failing write's remark is `attempts_exceeded: <MAX_ATTEMPTS>`.
7. A connection that has had any error is destroyed (`client.release(err)`), never returned to the pool. A pooled connection could otherwise keep a session lock it should not have.

   **As built:** every pool (API and worker) logs `'error'` on the pool and on each client it creates. Without these listeners a dropped connection (for example `docker compose restart db`, error `57P01`) raised an unhandled `'error'` event and crashed the process. Now the query in flight rejects, the slot destroys the connection, and the next claim continues the job. `docker-compose.yml` also sets `restart: unless-stopped` on `api` and `worker`.

### 5.2 Selection (job is `created`), one transaction

1. `UPDATE jobs SET status = 'in_progress', updated_by = NULL, updated_at = now() WHERE id = $job_id` (**As built:** `AND status = 'created'`; every `jobs` write is one `WITH … UPDATE … RETURNING` statement that also inserts its `job_history` row). This is the first statement. If it breaks `jobs_one_in_progress_per_workspace`, another job of the workspace got there first: roll back, set `attempts = 0`, unlock, try the next candidate. The refusal costs about 1 ms, before any deal is read.
2. Copy the matching deals:

   ```sql
   INSERT INTO job_items (job_id, opportunity_id, from_stage_id)
   SELECT $job_id, o.id, o.stage_id
   FROM opportunities o
   WHERE o.workspace_id = $workspace_id
     AND o.created_at <= $job_created_at      -- deals created after submit are excluded
     AND o.stage_id <> $target_stage_id       -- already in target: nothing to do
     /* + one parameterised clause per non-null filter column:
        stage_id = $, created_by = $, status = $, value >= $min, value <= $max,
        created_at >= $from, created_at <= $to */
   ORDER BY o.id
   LIMIT $MAX_JOB_ITEMS + 1;
   ```

   **As built:** the `created_to` clause is `o.created_at < $to::timestamptz + interval '1 millisecond'`. `created_at` is stored with microseconds, but the API shows and accepts milliseconds, so `created_to` covers the whole millisecond it names: a deal at `.123456` matches `created_to = .123Z`. `created_from` stays `>=`. The job's timestamps are read as text so microseconds survive.

3. More than `MAX_JOB_ITEMS` rows inserted: roll back. In a new transaction set `failed`, `remark = 'too_many_matches: more than <MAX_JOB_ITEMS>'`, `attempts = 0`, insert history, unlock. Nothing was moved.
4. 0 rows: set `completed`, `total_items = 0`, `attempts = 0`, insert history, commit, unlock.
5. Otherwise: set `total_items = <inserted rows>`, insert `job_history`, commit. Continue to batches with the same lock.

**As built:** the transaction starts with `set_config('lock_timeout', $LOCK_TIMEOUT_MS, true)`, as the batch does. Step 2's foreign-key check takes `KEY SHARE` on each matching deal, so a `FOR UPDATE` (or `FOR KEY SHARE` writer) held outside the worker blocked the selection, and the slot, for as long as it was held (`reports/07-regression-after-review.md` X-01). Now a lock timeout or deadlock rolls back (nothing selected, the job stays `created`), and the turn ends like a batch's lock wait (5.4): `attempts = attempts - 1` (not below 0), unlock, destroy the connection, claim again. The job is retried on later turns and other workspaces keep running (`test/lock-wait.test.ts`, "does not hold the slot during selection"). The app's own manual move uses `FOR NO KEY UPDATE` and does not block the selection.

### 5.3 Batch (job is `in_progress`), one transaction

1. `SET LOCAL lock_timeout = '2s'` (**As built:** `set_config('lock_timeout', $LOCK_TIMEOUT_MS, true)`, the same transaction-local setting).
2. Take and lock the next items. `FOR UPDATE` plus the `pending` check guard against a second worker even if the advisory lock was lost: the second worker waits, then finds the rows no longer `pending` and skips them. Items are ordered by `opportunity_id`, the same order in which the deals are locked.

   ```sql
   SELECT id, opportunity_id, from_stage_id
   FROM job_items
   WHERE job_id = $job AND status = 'pending'
   ORDER BY opportunity_id
   LIMIT $BATCH_SIZE
   FOR UPDATE;
   ```

   None → step 8.
3. `SELECT id, stage_id FROM opportunities WHERE id = ANY($opportunity_ids) ORDER BY id FOR NO KEY UPDATE` (same lock as the manual move, section 4.6).
4. Per item: current = `from_stage_id` → move (`completed`). Current = target → `skipped`, `already_in_target`. Else → `skipped`, `stage_changed: expected <from>, found <now>`.
5. `UPDATE opportunities SET stage_id = $target, updated_by = $job_created_by, updated_at = now() WHERE id = ANY($move_ids)`. Insert the history rows in one statement: `INSERT INTO opportunity_history … SELECT … FROM unnest($move_ids)` (`job_id` set, `created_by` = job's `created_by`).
6. Update the items in one statement, only while still `pending`:

   ```sql
   UPDATE job_items ji
   SET status = u.status, remark = u.remark, updated_at = now()
   FROM unnest($item_ids::bigint[], $statuses::text[], $remarks::text[]) AS u(id, status, remark)
   WHERE ji.id = u.id AND ji.status = 'pending'
   RETURNING ji.status;
   ```

   **As built:**

   ```sql
   SELECT set_config('enable_seqscan', 'off', true);
   UPDATE job_items
   SET status = CASE WHEN id = ANY($skipped_ids::bigint[]) THEN 'skipped' ELSE 'completed' END,
       remark = ($remarks::text[])[array_position($skipped_ids::bigint[], id)],
       updated_at = now()
   WHERE id = ANY($item_ids::bigint[]) AND status NOT IN ('completed', 'skipped')
   RETURNING status;
   SELECT set_config('enable_seqscan', 'on', true);
   ```

   Same rows and the same "only while not final" guard; under the `CHECK` on `status`, `NOT IN ('completed','skipped')` equals `= 'pending'`. Why each part:
   - One table, no join. The `unnest` join became a nested loop after any earlier job (stale statistics estimate 1 pending row): about 3 s per batch while holding 500 deal locks.
   - `NOT IN (…)` instead of `= 'pending'`: the planner cannot then match the partial index `job_items_pending`, which it otherwise walked end to end under stale statistics (a 76 ms scan on the first batch of a 465,330-item job, against 0.28 ms now).
   - `enable_seqscan` off for this one statement: with no statistics (a new database) the planner took `job_items` for tiny and scanned it all. Off for the whole batch was tried and slowed the deal update, because its foreign-key check plan is cached per connection under the setting in force at first use. The setting is transaction-local, so a failing statement cannot leave it off.
   - Result: 2.30–2.36 ms per 500 items with fresh, stale or missing statistics (`reports/05-performance-final.md`). If a fourth item status is ever added, this guard must change with it.

7. Add the counts from the `RETURNING` rows (never from the planned list) to the `jobs` counters; set `updated_by = NULL`, `updated_at`; insert `job_history`. Commit. Counters therefore cannot pass `total_items`.
8. No pending items: set `completed`, `attempts = 0`, insert `job_history`, commit, unlock.

Three guards stop a double move: the advisory lock (one worker per job), the `pending` check in steps 2 and 6, and the unique index `opportunity_history_one_per_job`.

### 5.4 Errors, rotation, pacing

- Lock timeout or deadlock: roll back, wait `LOCK_RETRY_DELAY_MS`, retry the batch on the same connection. It still holds the job lock. **As built:** the connection is still destroyed at the end of that turn (step 5.1.7 read strictly). After 5 lock conflicts in a row the turn ends cleanly: `attempts = attempts - 1` (not below 0, so a turn spent waiting on a row lock neither counts as a crash nor clears earlier ones), unlock, and the slot claims again, oldest `updated_at` first. A row lock held outside the worker so cannot hold a slot (`test/lock-wait.test.ts`). The selection gives its turn away the same way after one lock timeout (5.2).
- Any other error: roll back, destroy the connection (the job lock goes with it) and drop the job. `attempts` stays raised. The next claim continues. After `MAX_ATTEMPTS` claims in a row without a clean end, the job becomes `failed` (section 5.1 step 4). **As built:** "without a clean end" is "without committed progress" (5.1 step 6). After such an error the slot waits for the next wake-up (notify or poll) before claiming again, so a failing job is not retried in a hot loop.
- After `SLICE_BATCHES` batches: `attempts = 0`, `pg_advisory_unlock(id)`, return the connection, claim again (oldest `updated_at` first), so jobs take turns.
- Before each batch the slot takes `BATCH_SIZE` tokens from a per-job token bucket refilled at `BULK_ROWS_PER_SEC`. The bucket lives in worker memory. A restart, or a turn taken by another worker process, starts with a full bucket (DESIGN section 5). **As built:** capacity is `max(BULK_ROWS_PER_SEC, BATCH_SIZE)`. Measured after a restart: 4 batches in 55 ms, then back on pace.
- `SIGTERM`: finish the current batch, `attempts = 0`, unlock, exit.

## 6. Health (calculated on read)

`lock_held` = the job's advisory lock is granted to some session. A bigint key appears in `pg_locks` split in two halves, so the match is:

```sql
SELECT EXISTS (
  SELECT 1 FROM pg_locks
  WHERE locktype = 'advisory'
    AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND classid  = ($job_id >> 32)::oid
    AND objid    = ($job_id & 4294967295)::oid
    AND objsubid = 1
    AND granted
);
```

**As built:** the migrator and the seed script lock with the two-int form, `pg_advisory_lock(727274, 1)` and `(727274, 2)`. Those appear with `objsubid = 2`, so they never match a job's bigint key above, and a job lock never blocks a migration (`test/health.test.ts`).

The rules are checked in this order. The first match wins, so every job gets exactly one value.

| Order | `health` | Rule |
|---|---|---|
| 1 | `done` | status `completed` |
| 2 | `failed` | status `failed` |
| 3 | `queued` | status `created` (waiting for a slot, or for another job of the workspace) |
| 4 | `waiting_for_worker` | `in_progress`, no lock (turn given away, or worker crashed; picked up within `POLL_INTERVAL_MS`) |
| 5 | `stuck` | `in_progress`, lock held, `updated_at` older than `STUCK_AFTER_SEC` |
| 6 | `slow` | `in_progress`, lock held, recent rate below `SLOW_BELOW_ROWS_PER_SEC` |
| 7 | `progressing` | everything else that is `in_progress` |

**As built, rule 5** (`reports/fixes-regression.md`): "`updated_at` older than" is "no committed progress for longer than `STUCK_AFTER_SEC`", read from `job_history`, not from `jobs.updated_at`. Progress = processed (`total_items_completed + total_items_skipped`) changed. The time of the last progress is the `created_at` of the first `in_progress` row after the newest row whose processed differs from the job's current value; with no such row (no batch has committed), it is the selection row. Claims, lock-wait give-aways and `attempts` resets keep processed, so they do not reset it. Before, each lock-wait turn (5.4) wrote `jobs` about every 11 s, and a job blocked by an outside row lock stayed `slow` forever (`reports/07-regression-after-review.md` R-W06). One query on `job_history_job_id_id (job_id, id)`: a backward scan to the newest differing row, then a forward scan from it bounded by row comparisons `(job_id, id) > ($1, <id>)` and `<= ($1, max)`, so it starts and stops inside the job (0.1 ms, 5–7 buffers on a job with 20,003 rows; with a plain `job_id = $1 AND id > <id>` the planner took the primary key and filtered 29,603 rows). Test: `test/lock-wait.test.ts` ("shows stuck after STUCK_AFTER_SEC").

Recent rate = processed items now minus processed items in the newest `job_history` row that is at least `RATE_WINDOW_SEC` old, divided by the seconds between the two. Processed = `total_items_completed + total_items_skipped`. If no row is that old yet, the `in_progress` row is used. A lifetime average would hide a job that has stopped moving.

**As built** (`src/jobs/job-health.ts`, `reports/fixes-phase3.md`). Only `in_progress` rows of `job_history` are used. The base row is the first match of:

1. the newest row with processed > 0 that is at least `RATE_WINDOW_SEC` old;
2. else the first row with processed > 0 (the first batch commit);
3. else the oldest `in_progress` row (the selection), while no batch has committed.

Rate = (processed now − processed at the base) / seconds since the base, from the database clock. If the base is less than `min(10 s, RATE_WINDOW_SEC)` old, the rate is not judged and the job is `progressing`.

Why: the selection rows have processed = 0 and their time is the start of the selection transaction, so a base on them counted selection time as zero progress, and a healthy new job showed `slow` for its first seconds. A rate over a shorter span than 10 s is one batch more or less. The rules and their order are unchanged.

Trade-offs: a job blocked from its first batch shows `progressing` for up to 10 s, then `slow`, then `stuck` at `STUCK_AFTER_SEC`. A job resumed after a long pause can show `slow` for up to about `RATE_WINDOW_SEC` after it resumes. **As built:** a job resumed after more than `STUCK_AFTER_SEC` without a worker shows `stuck` from its claim until its first batch commits (one batch).

## 7. Settings

| Variable | Default |
|---|---|
| `BATCH_SIZE` | 500 |
| `SLICE_BATCHES` | 20 |
| `WORKER_SLOTS` | 4 |
| `BULK_ROWS_PER_SEC` | 2000 (0 = off) |
| `POLL_INTERVAL_MS` | 5000 |
| `STUCK_AFTER_SEC` | 60 |
| `SLOW_BELOW_ROWS_PER_SEC` | 200 |
| `LOCK_TIMEOUT_MS` | 2000 |
| `LOCK_RETRY_DELAY_MS` | 200 |
| `MAX_JOB_ITEMS` | 50000 |
| `MAX_ATTEMPTS` | 5 |
| `RATE_WINDOW_SEC` | 30 |
| `API_POOL_SIZE` / `WORKER_POOL_SIZE` | 20 / `WORKER_SLOTS` + 2 |

Defaults are starting points; the benchmark sets the final values.

**As built:** the benchmark kept every default (`BENCHMARKS.md`). Also read: `DATABASE_URL`, `PORT` (3000), and `TEST_DATABASE_URL` (tests). The 10 s minimum span for the health rate (section 6) is a constant, not a setting. Every setting must be an integer ≥ 0, and `BATCH_SIZE`, `POLL_INTERVAL_MS`, `WORKER_SLOTS`, `MAX_ATTEMPTS` and `MAX_JOB_ITEMS` ≥ 1; otherwise the process that reads it exits at start with a message naming the setting (`BATCH_SIZE=0` completed a job without moving anything). Settings are split by reader: `src/config/config.ts` (`DATABASE_URL`, all processes), `api-config.ts` (API) and `worker-config.ts` (worker, including the 60 s pacing check), so the API never parses a worker setting and the reverse (`reports/07-regression-after-review.md` X-03). With pacing on, `BATCH_SIZE / BULK_ROWS_PER_SEC` must be under 60 s: the pause before a batch is idle time, and the worker session's `idle_session_timeout` (60 s) would end the session and its job lock mid-turn.

## 8. Tests (end-to-end, real PostgreSQL)

| Test | Proves | Fails if removed |
|---|---|---|
| Same key twice, and 10 requests at once | One job, same `reference_id`, no `500` | Unique key, `ON CONFLICT` |
| Same key, different body | `422` | Filter column compare |
| Same key, `"1000"` vs `"1000.00"` | `200`, same job | Typed filter columns |
| New key, same filter and target, first job still active | `200`, same job | `jobs_one_active_per_filter` |
| Same filter again after the first job completed | `202`, new job | Partial rule (active jobs only) |
| Kill the worker with `SIGKILL` at ~60 %, start a new one | Every item has a final status; one history row per moved deal; counters match items | Batch transaction, advisory lock |
| Two workers on one job at once | Counters add up to `total_items` exactly; no double history | `pending` guard, advisory lock |
| Manual move after selection | Item `skipped` with `stage_changed`, person's stage kept | `from_stage_id` check |
| Person moves a selected deal into the target first | Item `skipped`, `already_in_target` | Skipped branch |
| Manual move while a selection transaction is open | The move returns without waiting for the selection | `FOR NO KEY UPDATE` |
| Filter matches more than `MAX_JOB_ITEMS` | Job `failed`, `too_many_matches`, no deal moved | Cap |
| Job whose batch always errors | Job `failed`, `attempts_exceeded` after `MAX_ATTEMPTS` | `attempts` |
| Second job in the same workspace | Stays `created` until the first finishes, then runs | One-in-progress rule, claim query |
| Deal created after submit | Not moved | `created_at <= job.created_at` |
| Job in workspace A, API calls in workspace B | B's requests succeed during A's job | Worker slots, separate pools |

**As built:** 34 tests in 10 files (`test/`): 16 tests for the 15 rows above, plus 18 added with the fixes, the code review and the regression fixes (`reports/fixes-code-review.md`, `reports/fixes-regression.md`), each seen failing without its fix or guard:

| Test | Proves |
|---|---|
| `GET /opportunities` with another workspace's `stage_id` | `404`; own empty stage `200` |
| Health of a new and a stopped job | Not `slow` while new; `slow`, then `stuck` when it stops |
| `SIGKILL` more than `MAX_ATTEMPTS` times, each after a committed batch | The job still completes |
| `created_to = X.123Z` | Selects a deal at `X.123456`; `X.124` and `X.122999` stay out |
| NUL byte in a deal name | `400 VALIDATION_FAILED`, nothing stored |
| `created_to` / `created_from` = `9999-12-31T23:00:00-14:00` | `400 VALIDATION_FAILED` (past year 9999 in UTC), not `500` |
| Filter without `stage_id` matching deals in two workspaces | Only the job's workspace is selected and moved |
| Two workers × 3 slots on one job | One advisory lock holder at a time, health `progressing`, exact result |
| Deal locked outside the worker, one slot | Another workspace's job completes meanwhile; the held job is not failed and completes after release |
| Worker with a setting at 0, or `BATCH_SIZE / BULK_ROWS_PER_SEC` ≥ 60 s | Exits at start with the setting named (2 tests) |
| Job lock on id 727274 while migrating | Migrate does not wait; its lock does not match a job in health |
| Same key and body after the job completed | `200`, same `reference_id`, one job |
| An open batch holds items, a second batch runs | The second waits, then takes the next items |
| Session `enable_seqscan = off` | Still `off` for the batch's job counter update |
| Deal locked `FOR UPDATE` after selection, `STUCK_AFTER_SEC=5` | Health `stuck` within a bound while held (lock-wait turns do not reset it); completes after release |
| Deal locked `FOR UPDATE` before submit, one slot | The selection gives the slot away: another workspace's job completes, the held job stays `created` without using attempts, then completes after release |
| API with bad worker-only settings | Starts and serves `/health` |

The SIGKILL resume test also checks `waiting_for_worker` while the worker is down, and the `pending` item list.

## 9. Folder layout

The repository root is the `high/` folder. `problem.pdf` stays out of git. **As built:** see `README.md` "Repository layout"; in addition `migrations/` holds `001_init.sql`, `002_speed_indexes.sql` and `003_jobs_list_index.sql`, `src/worker/` also has `job-write.ts`, `listener.ts` and `log.ts`, `test/` has 10 files and `helpers/`, and `reports/` holds the build, QA and performance reports.

```text
high/
├── docker-compose.yml  Dockerfile  package.json
├── README.md  DESIGN.md  LLD.md  BENCHMARKS.md
├── migrations/
├── src/
│   ├── main.ts  worker.ts  app.module.ts  worker.module.ts
│   ├── config/
│   ├── database/        pools, transaction helper, LISTEN client
│   ├── common/          workspace guard + in-memory cache, user header, errors
│   ├── stages/
│   ├── opportunities/   create, list, move, history writer
│   ├── jobs/            submit, list, detail, items, health
│   └── worker/          scheduler, claim, selection, batch, token-bucket
├── scripts/  seed.ts  bench/
└── test/     idempotency  resume  collision  isolation
```

## 10. Deviations from the original LLD

None changes a table, a column, a path, a header, a response shape or an error code.

| Section | Original | As built | Reason | Evidence |
|---|---|---|---|---|
| 3.5 | No speed indexes | Four indexes in migration 002, one in 003 | Each measured: stage list, pending read, item list, health base, job list | `reports/fixes-perf-1.md`, `reports/fixes-code-review.md` |
| 4.2 | `GET /health` → `200` | No headers; `503` when the database is down | It is the compose health check | `reports/build-api.md` 20 |
| 4.5 | `WHERE … ORDER BY id LIMIT OFFSET` | Stage row `LEFT JOIN LATERAL` the page | Another workspace's stage returned `200 []`; contract says `404` | `reports/fixes-phase3.md` C13 |
| 4.7 | Idempotency steps first | Stage checks (422) before step 1 | Build choice: validate before any write. Side effect stated in 4.7 | `reports/build-api.md` 14 |
| 4.10 | Join, then page | Page `job_items`, then join names | Page 200 joined 10,000 rows to return 50 | `reports/fixes-perf-1.md` 5 |
| 5.1 step 1 | `LISTEN` connection | Reconnects with backoff, wakes slots | A database restart must not stop wake-ups | `reports/build-worker.md`, `reports/fixes-phase4.md` 1 |
| 5.1 step 6, 5.4 | `attempts = 0` only at a clean turn end | Also on every committed batch and selection | A progressing job was failed after 5 crashes | `reports/fixes-phase4.md` 2, `reports/02-accuracy.md` F-02c |
| 5.1 step 7 | Destroy errored connections | Plus error listeners on every pool and client; `restart: unless-stopped` | `docker compose restart db` crashed api and worker | `reports/fixes-phase4.md` 1, `reports/02-accuracy.md` F-06 |
| 5.2 | `created_at <= $to` | `created_at < $to + interval '1 millisecond'` | µs storage vs ms API: the shown time did not match itself | `reports/fixes-phase4.md` 3, `reports/02-accuracy.md` G2-07 |
| 5.3 step 6 | `UPDATE … FROM unnest(…) … status = 'pending'` | Single-table update by id, `status NOT IN ('completed','skipped')`, `enable_seqscan` off for that statement | Plan depended on `job_items` statistics: about 3 s per batch after an earlier job; a 76 ms scan per early batch at 465,330 items | `reports/fixes-perf-1.md` 2, `reports/fixes-perf-2.md` 3 |
| 5.4 | Lock-timeout retry on the same connection | Retried on the same connection, destroyed at turn end; slot waits for a wake-up after other errors | Strict reading of 5.1 step 7; no hot retry loop | `reports/build-worker.md` 5, 7 |
| 5.4 | Token bucket | Capacity `max(BULK_ROWS_PER_SEC, BATCH_SIZE)` | A batch larger than the rate must still fit | `reports/build-worker.md` 8 |
| 5.2 | No `lock_timeout` in the selection | `LOCK_TIMEOUT_MS`; a lock conflict rolls back and gives the turn away like a batch's lock wait | An outside `FOR UPDATE` taken before submit held the slot while held | `reports/fixes-regression.md` 2, `reports/07-regression-after-review.md` X-01 |
| 6 | Base row = newest row ≥ window old, else the `in_progress` row | Ignore processed = 0 rows once a batch committed; base on the first batch commit; judge only after `min(10 s, RATE_WINDOW_SEC)` | A healthy new job showed `slow` for its first seconds | `reports/fixes-phase3.md`, `reports/01-functional-test.md` L1y |
| 6 rule 5 | `updated_at` older than `STUCK_AFTER_SEC` | No change in processed for `STUCK_AFTER_SEC`, read from `job_history` | Lock-wait turns wrote `jobs` every ~11 s: a blocked job never showed `stuck` | `reports/fixes-regression.md` 1, `reports/07-regression-after-review.md` R-W06 |
| 7 | One settings module | Shared, API and worker modules; each process validates only what it reads | A bad worker setting stopped the API | `reports/fixes-regression.md` 3, `reports/07-regression-after-review.md` X-03 |
| 8 | 15 rows | 34 tests (16 for the rows, 18 added) | One test per fixed defect or unguarded rule, each seen failing first | `reports/fixes-phase3.md`, `reports/fixes-phase4.md`, `reports/fixes-code-review.md`, `reports/fixes-regression.md` |
