// Scenario A (bulk move) and C (kill and resume) building blocks.
import { compose, http, now, sleep, uuid, withDb } from './lib.mjs';

export const PENDING_SELECT = `
  SELECT id, opportunity_id, from_stage_id
  FROM job_items
  WHERE job_id = $1 AND status = 'pending'
  ORDER BY opportunity_id
  LIMIT 500
  FOR UPDATE`;

/** Exact count the selection would take now (same predicate as src/worker/selection.ts). */
export async function countMatches(wsId, filter, target) {
  return withDb(async (c) => {
    const { rows } = await c.query(
      `SELECT count(*)::int AS n FROM opportunities o
       WHERE o.workspace_id = $1 AND o.stage_id <> $2 AND o.stage_id = $3 AND o.status = $4`,
      [wsId, target, filter.stage_id, filter.status],
    );
    return rows[0].n;
  });
}

/**
 * Submits one job and polls GET /jobs/{id} until it ends.
 * kill: { atFraction, downMs } SIGKILLs the worker container when processed/total >= atFraction,
 * waits downMs, then starts it again.
 */
export async function runBulk({ ws, filter, target, pollMs = 200, kill = null, onSubmitted = null }) {
  const key = uuid();
  const tSubmit = now();
  const wallSubmit = Date.now();
  const sub = await http('POST', '/jobs', { ws: ws.ref, key, body: { filter, target_stage_id: target } });
  if (sub.status !== 202) throw new Error(`submit failed: ${sub.status} ${JSON.stringify(sub.body)}`);
  const ref = sub.body.reference_id;
  if (onSubmitted) onSubmitted(ref);
  const healthSeen = {};
  let last;
  let killInfo = null;
  for (;;) {
    const r = await http('GET', `/jobs/${ref}`, { ws: ws.ref });
    if (r.status === 200) {
      last = r.body;
      healthSeen[last.health] = (healthSeen[last.health] ?? 0) + 1;
      if (last.status === 'completed' || last.status === 'failed') break;
      const processed = last.total_items_completed + last.total_items_skipped;
      if (kill && !killInfo && last.total_items && processed >= kill.atFraction * last.total_items) {
        killInfo = { processedAtKillPoll: processed, total: last.total_items };
        killInfo.killWall = Date.now();
        compose(['kill', '-s', 'SIGKILL', 'worker']);
        killInfo.killDoneWall = Date.now();
        await sleep(300);
        killInfo.stateAfterKill = compose(['ps', '-a', '--format', '{{.Service}} {{.State}} {{.Status}}', 'worker']).trim();
        killInfo.duringDown = await whileDown(ref, kill.downMs - 300);
        compose(['start', 'worker']);
        killInfo.startWall = Date.now();
      }
    }
    await sleep(pollMs);
  }
  const tSeen = now();
  return { ref, key, final: last, clientWallMs: Math.round(tSeen - tSubmit), tSubmit, tSeen, submitWall: wallSubmit, healthSeen, killInfo };
}

/** While the worker is down: job state and EXPLAIN of the batch's pending-item read at this progress. */
async function whileDown(ref, ms) {
  const t0 = Date.now();
  const out = await withDb(async (c) => {
    const job = (await c.query(`SELECT id, status, total_items, total_items_completed, total_items_skipped FROM jobs WHERE reference_id = $1`, [ref])).rows[0];
    const pending = (await c.query(`SELECT status, count(*)::int AS n FROM job_items WHERE job_id = $1 GROUP BY status ORDER BY status`, [job.id])).rows;
    await c.query('BEGIN');
    const plan = (await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${PENDING_SELECT}`, [job.id])).rows.map((r) => r['QUERY PLAN']);
    await c.query('ROLLBACK');
    return { job, itemsByStatus: pending, pendingSelectPlan: plan };
  });
  const rest = ms - (Date.now() - t0);
  if (rest > 0) await sleep(rest);
  return out;
}

/** Server-side timings from jobs + job_history (timestamps are transaction start times). */
export async function jobMetrics(ref) {
  return withDb(async (c) => {
    const job = (
      await c.query(
        `SELECT id, workspace_id, status, total_items, total_items_completed, total_items_skipped, remark,
                created_at, updated_at, extract(epoch FROM updated_at - created_at) * 1000 AS api_wall_ms
         FROM jobs WHERE reference_id = $1`,
        [ref],
      )
    ).rows[0];
    const hist = (
      await c.query(
        `SELECT id, status, attempts, total_items, total_items_completed + total_items_skipped AS processed,
                extract(epoch FROM created_at) * 1000 AS t
         FROM job_history WHERE job_id = $1 ORDER BY id`,
        [job.id],
      )
    ).rows;
    const tCreated = hist[0].t;
    const selRow = hist.find((h) => h.status === 'in_progress');
    const batchRows = [];
    let prev = 0;
    for (const h of hist) {
      if (h.status === 'in_progress' && h.processed > prev) {
        batchRows.push(h);
        prev = h.processed;
      }
    }
    const doneRow = hist.find((h) => h.status === 'completed');
    const firstBatch = batchRows[0];
    const lastBatch = batchRows[batchRows.length - 1];
    const periods = [];
    for (let i = 1; i < batchRows.length; i++) {
      periods.push({ atProcessed: batchRows[i - 1].processed, ms: batchRows[i].t - batchRows[i - 1].t, gapRows: batchRows[i].id - batchRows[i - 1].id });
    }
    const steady = periods.filter((p) => p.gapRows === 1); // no claim/slice rows in between
    const decile = (lo, hi) => {
      const xs = steady.filter((p) => p.atProcessed >= lo * job.total_items && p.atProcessed < hi * job.total_items).map((p) => p.ms);
      return xs.length ? { n: xs.length, meanMs: round(xs.reduce((a, b) => a + b, 0) / xs.length), maxMs: round(Math.max(...xs)) } : null;
    };
    const biggestGap = periods.reduce((m, p) => (p.ms > (m?.ms ?? -1) ? p : m), null);
    const batchPhaseMs = doneRow.t - firstBatch.t;
    return {
      jobId: job.id,
      status: job.status,
      totalItems: job.total_items,
      completed: job.total_items_completed,
      skipped: job.total_items_skipped,
      remark: job.remark,
      apiWallMs: round(Number(job.api_wall_ms)),
      queueMs: round(selRow.t - tCreated),
      selectionMs: round(firstBatch.t - selRow.t),
      batchPhaseMs: round(batchPhaseMs),
      batchPhaseRowsPerSec: round((lastBatch.processed / batchPhaseMs) * 1000),
      batches: batchRows.length,
      batchPeriodFirst10pct: decile(0, 0.1),
      batchPeriodMiddle: decile(0.45, 0.55),
      batchPeriodLast10pct: decile(0.9, 1.01),
      biggestGap: biggestGap && { atProcessed: biggestGap.atProcessed, ms: round(biggestGap.ms) },
      historyRows: hist.length,
    };
  });
}

const round = (x) => Math.round(x * 10) / 10;

/** Worker log lines (JSON) for one job. */
export function workerLog(jobId) {
  const raw = compose(['logs', '--no-color', '--no-log-prefix', 'worker']);
  return raw
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e && (e.job_id === jobId || e.event === 'worker_started' || e.event === 'worker_stopping'));
}
