// EXPLAIN (ANALYZE, BUFFERS) cases for the second performance fix: the batch's `UPDATE job_items`, as shipped before
// round 2 ("by_id", guard `status = 'pending'`) and with the guard written as "not final yet" ("not_final",
// `status NOT IN ('completed', 'skipped')`, the same rows under the CHECK on job_items.status). Each setup runs
// in a transaction that is rolled back; each statement runs under a savepoint that is rolled back.
// Setups: job_items never analyzed ("none", a new database; only on a stack where job_items has no statistics
// yet, e.g. right after `run.mjs fresh`), statistics taken while only finished items existed ("stale", the state
// after any earlier job), or right after the selection ("fresh"); jobs of 50,000 and 500,000 items; "early" = every item pending, "late" =
// the first 90 % already finished (inserted as finished, the state after vacuum).
//   node scripts/bench/explain-fixes-2.mjs [--repeat 3]
import { saveResult, withDb } from './lib.mjs';

const REPEAT = Number(process.argv[process.argv.indexOf('--repeat') + 1] || 3);

const BY_ID = `
  UPDATE job_items
  SET status = CASE WHEN id = ANY($2::bigint[]) THEN 'skipped' ELSE 'completed' END,
      remark = ($3::text[])[array_position($2::bigint[], id)],
      updated_at = now()
  WHERE id = ANY($1::bigint[]) AND status = 'pending'
  RETURNING status`;

const NOT_FINAL = `
  UPDATE job_items
  SET status = CASE WHEN id = ANY($2::bigint[]) THEN 'skipped' ELSE 'completed' END,
      remark = ($3::text[])[array_position($2::bigint[], id)],
      updated_at = now()
  WHERE id = ANY($1::bigint[]) AND status NOT IN ('completed', 'skipped')
  RETURNING status`;

const PENDING = `
  SELECT id, opportunity_id FROM job_items
  WHERE job_id = $1 AND status = 'pending' ORDER BY opportunity_id LIMIT 500 FOR UPDATE`;

const execMs = (plan) => Number(plan.find((l) => l.startsWith('Execution Time')).match(/[\d.]+/)[0]);
const keyLines = (plan) =>
  plan.filter((l) => /Execution Time|Trigger for|Seq Scan|Index Scan|Index Only|Bitmap|Rows Removed|Index Cond|Buffers: shared/.test(l)).map((l) => l.trim());

async function main() {
  const out = {};
  await withDb(async (c) => {
    const ws = (await c.query(`SELECT id FROM workspaces WHERE name = 'Large workspace'`)).rows[0].id;
    const stage = async (sort) => (await c.query('SELECT id FROM stages WHERE workspace_id = $1 AND sort_order = $2', [ws, sort])).rows[0].id;
    const newLead = await stage(1);
    const target = await stage(6);
    const mkJob = async () => (await c.query(
      `INSERT INTO jobs (workspace_id, idempotency_key, filter_stage_id, target_stage_id, status, created_by)
       VALUES ($1, gen_random_uuid(), $2, $3, 'completed', 1) RETURNING id`, [ws, newLead, target])).rows[0].id;

    const analyzed = (await c.query(
      `SELECT last_analyze IS NOT NULL OR last_autoanalyze IS NOT NULL AS yes FROM pg_stat_user_tables WHERE relname = 'job_items'`)).rows[0].yes;
    // ANALYZE writes relpages/reltuples even when its transaction rolls back, so "none" must run first.
    for (const stats of analyzed ? ['stale', 'fresh'] : ['none', 'stale', 'fresh']) {
      for (const size of [50000, 500000]) {
        for (const phase of ['early', 'late']) {
          await c.query('BEGIN');
          const old = await mkJob();
          await c.query(
            `INSERT INTO job_items (job_id, opportunity_id, from_stage_id, status)
             SELECT $1, id, stage_id, 'completed' FROM opportunities WHERE workspace_id = $2 ORDER BY id LIMIT 300`, [old, ws]);
          if (stats !== 'none') await c.query('ANALYZE job_items');
          const job = await mkJob();
          const available = (await c.query(
            'SELECT count(*)::int AS n FROM opportunities WHERE workspace_id = $1 AND stage_id <> $2', [ws, target])).rows[0].n;
          const finished = phase === 'late' ? Math.floor(Math.min(size, available) * 0.9) : 0;
          const inserted = await c.query(
            `INSERT INTO job_items (job_id, opportunity_id, from_stage_id, status)
             SELECT $1, id, stage_id, CASE WHEN row_number() OVER (ORDER BY id) <= $3 THEN 'completed' ELSE 'pending' END
             FROM opportunities WHERE workspace_id = $2 AND stage_id <> $4 ORDER BY id LIMIT $5`,
            [job, ws, finished, target, size]);
          if (stats === 'fresh') await c.query('ANALYZE job_items');
          const batch = (await c.query(PENDING, [job])).rows;
          const ids = batch.map((r) => r.id);
          for (let r = 0; r < REPEAT; r++) {
            for (const [name, sql, noSeq] of [['by_id', BY_ID, false], ['not_final', NOT_FINAL, false], ['not_final_noseq', NOT_FINAL, true]]) {
              await c.query('SAVEPOINT s');
              if (noSeq) await c.query(`SELECT set_config('enable_seqscan', 'off', true)`);
              const plan = (await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, [ids, [], []])).rows.map((x) => x['QUERY PLAN']);
              await c.query('ROLLBACK TO SAVEPOINT s');
              (out[`${stats}__${size}__${phase}__${name}`] ??= []).push({ ms: execMs(plan), items: inserted.rowCount, finished, lines: keyLines(plan) });
            }
          }
          await c.query('ROLLBACK');
        }
      }
    }
  });
  const summary = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.map((x) => x.ms)]));
  const result = { cmd: 'explain-fixes-2', repeat: REPEAT, summary, cases: out };
  console.log(JSON.stringify(result, null, 2));
  saveResult('explain-fixes-2', result);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
