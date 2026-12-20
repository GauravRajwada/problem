// Benchmark orchestrator. See scripts/bench/README section in reports/03-performance-1.md.
//   node scripts/bench/run.mjs fresh [--rows-per-sec N]   re-create the stack (down -v), seed --size large
//   node scripts/bench/run.mjs bulk                         A: one bulk move of the chosen filter
//   node scripts/bench/run.mjs load --mode baseline|during [--vus 8] [--seconds 30]   B (+ D statements)
//   node scripts/bench/run.mjs openloop --mode baseline|during [--large-rps 736] [--small-rps 350] [--seconds 30]
//                                                           B at a fixed request rate (default: round 1's rate)
//   node scripts/bench/run.mjs kill [--at 0.6] [--down-ms 5000]                C: kill and resume + SQL proof
//   node scripts/bench/run.mjs explain                      D: EXPLAIN suite (rolled back), sizes
//   node scripts/bench/run.mjs sizes | tiny                 table/index sizes | one small job per workspace
import { PENDING_SELECT, countMatches, jobMetrics, runBulk, workerLog } from './bulk.mjs';
import { ensureExtension, explainSuite, lockSampler, resetStatements, sizes, tableScans, topStatements } from './dbstats.mjs';
import { compose, http, saveResult, sleep, uuid, waitForApi, withDb, workspaces } from './lib.mjs';
import { report, runLoad, workspaceShape } from './load.mjs';
import { cpuSampler, reportOpenLoop, runOpenLoop } from './openloop.mjs';

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? def : args[i + 1];
};

const LARGE = 'Large workspace';
const SMALL = 'Small workspace 5';
// Discovery (sort_order 4) + open matches ~46k of 500k in the large seed; target Proposal Sent (sort_order 6).
const FILTER_SORT = 4;
const TARGET_SORT = 6;

async function context() {
  const all = await workspaces();
  const large = all.find((w) => w.name === LARGE);
  const small = all.find((w) => w.name === SMALL);
  const stage = async (wsId, sort) =>
    withDb(async (c) => (await c.query('SELECT id FROM stages WHERE workspace_id = $1 AND sort_order = $2', [wsId, sort])).rows[0].id);
  const filter = { stage_id: await stage(large.id, FILTER_SORT), status: 'open' };
  const target = await stage(large.id, TARGET_SORT);
  return { large, small, filter, target, stage };
}

async function workerEnv() {
  const raw = compose(['exec', '-T', 'worker', 'env']);
  const keep = /^(BATCH_SIZE|SLICE_BATCHES|WORKER_SLOTS|BULK_ROWS_PER_SEC|POLL_INTERVAL_MS|STUCK_AFTER_SEC|SLOW_BELOW_ROWS_PER_SEC|LOCK_TIMEOUT_MS|LOCK_RETRY_DELAY_MS|MAX_JOB_ITEMS|MAX_ATTEMPTS|RATE_WINDOW_SEC|API_POOL_SIZE|WORKER_POOL_SIZE|NODE_ENV)=/;
  return raw.split('\n').filter((l) => keep.test(l)).sort();
}

async function fresh() {
  const rps = opt('rows-per-sec', '2000');
  const env = { BULK_ROWS_PER_SEC: rps };
  const t0 = Date.now();
  compose(['down', '-v', '--remove-orphans'], env);
  compose(['up', '-d', '--wait', 'api', 'worker'], env);
  const seed = compose(['run', '--rm', 'seed', '--size', 'large'], env);
  await ensureExtension();
  await waitForApi();
  const out = { cmd: 'fresh', bulkRowsPerSec: rps, seconds: (Date.now() - t0) / 1000, seed: seed.trim().split('\n'), workerEnv: await workerEnv() };
  console.log(JSON.stringify(out, null, 2));
}

/** Small job in a workspace so GET /jobs/{id} has a target before the bulk job exists. Waits until it ends. */
async function tinyJob(ws, stage) {
  const filter = { stage_id: await stage(ws.id, 12), created_by: 1 };
  const target = await stage(ws.id, 11);
  const r = await http('POST', '/jobs', { ws: ws.ref, key: uuid(), body: { filter, target_stage_id: target } });
  if (r.status !== 202) throw new Error(`tiny job: ${r.status} ${JSON.stringify(r.body)}`);
  for (;;) {
    const j = await http('GET', `/jobs/${r.body.reference_id}`, { ws: ws.ref });
    if (j.body.status === 'completed' || j.body.status === 'failed') return { ref: r.body.reference_id, total: j.body.total_items, status: j.body.status };
    await sleep(200);
  }
}

