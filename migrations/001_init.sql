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
