// Shared helpers for the benchmark harness. Node built-ins + pg only.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(BENCH_DIR, '..', '..');
export const API = process.env.BENCH_API ?? 'http://localhost:3000';
export const DB_URL = process.env.BENCH_DB_URL ?? 'postgres://postgres:postgres@127.0.0.1:55499/bulk';
export const RESULTS_DIR = join(BENCH_DIR, 'results');

pg.types.setTypeParser(20, (v) => Number(v));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function compose(args, env = {}, opts = {}) {
  return execFileSync(join(BENCH_DIR, 'compose.sh'), args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });
}

export async function withDb(fn) {
  const client = new pg.Client({ connectionString: DB_URL, application_name: 'bench' });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** One HTTP call. Returns { status, ms, body }. Network errors come back as status 0. */
export async function http(method, path, { ws, user = 7, key, body } = {}) {
  const headers = { 'X-User-Id': String(user) };
  if (ws) headers['X-Workspace-Id'] = ws;
  if (key) headers['Idempotency-Key'] = key;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const t0 = performance.now();
  try {
    const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    const ms = performance.now() - t0;
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, ms, body: json };
  } catch (err) {
    return { status: 0, ms: performance.now() - t0, body: String(err) };
  }
}

export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

export function summarize(latencies) {
  const s = [...latencies].sort((a, b) => a - b);
  const r = (x) => (x === null ? null : Math.round(x * 10) / 10);
  return { p50: r(percentile(s, 50)), p95: r(percentile(s, 95)), p99: r(percentile(s, 99)), max: r(s[s.length - 1] ?? null) };
}

export async function waitForApi(timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const r = await http('GET', '/health');
    if (r.status === 200) return;
    await sleep(500);
  }
  throw new Error('api did not become healthy');
}

/** Workspace name -> { name, ref, id } from the database. */
export async function workspaces() {
  return withDb(async (c) => {
    const { rows } = await c.query('SELECT id, name, reference_id AS ref FROM workspaces ORDER BY id');
    return rows;
  });
}

export function saveResult(name, data) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const file = join(RESULTS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}.json`);
  writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

export const uuid = randomUUID;
export const now = () => performance.now();
