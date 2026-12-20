-- GET /jobs: one workspace's jobs, newest id first. Without it the list walks jobs_pkey across every workspace.
-- Plain CREATE INDEX: migrations run in a transaction. On a live database, build it with CONCURRENTLY instead.
CREATE INDEX jobs_workspace_id_id ON jobs (workspace_id, id);
