// Scenario D: database view. pg_stat_statements, lock-wait sampling, sizes, EXPLAIN (ANALYZE, BUFFERS)
// of the hot statements, and "what-if" indexes created inside a transaction that is rolled back.
import pg from 'pg';
import { DB_URL, withDb } from './lib.mjs';

export async function ensureExtension() {
  await withDb((c) => c.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements'));
}

export async function resetStatements() {
  await withDb(async (c) => {
    await c.query('SELECT pg_stat_statements_reset()');
    await c.query('SELECT pg_stat_reset()');
  });
}

export async function topStatements(limit = 15) {
  return withDb(async (c) => {
    const { rows } = await c.query(
      `SELECT calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms,
              round(max_exec_time::numeric, 1) AS max_ms, rows, shared_blks_hit, shared_blks_read,
              regexp_replace(query, '\\s+', ' ', 'g') AS query
       FROM pg_stat_statements
       WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'bulk')
         AND query NOT ILIKE '%pg_stat_activity%' AND query NOT ILIKE '%pg_stat_statements%'
         AND query NOT IN ('BEGIN', 'COMMIT', 'ROLLBACK')
       ORDER BY total_exec_time DESC LIMIT $1`,
      [limit],
    );
    return rows;
  });
}

/** Table scans seen by pg_stat_user_tables since the last reset. */
export async function tableScans() {
  return withDb(async (c) => (await c.query(
    `SELECT relname, seq_scan, seq_tup_read, idx_scan, idx_tup_fetch, n_tup_ins, n_tup_upd, n_dead_tup
     FROM pg_stat_user_tables ORDER BY seq_tup_read DESC`,
  )).rows);
}

/** Samples sessions waiting on a lock every intervalMs. Returns stop() -> summary. */
export function lockSampler(intervalMs = 100) {
  const client = new pg.Client({ connectionString: DB_URL, application_name: 'bench-locks' });
  let timer = null;
  let samples = 0;
  let samplesWithWait = 0;
  let maxWaiting = 0;
  const byQuery = new Map();
  const ready = client.connect().then(() => {
    timer = setInterval(async () => {
      try {
        const { rows } = await client.query(
          `SELECT application_name, wait_event, left(regexp_replace(query, '\\s+', ' ', 'g'), 90) AS q
           FROM pg_stat_activity WHERE datname = 'bulk' AND wait_event_type = 'Lock'`,
        );
        samples++;
        if (rows.length) samplesWithWait++;
        maxWaiting = Math.max(maxWaiting, rows.length);
        for (const r of rows) {
          const k = `${r.application_name} | ${r.wait_event} | ${r.q}`;
          byQuery.set(k, (byQuery.get(k) ?? 0) + 1);
        }
      } catch {
        // sampling is best effort
      }
    }, intervalMs);
  });
  return async () => {
    await ready;
    clearInterval(timer);
    await client.end();
    return { intervalMs, samples, samplesWithWait, maxWaiting, waiting: Object.fromEntries([...byQuery].sort((a, b) => b[1] - a[1])) };
  };
}

export async function sizes() {
  return withDb(async (c) => (await c.query(
    `SELECT c.relname, c.relkind, t.relname AS table_name, c.reltuples::bigint AS est_rows,
            pg_size_pretty(pg_relation_size(c.oid)) AS size, pg_relation_size(c.oid) AS bytes
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
     LEFT JOIN pg_index i ON i.indexrelid = c.oid
     LEFT JOIN pg_class t ON t.oid = i.indrelid
     WHERE c.relkind IN ('r', 'i')
     ORDER BY pg_relation_size(c.oid) DESC`,
  )).rows);
}

async function explain(c, sql, params) {
  const { rows } = await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  return rows.map((r) => r['QUERY PLAN']);
}

const LIST_SQL = `
  SELECT d.id, d.name, d.value, d.stage_id, s.name AS stage_name, d.status,
         d.created_by, d.updated_by, d.created_at, d.updated_at
  FROM stages s
  LEFT JOIN LATERAL (
    SELECT o.id, o.name, o.value, o.stage_id, o.status, o.created_by, o.updated_by, o.created_at, o.updated_at
    FROM opportunities o
    WHERE o.workspace_id = $1 AND o.stage_id = $2
    ORDER BY o.id
    LIMIT $3 OFFSET $4
  ) d ON true
  WHERE s.id = $2 AND s.workspace_id = $1`;

const SELECTION_SQL = `
  INSERT INTO job_items (job_id, opportunity_id, from_stage_id)
  SELECT $1, o.id, o.stage_id
  FROM opportunities o
  WHERE o.workspace_id = $2
    AND o.created_at <= now()
    AND o.stage_id <> $3
    AND o.stage_id = $4::bigint
    AND o.status = $5::text
  ORDER BY o.id
  LIMIT 50001`;

const PENDING_SQL = `
  SELECT id, opportunity_id, from_stage_id
  FROM job_items
  WHERE job_id = $1 AND status = 'pending'
  ORDER BY opportunity_id
  LIMIT 500
  FOR UPDATE`;

const RATE_BASE_SQL = `
  SELECT processed, extract(epoch FROM now() - created_at)::float8 AS secs
  FROM (
    (SELECT total_items_completed + total_items_skipped AS processed, created_at, 1 AS pref
     FROM job_history
     WHERE job_id = $1 AND status = 'in_progress' AND total_items_completed + total_items_skipped > 0
       AND created_at <= now() - make_interval(secs => $2)
     ORDER BY created_at DESC, id DESC LIMIT 1)
    UNION ALL
    (SELECT total_items_completed + total_items_skipped, created_at, 2
     FROM job_history
     WHERE job_id = $1 AND status = 'in_progress' AND total_items_completed + total_items_skipped > 0
     ORDER BY id LIMIT 1)
    UNION ALL
    (SELECT total_items_completed + total_items_skipped, created_at, 3
     FROM job_history
     WHERE job_id = $1 AND status = 'in_progress'
     ORDER BY id LIMIT 1)
  ) base
  ORDER BY pref LIMIT 1`;

/**
 * EXPLAIN (ANALYZE, BUFFERS) of the hot statements, everything inside transactions that are rolled back.
 * large/small: { id } workspaces. filter/target as used by the bulk job.
 */
export async function explainSuite({ large, small, filter, target }) {
  return withDb(async (c) => {
    const out = {};
    const stageOf = async (wsId, sortOrder) =>
      (await c.query('SELECT id FROM stages WHERE workspace_id = $1 AND sort_order = $2', [wsId, sortOrder])).rows[0].id;

    // 1. Selection and the batch's pending-item read at 0 % and 90 % progress, without and with candidate indexes.
    for (const variant of ['as_is', 'idx_job_items_pending_opp', 'idx_job_items_pending_id_per_design', 'idx_opp_ws_stage_id']) {
      await c.query('BEGIN');
      if (variant === 'idx_job_items_pending_opp') {
        await c.query(`CREATE INDEX bench_ji_pending ON job_items (job_id, opportunity_id) WHERE status = 'pending'`);
      } else if (variant === 'idx_job_items_pending_id_per_design') {
        await c.query(`CREATE INDEX bench_ji_pending ON job_items (job_id, id) WHERE status = 'pending'`);
      } else if (variant === 'idx_opp_ws_stage_id') {
        await c.query('CREATE INDEX bench_opp_ws_stage ON opportunities (workspace_id, stage_id, id)');
        await c.query('ANALYZE opportunities');
      }
      const job = (
        await c.query(
          `INSERT INTO jobs (workspace_id, idempotency_key, filter_stage_id, filter_status, target_stage_id, status, created_by)
           VALUES ($1, gen_random_uuid(), $2, $3, $4, 'completed', 1) RETURNING id`,
          [large.id, filter.stage_id, filter.status, target],
        )
      ).rows[0].id;
      const v = {};
      v.selection = await explain(c, SELECTION_SQL, [job, large.id, target, filter.stage_id, filter.status]);
      await c.query('ANALYZE job_items');
      v.pendingAt0pct = await explain(c, PENDING_SQL, [job]);
      const p90 = (await c.query(
        `SELECT percentile_disc(0.9) WITHIN GROUP (ORDER BY opportunity_id) AS p FROM job_items WHERE job_id = $1`, [job],
      )).rows[0].p;
      await c.query(`UPDATE job_items SET status = 'completed' WHERE job_id = $1 AND opportunity_id < $2`, [job, p90]);
      v.pendingAt90pct = await explain(c, PENDING_SQL, [job]);
      // Batch writes for 500 deals.
      const ids = (await c.query(`SELECT opportunity_id FROM job_items WHERE job_id = $1 AND status = 'pending' ORDER BY opportunity_id LIMIT 500`, [job])).rows.map((r) => r.opportunity_id);
      v.batchLockDeals = await explain(c, 'SELECT id, stage_id, status FROM opportunities WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE', [ids]);
      v.batchUpdateDeals = await explain(c, 'UPDATE opportunities SET stage_id = $1, updated_by = 1, updated_at = now() WHERE id = ANY($2::bigint[])', [target, ids]);
      await c.query('ROLLBACK');
      out[`selection_and_batch__${variant}`] = v;
      if (variant === 'idx_job_items_pending_id_per_design' || variant === 'idx_job_items_pending_opp') {
        // only the pending read changes with these indexes
        delete v.selection;
        delete v.batchLockDeals;
        delete v.batchUpdateDeals;
      }
      if (variant === 'idx_opp_ws_stage_id') {
        delete v.pendingAt0pct;
        delete v.pendingAt90pct;
        delete v.batchLockDeals;
        delete v.batchUpdateDeals;
      }
    }

    // 1b. Batch's job_items UPDATE when job_items statistics were last gathered while every item was finished
    // (the normal state after any earlier job). Reproduced inside one rolled-back transaction:
    // 300 finished items of an old job -> ANALYZE -> selection of the new job -> the UPDATE for its first 500 items.
    for (const variant of ['as_is', 'rewrite_id_any', 'analyze_after_selection']) {
      await c.query('BEGIN');
      const mk = async (status) => (await c.query(
        `INSERT INTO jobs (workspace_id, idempotency_key, filter_stage_id, filter_status, target_stage_id, status, created_by)
         VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, 1) RETURNING id`,
        [large.id, filter.stage_id, filter.status, target, status])).rows[0].id;
      const old = await mk('completed');
      await c.query(
        `INSERT INTO job_items (job_id, opportunity_id, from_stage_id, status)
         SELECT $1, id, stage_id, 'completed' FROM opportunities WHERE workspace_id = $2 ORDER BY id LIMIT 300`, [old, large.id]);
      await c.query('ANALYZE job_items');
      const job = await mk('completed');
      // New Lead + open: always > 50,000 deals, so the new job gets 50,001 pending items even after earlier runs.
      await c.query(SELECTION_SQL, [job, large.id, target, await stageOf(large.id, 1), 'open']);
      if (variant === 'analyze_after_selection') await c.query('ANALYZE job_items');
      const first = (await c.query(`SELECT id FROM job_items WHERE job_id = $1 ORDER BY opportunity_id LIMIT 500`, [job])).rows.map((r) => r.id);
      const sql = variant === 'rewrite_id_any'
        ? `UPDATE job_items ji SET status = u.status, remark = u.remark, updated_at = now()
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u(id, status, remark)
           WHERE ji.id = u.id AND ji.id = ANY($1::bigint[]) AND ji.status = 'pending' RETURNING ji.status`
        : `UPDATE job_items ji SET status = u.status, remark = u.remark, updated_at = now()
           FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u(id, status, remark)
           WHERE ji.id = u.id AND ji.status = 'pending' RETURNING ji.status`;
      out[`job_items_update_after_stale_stats__${variant}`] = await explain(c, sql, [first, first.map(() => 'completed'), first.map(() => null)]);
      await c.query('ROLLBACK');
    }

    // 2. List queries (GET /opportunities), as is and with opportunities (workspace_id, stage_id, id).
    const bigStage = await stageOf(large.id, 1);
    const sparseStage = await stageOf(large.id, 9);
    const smallStage = await stageOf(small.id, 1);
    const cases = {
      large_stage1_page1: [large.id, bigStage, 51, 0],
      large_stage1_page200: [large.id, bigStage, 51, 199 * 50],
      large_stage9_page1: [large.id, sparseStage, 51, 0],
      large_stage9_page100: [large.id, sparseStage, 51, 99 * 50],
      small_last_ws_stage1_page1: [small.id, smallStage, 51, 0],
    };
    for (const variant of ['as_is', 'idx_opp_ws_stage_id']) {
      await c.query('BEGIN');
      if (variant !== 'as_is') {
        await c.query('CREATE INDEX bench_opp_ws_stage ON opportunities (workspace_id, stage_id, id)');
        await c.query('ANALYZE opportunities');
      }
      const v = {};
      for (const [name, params] of Object.entries(cases)) v[name] = await explain(c, LIST_SQL, params);
      await c.query('ROLLBACK');
      out[`list__${variant}`] = v;
    }

    // 3. Health query (GET /jobs/{id} while in progress) on the newest job, as is and with job_history (job_id, id).
    const lastJob = (await c.query('SELECT id FROM jobs ORDER BY id DESC LIMIT 1')).rows[0]?.id;
    if (lastJob) {
      for (const variant of ['as_is', 'idx_job_history_job_id']) {
        await c.query('BEGIN');
        if (variant !== 'as_is') await c.query('CREATE INDEX bench_jh ON job_history (job_id, id)');
        out[`health_rate_base__${variant}`] = await explain(c, RATE_BASE_SQL, [lastJob, 30]);
        await c.query('ROLLBACK');
      }
    }
    await c.query('ANALYZE opportunities, job_items');
    return out;
  });
}
