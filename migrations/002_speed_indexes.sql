-- Speed indexes (LLD 3.5), chosen from reports/03-performance-1.md and measured in reports/fixes-perf-1.md.
-- Plain CREATE INDEX: migrations run in a transaction. On a live database, build them with CONCURRENTLY instead.

-- GET /opportunities (one stage of one workspace, in id order) and the selection's stage filter.
CREATE INDEX opportunities_workspace_stage_id ON opportunities (workspace_id, stage_id, id);

-- The batch's next-pending read: same key and order as the query, holds only unfinished items.
CREATE INDEX job_items_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending';

-- GET /jobs/{id}/items, ordered by item id.
CREATE INDEX job_items_job_id_id ON job_items (job_id, id);

-- Health rate base for GET /jobs/{id}: reads only the job's own history rows.
CREATE INDEX job_history_job_id_id ON job_history (job_id, id);
