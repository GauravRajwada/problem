// Scenario B, open loop: fixed arrival rate per workspace. Same mix, page and id choice as load.mjs, but each
// request is sent on its schedule whatever the latency of earlier ones (no coordinated omission). Latency is
// measured from the scheduled send time; service time is the plain HTTP time.
import { execFile } from 'node:child_process';
import { now, sleep, summarize } from './lib.mjs';
import { one, pickOp } from './load.mjs';

/**
 * Fires requests for every target at target.rate req/s until stop() resolves, then waits for those in flight.
 * targets: [{ label, ws, shape, jobRef: () => ref, rate }]
 */
export async function runOpenLoop({ targets, stop }) {
  const samples = []; // [label, op, status, msFromSchedule, serviceMs, tScheduled]
  const inflight = new Set();
  let stopping = false;
  let maxInflight = 0;
  const t0 = now();
  const sent = targets.map(() => 0);
  const gen = (async () => {
    while (!stopping) {
      const t = now();
      targets.forEach((tg, i) => {
        for (let due = t0 + (sent[i] * 1000) / tg.rate; due <= t; due = t0 + (sent[i] * 1000) / tg.rate) {
          sent[i]++;
          const op = pickOp(true);
          const p = one(op, tg.ws, tg.shape, tg.jobRef).then((r) => {
            samples.push([tg.label, op, r.status, now() - due, r.ms, due]);
            inflight.delete(p);
          });
          inflight.add(p);
          maxInflight = Math.max(maxInflight, inflight.size);
        }
      });
      await sleep(1);
    }
  })();
  await stop();
  stopping = true;
  await gen;
  await Promise.all(inflight);
  const t1 = now();
  return { start: t0, end: t1, samples, maxInflight };
}

/** Per workspace and endpoint, for requests scheduled in [from, to): count, rps, error %, latency and service time. */
export function reportOpenLoop(result, window = [result.start, result.end]) {
  const secs = (window[1] - window[0]) / 1000;
  const groups = new Map();
  for (const s of result.samples) {
    if (s[5] < window[0] || s[5] >= window[1]) continue;
    for (const k of [`${s[0]}|${s[1]}`, `${s[0]}|ALL`]) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }
  }
  const out = {};
  for (const [k, xs] of [...groups.entries()].sort()) {
    const errors = xs.filter((s) => s[2] < 200 || s[2] >= 300).length;
    out[k] = {
      count: xs.length,
      rps: Math.round((xs.length / secs) * 10) / 10,
      errorRate: Math.round((errors / xs.length) * 10000) / 100,
      latency: summarize(xs.map((s) => s[3])),
      service: summarize(xs.map((s) => s[4])),
    };
  }
  return { seconds: Math.round(secs * 10) / 10, byEndpoint: out };
}

/** `docker stats --no-stream` in a loop for this compose project's containers. stop(window) -> CPU % mean/max per container. */
export function cpuSampler(project = process.env.BENCH_PROJECT ?? 'bsmperf1') {
  const snaps = [];
  let on = true;
  const done = (async () => {
    while (on) {
      await new Promise((res) =>
        execFile('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}'], (err, out) => {
          if (!err) snaps.push([now(), out.trim().split('\n').filter((l) => l.startsWith(`${project}-`))]);
          res();
        }),
      );
    }
  })();
  return async ([from, to]) => {
    on = false;
    await done;
    const byName = {};
    for (const [t, lines] of snaps) {
      if (t < from || t >= to) continue;
      for (const l of lines) {
        const [name, pct] = l.split(' ');
        (byName[name] ??= []).push(parseFloat(pct));
      }
    }
    return Object.fromEntries(
      Object.entries(byName).map(([k, xs]) => [k, { samples: xs.length, meanPct: Math.round(xs.reduce((a, b) => a + b, 0) / xs.length), maxPct: Math.round(Math.max(...xs)) }]),
    );
  };
}