async function bulk() {
  const ctx = await context();
  const before = await countMatches(ctx.large.id, ctx.filter, ctx.target);
  const env = await workerEnv();
  await resetStatements();
  const run = await runBulk({ ws: ctx.large, filter: ctx.filter, target: ctx.target });
  await sleep(300);
  const statements = await topStatements(12);
  const m = await jobMetrics(run.ref);
  const logs = workerLog(m.jobId);
  // The batch's pending-item read after the last batch: it walks every finished item of the job and returns 0 rows.
  const pendingSelectAtEnd = await withDb(async (c) => {
    await c.query('BEGIN');
    const plan = (await c.query(`EXPLAIN (ANALYZE, BUFFERS) ${PENDING_SELECT}`, [m.jobId])).rows.map((r) => r['QUERY PLAN']);
    await c.query('ROLLBACK');
    return plan;
  });
  const out = {
    cmd: 'bulk', workerEnv: env, filter: ctx.filter, target: ctx.target, matchesBefore: before,
    clientWallMs: run.clientWallMs, healthSeen: run.healthSeen, server: m, statements, pendingSelectAtEnd,
    workerLog: logs.filter((e) => ['selection', 'job_completed', 'claim', 'slice_end'].includes(e.event)).map((e) => ({ event: e.event, ms: e.ms, batches: e.batches, attempts: e.attempts, result: e.result })),
  };
  console.log(JSON.stringify(out, null, 2));
  saveResult('bulk', out);
}

async function load() {
  const mode = opt('mode', 'baseline');
  const vus = Number(opt('vus', '8'));
  const seconds = Number(opt('seconds', '30'));
  const ctx = await context();
  const env = await workerEnv();
  const tinyLarge = await tinyJob(ctx.large, ctx.stage);
  const tinySmall = await tinyJob(ctx.small, ctx.stage);
  const shapes = { large: await workspaceShape(ctx.large.id), small: await workspaceShape(ctx.small.id) };
  let largeJobRef = tinyLarge.ref;
  const targets = [
    { label: 'large', ws: ctx.large, shape: shapes.large, jobRef: () => largeJobRef },
    { label: 'small', ws: ctx.small, shape: shapes.small, jobRef: () => tinySmall.ref },
  ];
  const before = await countMatches(ctx.large.id, ctx.filter, ctx.target);
  await resetStatements();
  const stopLocks = lockSampler(100);
  let bulkRun = null;
  const warmupMs = 2000;
  const result = await runLoad({
    targets,
    vus,
    stop: async () => {
      if (mode === 'baseline') return sleep(seconds * 1000);
      await sleep(warmupMs);
      bulkRun = await runBulk({ ws: ctx.large, filter: ctx.filter, target: ctx.target, onSubmitted: (ref) => (largeJobRef = ref) });
    },
  });
  const locks = await stopLocks();
  const statements = await topStatements(15);
  const scans = await tableScans();
  const out = { cmd: 'load', mode, vus, workerEnv: env, tinyJobs: { large: tinyLarge, small: tinySmall }, locks, statements, tableScans: scans };
  if (mode === 'baseline') {
    out.load = report(result);
  } else {
    const m = await jobMetrics(bulkRun.ref);
    out.bulk = { matchesBefore: before, clientWallMs: bulkRun.clientWallMs, healthSeen: bulkRun.healthSeen, server: m };
    // Window = submit .. completion seen by the poller (selection + batches).
    out.load = report(result, [bulkRun.tSubmit, bulkRun.tSeen]);
    const selEnd = bulkRun.tSubmit + m.queueMs + m.selectionMs;
    out.loadSelectionPhase = report(result, [bulkRun.tSubmit, selEnd]);
    out.loadBatchPhase = report(result, [selEnd, bulkRun.tSeen]);
  }
  console.log(JSON.stringify(out, null, 2));
  saveResult(`load-${mode}`, out);
}

