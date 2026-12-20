// Scenario B: closed-loop load generator. Each virtual user sends its next request as soon as
// the previous one answers (no think time), so concurrency is fixed at `vus` per workspace.
import { http, now, summarize, withDb } from './lib.mjs';

export const MIX = [
  ['list', 0.6], // GET /opportunities?stage_id=..&page_no=..&limit=50
  ['move', 0.25], // PUT /opportunities/{id}/stage
  ['create', 0.1], // POST /opportunities
  ['job', 0.05], // GET /jobs/{id}
];

/** Stage ids with their deal counts and the workspace's deal ids, read once before the run. */
export async function workspaceShape(wsId) {
  return withDb(async (c) => {
    const stages = (
      await c.query(
        `SELECT s.id, count(o.id)::int AS deals
         FROM stages s LEFT JOIN opportunities o ON o.stage_id = s.id AND o.workspace_id = s.workspace_id
         WHERE s.workspace_id = $1 GROUP BY s.id ORDER BY s.id`,
        [wsId],
      )
    ).rows;
    // Ids of the workspace's own deals: ids of different workspaces interleave once deals are created.
    const ids = (await c.query('SELECT id FROM opportunities WHERE workspace_id = $1', [wsId])).rows.map((r) => r.id);
    return { stages, ids };
  });
}

const rnd = (n) => Math.floor(Math.random() * n);

export function pickOp(hasJob) {
  let x = Math.random() * (hasJob ? 1 : 0.95);
  for (const [op, w] of MIX) {
    if (x < w) return op;
    x -= w;
  }
  return 'list';
}

/** Page number: 70 % pages 1-5, 25 % pages 6-50, 5 % pages 51-200, never past the stage's last page. */
function pickPage(deals) {
  const last = Math.max(1, Math.ceil(deals / 50));
  const x = Math.random();
  const p = x < 0.7 ? 1 + rnd(5) : x < 0.95 ? 6 + rnd(45) : 51 + rnd(150);
  return Math.min(p, last);
}

export async function one(op, ws, shape, jobRef) {
  switch (op) {
    case 'list': {
      const st = shape.stages[rnd(shape.stages.length)];
      const page = pickPage(st.deals);
      return http('GET', `/opportunities?stage_id=${st.id}&page_no=${page}&limit=50`, { ws: ws.ref });
    }
    case 'move': {
      const id = shape.ids[rnd(shape.ids.length)];
      const st = shape.stages[rnd(shape.stages.length)];
      return http('PUT', `/opportunities/${id}/stage`, { ws: ws.ref, body: { stage_id: st.id } });
    }
    case 'create':
      return http('POST', '/opportunities', { ws: ws.ref, body: { name: `bench deal ${rnd(1e9)}`, value: `${rnd(100000)}.${rnd(100)}` } });
    case 'job':
      return http('GET', `/jobs/${jobRef()}`, { ws: ws.ref });
  }
}

/**
 * Runs `vus` virtual users per workspace until stop() resolves.
 * targets: [{ label, ws, shape, jobRef: () => ref|null }]
 */
export async function runLoad({ targets, vus, stop }) {
  let stopping = false;
  const samples = []; // [label, op, status, ms, tStart]
  const t0 = now();
  const loops = [];
  for (const t of targets) {
    for (let v = 0; v < vus; v++) {
      loops.push(
        (async () => {
          while (!stopping) {
            const op = pickOp(t.jobRef() !== null);
            const ts = now();
            const r = await one(op, t.ws, t.shape, t.jobRef);
            samples.push([t.label, op, r.status, r.ms, ts]);
          }
        })(),
      );
    }
  }
  await stop();
  stopping = true;
  await Promise.all(loops);
  const t1 = now();
  return { start: t0, end: t1, durationMs: t1 - t0, samples };
}

/** Per workspace and endpoint: count, throughput, error rate, p50/p95/p99/max for requests started in [from, to) (performance.now()). */
export function report(result, window = [result.start, result.end]) {
  const out = {};
  const inWin = (s) => s[4] >= window[0] && s[4] < window[1];
  const secs = (window[1] - window[0]) / 1000;
  const groups = new Map();
  for (const s of result.samples) {
    if (!inWin(s)) continue;
    for (const k of [`${s[0]}|${s[1]}`, `${s[0]}|ALL`]) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }
  }
  for (const [k, xs] of [...groups.entries()].sort()) {
    const errors = xs.filter((s) => s[2] < 200 || s[2] >= 300);
    const codes = {};
    for (const e of errors) codes[e[2]] = (codes[e[2]] ?? 0) + 1;
    out[k] = {
      count: xs.length,
      rps: Math.round((xs.length / secs) * 10) / 10,
      errorRate: Math.round((errors.length / xs.length) * 10000) / 100,
      errorCodes: codes,
      ...summarize(xs.map((s) => s[3])),
    };
  }
  return { seconds: Math.round(secs * 10) / 10, byEndpoint: out };
}
