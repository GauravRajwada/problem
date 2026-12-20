# Bulk Stage Move — Low Level Design

Status: final for implementation. Read with `DESIGN.md` (the why) and `README.md` (assumptions, how to run).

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
| `GET /health` | Liveness for docker compose | `200` |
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

1. On start: one dedicated connection runs `LISTEN jobs`. This connection has no idle timeout, because a listening connection counts as idle and would be cut. Start `WORKER_SLOTS` slots. A timer runs every `POLL_INTERVAL_MS`.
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
7. A connection that has had any error is destroyed (`client.release(err)`), never returned to the pool. A pooled connection could otherwise keep a session lock it should not have.

### 5.2 Selection (job is `created`), one transaction

1. `UPDATE jobs SET status = 'in_progress', updated_by = NULL, updated_at = now() WHERE id = $job_id`. This is the first statement. If it breaks `jobs_one_in_progress_per_workspace`, another job of the workspace got there first: roll back, set `attempts = 0`, unlock, try the next candidate. The refusal costs about 1 ms, before any deal is read.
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

3. More than `MAX_JOB_ITEMS` rows inserted: roll back. In a new transaction set `failed`, `remark = 'too_many_matches: more than <MAX_JOB_ITEMS>'`, `attempts = 0`, insert history, unlock. Nothing was moved.
4. 0 rows: set `completed`, `total_items = 0`, `attempts = 0`, insert history, commit, unlock.
5. Otherwise: set `total_items = <inserted rows>`, insert `job_history`, commit. Continue to batches with the same lock.

### 5.3 Batch (job is `in_progress`), one transaction

1. `SET LOCAL lock_timeout = '2s'`.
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

7. Add the counts from the `RETURNING` rows (never from the planned list) to the `jobs` counters; set `updated_by = NULL`, `updated_at`; insert `job_history`. Commit. Counters therefore cannot pass `total_items`.
8. No pending items: set `completed`, `attempts = 0`, insert `job_history`, commit, unlock.

Three guards stop a double move: the advisory lock (one worker per job), the `pending` check in steps 2 and 6, and the unique index `opportunity_history_one_per_job`.

### 5.4 Errors, rotation, pacing

- Lock timeout or deadlock: roll back, wait `LOCK_RETRY_DELAY_MS`, retry the batch on the same connection. It still holds the job lock.
- Any other error: roll back, destroy the connection (the job lock goes with it) and drop the job. `attempts` stays raised. The next claim continues. After `MAX_ATTEMPTS` claims in a row without a clean end, the job becomes `failed` (section 5.1 step 4).
- After `SLICE_BATCHES` batches: `attempts = 0`, `pg_advisory_unlock(id)`, return the connection, claim again (oldest `updated_at` first), so jobs take turns.
- Before each batch the slot takes `BATCH_SIZE` tokens from a per-job token bucket refilled at `BULK_ROWS_PER_SEC`. The bucket lives in worker memory. A restart, or a turn taken by another worker process, starts with a full bucket (DESIGN section 5).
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

Recent rate = processed items now minus processed items in the newest `job_history` row that is at least `RATE_WINDOW_SEC` old, divided by the seconds between the two. Processed = `total_items_completed + total_items_skipped`. If no row is that old yet, the `in_progress` row is used. A lifetime average would hide a job that has stopped moving.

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

## 9. Folder layout

The repository root is the `high/` folder. `problem.pdf` stays out of git.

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
