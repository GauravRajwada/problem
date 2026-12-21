// EXPLAIN (ANALYZE, BUFFERS) cases for the first performance fixes. Every case runs in a transaction that is rolled
// back; "idx" variants create or drop the migration 002 indexes inside that transaction, so the script gives the
// same cases on a stack with or without migration 002. Needs a completed job of 40,000+ items (run `bulk` first).
//   node scripts/bench/explain-fixes.mjs [--repeat 3]
import { saveResult, withDb } from './lib.mjs';

const REPEAT = Number(process.argv[process.argv.indexOf('--repeat') + 1] || 3);

const IDX = {
  opportunities_workspace_stage_id: 'opportunities (workspace_id, stage_id, id)',
  job_items_pending: `job_items (job_id, opportunity_id) WHERE status = 'pending'`,
  job_items_job_id_id: 'job_items (job_id, id)',
  job_history_job_id_id: 'job_history (job_id, id)',
};

async function setIndexes(c, wanted) {
  for (const [name, def] of Object.entries(IDX)) {
    if (wanted.includes(name)) await c.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${def}`);
    else await c.query(`DROP INDEX IF EXISTS ${name}`);
  }
}

async function explain(c, sql, params) {
  const { rows } = await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  return rows.map((r) => r['QUERY PLAN']);
}

const execMs = (plan) => Number(plan.find((l) => l.startsWith('Execution Time')).match(/[\d.]+/)[0]);
const keyLines = (plan) =>
  plan.filter((l) => /Execution Time|Trigger for|Nested Loop|Hash Join|Seq Scan|Index Scan|Index Only|Bitmap|Rows Removed|Sort Method/.test(l)).map((l) => l.trim());

const OLD_ITEM_UPDATE = `
  UPDATE job_items ji
  SET status = u.status, remark = u.remark, updated_at = now()
  FROM unnest($1::bigint[], $2::text[], $3::text[]) AS u(id, status, remark)
  WHERE ji.id = u.id AND ji.status = 'pending'
  RETURNING ji.status`;

const NEW_ITEM_UPDATE = `
  UPDATE job_items
  SET status = CASE WHEN id = ANY($2::bigint[]) THEN 'skipped' ELSE 'completed' END,
      remark = ($3::text[])[array_position($2::bigint[], id)],
      updated_at = now()
  WHERE id = ANY($1::bigint[]) AND status = 'pending'
  RETURNING status`;

const SELECTION = `
  INSERT INTO job_items (job_id, opportunity_id, from_stage_id)
  SELECT $1, o.id, o.stage_id
  FROM opportunities o
  WHERE o.workspace_id = $2 AND o.created_at <= now() AND o.stage_id <> $3 AND o.stage_id = $4::bigint AND o.status = 'open'
  ORDER BY o.id
  LIMIT 50001`;

const OLD_ITEMS_LIST = `
  SELECT ji.id, ji.opportunity_id, o.name AS opportunity_name, ji.from_stage_id, s.name AS from_stage_name,
         ji.status, ji.remark, ji.updated_at
  FROM job_items ji
  JOIN opportunities o ON o.id = ji.opportunity_id
  JOIN stages s ON s.id = ji.from_stage_id
  WHERE ji.job_id = $1 AND ($2::text IS NULL OR ji.status = $2)
  ORDER BY ji.id
  LIMIT $3 OFFSET $4`;

const NEW_ITEMS_LIST = `
  SELECT ji.id, ji.opportunity_id, o.name AS opportunity_name, ji.from_stage_id, s.name AS from_stage_name,
         ji.status, ji.remark, ji.updated_at
  FROM (
    SELECT id, opportunity_id, from_stage_id, status, remark, updated_at
    FROM job_items
    WHERE job_id = $1 AND ($2::text IS NULL OR status = $2)
    ORDER BY id
    LIMIT $3 OFFSET $4
  ) ji
  JOIN opportunities o ON o.id = ji.opportunity_id
  JOIN stages s ON s.id = ji.from_stage_id
  ORDER BY ji.id`;

const RATE_BASE = `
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

async function main() {
  const out = {};
  await withDb(async (c) => {
    const ws = (await c.query(`SELECT id FROM workspaces WHERE name = 'Large workspace'`)).rows[0].id;
    const stage = async (sort) => (await c.query('SELECT id FROM stages WHERE workspace_id = $1 AND sort_order = $2', [ws, sort])).rows[0].id;
    const newLead = await stage(1);
    const target = await stage(6);
    const doneJob = (await c.query(`SELECT id, total_items FROM jobs WHERE workspace_id = $1 AND total_items > 40000 AND status = 'completed' ORDER BY id DESC LIMIT 1`, [ws])).rows[0];
    if (!doneJob) throw new Error('needs a completed job of 40,000+ items: run `node scripts/bench/run.mjs bulk` first');
    const mkJob = async () => (await c.query(
      `INSERT INTO jobs (workspace_id, idempotency_key, filter_stage_id, filter_status, target_stage_id, status, created_by)
       VALUES ($1, gen_random_uuid(), $2, 'open', $3, 'completed', 1) RETURNING id`, [ws, newLead, target])).rows[0].id;
    const record = (name, plan, extra = {}) => {
      (out[name] ??= []).push({ ms: execMs(plan), ...extra, lines: keyLines(plan) });
    };

    // 1. Batch item update when job_items statistics were gathered while every item was finished (the state after
    //    any earlier job): 300 finished items -> ANALYZE -> selection of 50,001 pending -> update of the first 500.
    const itemCases = [
      ['item_update__old_stmt__no_002', [], 'old', 'none'],
      ['item_update__old_stmt__002', Object.keys(IDX), 'old', 'none'],
      ['item_update__new_stmt__no_002', [], 'new', 'none'],
      ['item_update__new_stmt__002', Object.keys(IDX), 'new', 'none'],
      ['item_update__new_stmt__002__all_500_skipped', Object.keys(IDX), 'new', 'all'],
      ['item_update__old_stmt__no_002__analyze_after_selection', [], 'old', 'analyze'],
    ];
    for (const [name, idx, stmt, mode] of itemCases) {
      for (let r = 0; r < REPEAT; r++) {
        await c.query('BEGIN');
        await setIndexes(c, idx);
        const old = await mkJob();
        await c.query(
          `INSERT INTO job_items (job_id, opportunity_id, from_stage_id, status)
           SELECT $1, id, stage_id, 'completed' FROM opportunities WHERE workspace_id = $2 ORDER BY id LIMIT 300`, [old, ws]);
        await c.query('ANALYZE job_items');
        const job = await mkJob();
        await c.query(SELECTION, [job, ws, target, newLead]);
        let analyzeMs;
        if (mode === 'analyze') {
          const t0 = performance.now();
          await c.query('ANALYZE job_items');
          analyzeMs = Math.round((performance.now() - t0) * 10) / 10;
        }
        const ids = (await c.query(`SELECT id FROM job_items WHERE job_id = $1 ORDER BY opportunity_id LIMIT 500`, [job])).rows.map((x) => x.id);
        const plan = stmt === 'old'
          ? await explain(c, OLD_ITEM_UPDATE, [ids, ids.map(() => 'completed'), ids.map(() => null)])
          : mode === 'all'
            ? await explain(c, NEW_ITEM_UPDATE, [ids, ids, ids.map((id) => `stage_changed: expected 1, found ${id % 12}`)])
            : await explain(c, NEW_ITEM_UPDATE, [ids, [], []]);
        record(name, plan, analyzeMs === undefined ? {} : { analyzeMs });
        await c.query('ROLLBACK');
      }
    }

    // 2. Selection (New Lead + open, capped at 50,001 rows) with and without the 002 indexes, repeated: the FK
    //    triggers and the index inserts are in the plan.
    for (const [name, idx] of [['selection__no_002', []], ['selection__002', Object.keys(IDX)]]) {
      for (let r = 0; r < REPEAT; r++) {
        await c.query('BEGIN');
        await setIndexes(c, idx);
        if (idx.length) await c.query('ANALYZE opportunities');
        const job = await mkJob();
        record(name, await explain(c, SELECTION, [job, ws, target, newLead]));
        await c.query('ROLLBACK');
      }
    }

    // 3. Batch deal update (500 deals, stage change) with and without opportunities (workspace_id, stage_id, id).
    for (const [name, idx] of [['deal_update_500__no_002', []], ['deal_update_500__002', Object.keys(IDX)]]) {
      for (let r = 0; r < REPEAT; r++) {
        await c.query('BEGIN');
        await setIndexes(c, idx);
        const ids = (await c.query(
          `SELECT id FROM opportunities WHERE workspace_id = $1 AND stage_id = $2 ORDER BY id OFFSET $3 LIMIT 500`, [ws, newLead, 500 * r])).rows.map((x) => x.id);
        record(name, await explain(c, 'UPDATE opportunities SET stage_id = $1, updated_by = 1, updated_at = now() WHERE id = ANY($2::bigint[])', [target, ids]));
        await c.query('ROLLBACK');
      }
    }

    // 4. GET /jobs/{id}/items on the completed bulk job: old and new query shape, with and without job_items (job_id, id).
    const pages = { page1: [null, 51, 0], page200: [null, 51, 199 * 50], skipped_page1: ['skipped', 51, 0] };
    for (const [variant, idx] of [['no_002', []], ['002', Object.keys(IDX)]]) {
      for (const [shape, sql] of [['old_shape', OLD_ITEMS_LIST], ['new_shape', NEW_ITEMS_LIST]]) {
        for (const [p, [status, limit, offset]] of Object.entries(pages)) {
          for (let r = 0; r < REPEAT; r++) {
            await c.query('BEGIN');
            await setIndexes(c, idx);
            record(`items__${shape}__${p}__${variant}`, await explain(c, sql, [doneJob.id, status, limit, offset]));
            await c.query('ROLLBACK');
          }
        }
      }
    }

    // 4b. Same, for a newer job whose items come after 300,000 items of six earlier jobs (job_items is never trimmed).
    for (const [variant, idx] of [['no_002', []], ['002', Object.keys(IDX)]]) {
      await c.query('BEGIN');
      await setIndexes(c, []);
      for (let j = 0; j < 6; j++) {
        await c.query(
          `INSERT INTO job_items (job_id, opportunity_id, from_stage_id, status)
           SELECT $1, id, stage_id, 'completed' FROM opportunities WHERE workspace_id = $2 ORDER BY id LIMIT 50000`, [await mkJob(), ws]);
      }
      const job = await mkJob();
      await c.query(SELECTION, [job, ws, target, newLead]);
      await setIndexes(c, idx);
      await c.query('ANALYZE job_items');
      for (const [shape, sql] of [['old_shape', OLD_ITEMS_LIST], ['new_shape', NEW_ITEMS_LIST]]) {
        for (const [p, [status, limit, offset]] of Object.entries(pages)) {
          for (let r = 0; r < REPEAT; r++) record(`items_after_300k_older__${shape}__${p}__${variant}`, await explain(c, sql, [job, status, limit, offset]));
        }
      }
      await c.query('ROLLBACK');
    }

    // 5. Health rate base with 10,000 earlier jobs of 110 history rows each (1.1 M rows), for the bulk job.
    for (const [name, idx] of [['health_rate_base_1_1M_history__no_002', []], ['health_rate_base_1_1M_history__002', Object.keys(IDX)]]) {
      await c.query('BEGIN');
      await setIndexes(c, []);
      await c.query(
        `WITH j AS (
           INSERT INTO jobs (workspace_id, idempotency_key, filter_stage_id, target_stage_id, status, created_by)
           SELECT $1, gen_random_uuid(), $2, $3, 'completed', 1 FROM generate_series(1, 10000) RETURNING id)
         INSERT INTO job_history (job_id, status, attempts, total_items, total_items_completed, total_items_skipped, created_at)
         SELECT j.id, 'in_progress', 0, 50000, g * 500, 0, now() - interval '1 day' + g * interval '250 ms' FROM j, generate_series(1, 110) g`,
        [ws, newLead, target]);
      await setIndexes(c, idx);
      await c.query('ANALYZE job_history');
      for (let r = 0; r < REPEAT; r++) record(name, await explain(c, RATE_BASE, [doneJob.id, 30]));
      await c.query('ROLLBACK');
    }
  });
  const summary = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.map((x) => x.ms)]));
  const result = { cmd: 'explain-fixes', repeat: REPEAT, summary, cases: out };
  console.log(JSON.stringify(result, null, 2));
  saveResult('explain-fixes', result);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
