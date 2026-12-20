// Prints markdown tables from the JSON files written by run-all.sh.
//   node scripts/bench/summarize.mjs [dir]   (default scripts/bench/results/raw)
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESULTS_DIR } from './lib.mjs';

const dir = process.argv[2] ?? join(RESULTS_DIR, 'raw');
const load = (n) => (existsSync(join(dir, `${n}.json`)) ? JSON.parse(readFileSync(join(dir, `${n}.json`), 'utf8')) : null);
const s = (x) => (x === null || x === undefined ? '-' : (Math.round(x / 100) / 10).toFixed(1));
const env = (d, k) => d.workerEnv.find((e) => e.startsWith(`${k}=`))?.split('=')[1];

console.log('## A. Bulk move\n');
console.log('| run | BULK_ROWS_PER_SEC | job_items stats | total_items | API wall (s) | client wall (s) | selection (ms) | batch phase (s) | rows/s (batch phase) | batch period first 10 % / middle / last 10 % (ms) | pending read at end (ms) |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const n of ['a-paced-1', 'a-paced-2', 'a-raw-1', 'a-raw-2', 'a-stale-2000', 'a-stale-0', 'a-stale2-2000', 'a-stale2-0', 'd-bulk']) {
  const d = load(n);
  if (!d) continue;
  const m = d.server;
  const endPlan = d.pendingSelectAtEnd?.find((l) => l.startsWith('Execution Time'))?.match(/[\d.]+/)?.[0];
  console.log(`| ${n} | ${env(d, 'BULK_ROWS_PER_SEC')} | ${n.includes('stale') ? 'from earlier finished job' : 'never analyzed'} | ${m.totalItems} | ${s(m.apiWallMs)} | ${s(d.clientWallMs)} | ${m.selectionMs} | ${s(m.batchPhaseMs)} | ${m.batchPhaseRowsPerSec} | ${m.batchPeriodFirst10pct?.meanMs} / ${m.batchPeriodMiddle?.meanMs} / ${m.batchPeriodLast10pct?.meanMs} | ${endPlan ?? '-'} |`);
}

console.log('\n## B. Interactive load (8 virtual users per workspace, closed loop)\n');
for (const rps of ['2000', '0']) {
  for (const i of ['1', '2']) {
    const base = load(`b-baseline-${rps}-${i}`);
    const dur = load(`b-during-${rps}-${i}`);
    if (!base || !dur) continue;
    console.log(`\n### BULK_ROWS_PER_SEC=${rps}, run ${i}: job ${dur.bulk.server.totalItems} items (${dur.bulk.server.completed} completed, ${dur.bulk.server.skipped} skipped), job wall ${s(dur.bulk.server.apiWallMs)} s, batch phase ${dur.bulk.server.batchPhaseRowsPerSec} rows/s; health seen ${JSON.stringify(dur.bulk.healthSeen)}; lock-wait samples ${dur.locks.samplesWithWait}/${dur.locks.samples} (max ${dur.locks.maxWaiting} waiting)\n`);
    console.log('| workspace | endpoint | baseline n | baseline rps | baseline err % | baseline p50 / p95 / p99 / max (ms) | during n | during rps | during err % | during p50 / p95 / p99 / max (ms) |');
    console.log('|---|---|---|---|---|---|---|---|---|---|');
    for (const k of Object.keys(dur.load.byEndpoint)) {
      const b = base.load.byEndpoint[k];
      const d = dur.load.byEndpoint[k];
      const [ws, ep] = k.split('|');
      const f = (x) => (x ? `${x.p50} / ${x.p95} / ${x.p99} / ${x.max}` : '-');
      console.log(`| ${ws} | ${ep} | ${b?.count ?? '-'} | ${b?.rps ?? '-'} | ${b?.errorRate ?? '-'} | ${f(b)} | ${d.count} | ${d.rps} | ${d.errorRate} | ${f(d)} |`);
    }
  }
}

console.log('\n## C. Kill and resume\n');
console.log('| run | total_items | processed when killed | kill->restart (ms) | last commit before -> first batch after (ms) | restart -> completed (ms) | kill -> completed (ms) | job wall (s) | completed + skipped = total | pending | history rows = completed | completed without exactly 1 history row | history for skipped | completed not in target | other deals changed |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const i of ['1', '2']) {
  const d = load(`c-kill-${i}`);
  if (!d) continue;
  const k = d.kill;
  const p = d.proof;
  console.log(`| ${i} | ${p.job.total_items} | ${k.lastCommitBeforeRestart.processed} | ${k.killToRestartMs} | ${k.lastCommitToFirstBatchAfterMs} | ${k.restartToCompletionMs} | ${k.killToCompletionMs} | ${s(d.server.apiWallMs)} | ${p.job.counters_add_up} | ${p.items.pending} | ${p.history.history_rows_for_job === p.items.completed} (${p.history.history_rows_for_job}) | ${p.completedWithoutExactlyOneHistory.n} | ${p.historyForSkipped.n} | ${p.completedNotInTarget.n} | ${p.otherDealsChanged.n} |`);
}

console.log('\n## B. Interactive load, open loop (fixed request rate)\n');
console.log('| run | workspace | phase | n | req/s | err % | p50 / p95 / p99 / max from schedule (ms) | service p50 / p95 / p99 / max (ms) |');
console.log('|---|---|---|---|---|---|---|---|');
const jobs = [];
for (const i of ['1', '2']) {
  for (const phase of ['baseline', 'during']) {
    const d = load(`o-${phase}-${i}`);
    if (!d) continue;
    const f = (x) => `${x.p50} / ${x.p95} / ${x.p99} / ${x.max}`;
    for (const ws of ['large', 'small']) {
      const e = d.load.byEndpoint[`${ws}|ALL`];
      console.log(`| ${i} | ${ws} | ${phase} | ${e.count} | ${e.rps} | ${e.errorRate} | ${f(e.latency)} | ${f(e.service)} |`);
    }
    if (d.bulk) {
      const m = d.bulk.server;
      jobs.push(`run ${i} job: ${m.totalItems} items, wall ${s(m.apiWallMs)} s, ${m.batchPhaseRowsPerSec} rows/s; lock-wait samples ${d.locks.samplesWithWait}/${d.locks.samples}; max in flight ${d.maxInflight}; cpu ${JSON.stringify(d.cpu)}`);
    }
  }
}
console.log(`\n${jobs.join('\n')}`);