async function openloop() {
  const mode = opt('mode', 'baseline');
  const rates = { large: Number(opt('large-rps', '736')), small: Number(opt('small-rps', '350')) };
  const seconds = Number(opt('seconds', '30'));
  const ctx = await context();
  const env = await workerEnv();
  const tinyLarge = await tinyJob(ctx.large, ctx.stage);
  const tinySmall = await tinyJob(ctx.small, ctx.stage);
  let largeJobRef = tinyLarge.ref;
  const targets = [
    { label: 'large', ws: ctx.large, shape: await workspaceShape(ctx.large.id), jobRef: () => largeJobRef, rate: rates.large },
    { label: 'small', ws: ctx.small, shape: await workspaceShape(ctx.small.id), jobRef: () => tinySmall.ref, rate: rates.small },
  ];
  const before = await countMatches(ctx.large.id, ctx.filter, ctx.target);
  const stopCpu = cpuSampler();
  await resetStatements();
  const stopLocks = lockSampler(100);
  let bulkRun = null;
  const result = await runOpenLoop({
    targets,
    stop: async () => {
      if (mode === 'baseline') return sleep(seconds * 1000);
      await sleep(2000);
      bulkRun = await runBulk({ ws: ctx.large, filter: ctx.filter, target: ctx.target, onSubmitted: (ref) => (largeJobRef = ref) });
    },
  });
  const locks = await stopLocks();
  const statements = await topStatements(15);
  // Window = the baseline's planned seconds, or submit .. completion seen by the poller.
  const window = mode === 'baseline' ? [result.start, result.start + seconds * 1000] : [bulkRun.tSubmit, bulkRun.tSeen];
  const out = { cmd: 'openloop', mode, rates, workerEnv: env, maxInflight: result.maxInflight, load: reportOpenLoop(result, window), locks, statements, cpu: await stopCpu(window) };
  if (bulkRun) out.bulk = { matchesBefore: before, clientWallMs: bulkRun.clientWallMs, healthSeen: bulkRun.healthSeen, server: await jobMetrics(bulkRun.ref) };
  console.log(JSON.stringify(out, null, 2));
  saveResult(`openloop-${mode}`, out);
}

const PROOF_SQL = {
  job: `SELECT status, total_items, total_items_completed AS completed, total_items_skipped AS skipped,
               total_items_completed + total_items_skipped = total_items AS counters_add_up
        FROM jobs WHERE id = $1`,
  items: `SELECT count(*)::int AS job_items, count(*) FILTER (WHERE status = 'pending')::int AS pending,
                 count(*) FILTER (WHERE status = 'completed')::int AS completed, count(*) FILTER (WHERE status = 'skipped')::int AS skipped
          FROM job_items WHERE job_id = $1`,
  history: `SELECT count(*)::int AS history_rows_for_job, count(DISTINCT opportunity_id)::int AS distinct_deals FROM opportunity_history WHERE job_id = $1`,
  completedWithoutExactlyOneHistory: `
          SELECT count(*)::int AS n FROM job_items ji
          WHERE ji.job_id = $1 AND ji.status = 'completed'
            AND (SELECT count(*) FROM opportunity_history h WHERE h.job_id = $1 AND h.opportunity_id = ji.opportunity_id) <> 1`,
  historyForSkipped: `SELECT count(*)::int AS n FROM opportunity_history h JOIN job_items ji ON ji.job_id = h.job_id AND ji.opportunity_id = h.opportunity_id
                      WHERE h.job_id = $1 AND ji.status = 'skipped'`,
  historyOutsideItems: `SELECT count(*)::int AS n FROM opportunity_history h
                        WHERE h.job_id = $1 AND NOT EXISTS (SELECT 1 FROM job_items ji WHERE ji.job_id = $1 AND ji.opportunity_id = h.opportunity_id)`,
  completedNotInTarget: `SELECT count(*)::int AS n FROM job_items ji JOIN opportunities o ON o.id = ji.opportunity_id
                         WHERE ji.job_id = $1 AND ji.status = 'completed' AND o.stage_id <> $2`,
  completedNotFromSnapshotStage: `SELECT count(*)::int AS n FROM job_items ji JOIN bench_snapshot s ON s.id = ji.opportunity_id
                                  WHERE ji.job_id = $1 AND ji.status = 'completed' AND s.stage_id <> ji.from_stage_id`,
  otherDealsChanged: `SELECT count(*)::int AS n FROM opportunities o JOIN bench_snapshot s ON s.id = o.id
                      WHERE (o.stage_id <> s.stage_id OR o.updated_at <> s.updated_at)
                        AND NOT EXISTS (SELECT 1 FROM job_items ji WHERE ji.job_id = $1 AND ji.status = 'completed' AND ji.opportunity_id = o.id)`,
  dealsAddedOrRemoved: `SELECT (SELECT count(*) FROM opportunities)::int - (SELECT count(*) FROM bench_snapshot)::int AS n`,
};

async function kill() {
  const at = Number(opt('at', '0.6'));
  const downMs = Number(opt('down-ms', '5000'));
  const ctx = await context();
  const env = await workerEnv();
  const before = await countMatches(ctx.large.id, ctx.filter, ctx.target);
  await withDb(async (c) => {
    await c.query('DROP TABLE IF EXISTS bench_snapshot');
    await c.query('CREATE TABLE bench_snapshot AS SELECT id, workspace_id, stage_id, updated_at FROM opportunities');
    await c.query('ALTER TABLE bench_snapshot ADD PRIMARY KEY (id)');
  });
  const run = await runBulk({ ws: ctx.large, filter: ctx.filter, target: ctx.target, kill: { atFraction: at, downMs } });
  await sleep(300);
  const m = await jobMetrics(run.ref);
  const proof = await withDb(async (c) => {
    const p = {};
    for (const [name, sql] of Object.entries(PROOF_SQL)) {
      const params = sql.includes('$2') ? [m.jobId, ctx.target] : sql.includes('$1') ? [m.jobId] : [];
      p[name] = (await c.query(sql, params)).rows[0];
    }
    // Commit timeline around the kill, from job_history (timestamps are transaction starts).
    p.timeline = (await c.query(
      `SELECT id, status, attempts, total_items_completed + total_items_skipped AS processed,
              to_char(created_at, 'HH24:MI:SS.MS') AS at, (extract(epoch FROM created_at) * 1000)::bigint AS t
       FROM job_history WHERE job_id = $1 ORDER BY id`, [m.jobId])).rows;
    return p;
  });
  const k = run.killInfo;
  // `docker compose kill` itself takes time, so a batch can still commit after killWall. Use the restart time instead.
  const lastBefore = proof.timeline.filter((r) => r.t < k.startWall).at(-1);
  const firstAfter = proof.timeline.find((r) => r.t >= k.startWall && r.processed > lastBefore.processed);
  const claimAfter = proof.timeline.find((r) => r.t >= k.startWall);
  const doneRow = proof.timeline.find((r) => r.status === 'completed');
  const logs = workerLog(m.jobId);
  const out = {
    cmd: 'kill', at, downMs, workerEnv: env, matchesBefore: before, clientWallMs: run.clientWallMs, healthSeen: run.healthSeen,
    kill: {
      processedAtKillPoll: k.processedAtKillPoll, total: k.total, stateAfterKill: k.stateAfterKill,
      itemsWhileDown: k.duringDown.itemsByStatus, jobWhileDown: k.duringDown.job, pendingSelectPlanWhileDown: k.duringDown.pendingSelectPlan,
      killCommandMs: k.killDoneWall - k.killWall,
      lastCommitBeforeRestart: lastBefore, firstRowAfterRestart: claimAfter, firstBatchAfterRestart: firstAfter,
      killToRestartMs: k.startWall - k.killWall,
      restartToFirstClaimMs: claimAfter.t - k.startWall,
      lastCommitToFirstBatchAfterMs: firstAfter.t - lastBefore.t,
      restartToCompletionMs: doneRow.t - k.startWall,
      killToCompletionMs: doneRow.t - k.killWall,
      timelineAroundKill: proof.timeline.filter((r) => r.t > lastBefore.t - 1000 && r.t < firstAfter.t + 1000),
    },
    server: m,
    proof: Object.fromEntries(Object.entries(proof).filter(([n]) => n !== 'timeline')),
    workerLog: logs.filter((e) => ['selection', 'job_completed', 'claim', 'worker_started'].includes(e.event)),
  };
  console.log(JSON.stringify(out, null, 2));
  saveResult('kill', out);
}

async function explain() {
  const ctx = await context();
  // Sizes first: the suite's rolled-back inserts leave dead space in job_items.
  const sizesBefore = await sizes();
  const plans = await explainSuite({ large: ctx.large, small: ctx.small, filter: ctx.filter, target: ctx.target });
  const out = { cmd: 'explain', sizes: sizesBefore, plans };
  console.log(JSON.stringify(out, null, 2));
  saveResult('explain', out);
}

/** Only the two small setup jobs of `load` (one per workspace). Used to reproduce the stale-statistics plan. */
async function tiny() {
  const ctx = await context();
  const out = { cmd: 'tiny', large: await tinyJob(ctx.large, ctx.stage), small: await tinyJob(ctx.small, ctx.stage) };
  console.log(JSON.stringify(out, null, 2));
}

async function sizesCmd() {
  const out = { cmd: 'sizes', sizes: await sizes(), tableScans: await tableScans() };
  console.log(JSON.stringify(out, null, 2));
}

const commands = { fresh, bulk, load, openloop, kill, explain, tiny, sizes: sizesCmd };
if (!commands[cmd]) {
  console.error(`usage: node scripts/bench/run.mjs ${Object.keys(commands).join('|')} [options]`);
  process.exit(2);
}
commands[cmd]().catch((err) => {
  console.error(err);
  process.exit(1);
});
