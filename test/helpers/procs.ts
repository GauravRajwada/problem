import { ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { TEST_DATABASE_URL } from './db';

const ROOT = resolve(__dirname, '..', '..', '..');

export interface Proc {
  child: ChildProcess;
  name: string;
  output: () => string;
  exited: Promise<number | null>;
}

const running = new Set<Proc>();

function start(name: string, script: string, env: Record<string, string>): Proc {
  const child = spawn(process.execPath, [script], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const append = (b: Buffer) => {
    log += b.toString();
    if (log.length > 20000) log = log.slice(-20000);
  };
  child.stdout!.on('data', append);
  child.stderr!.on('data', append);
  const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
  const proc: Proc = { child, name, output: () => log, exited };
  running.add(proc);
  exited.then(() => running.delete(proc));
  return proc;
}

export async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => res(port));
    });
  });
}

export async function startApi(env: Record<string, string> = {}): Promise<{ proc: Proc; base: string }> {
  const port = await freePort();
  const proc = start('api', 'dist/src/main.js', { PORT: String(port), ...env });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  for (;;) {
    if (proc.child.exitCode !== null) {
      throw new Error(`api exited with code ${proc.child.exitCode} before /health was ready:\n${proc.output()}`);
    }
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.status === 200) return { proc, base };
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`api /health not 200 within 20 s:\n${proc.output()}`);
    await sleep(100);
  }
}

export const WORKER_DEFAULTS: Record<string, string> = {
  WORKER_SLOTS: '2',
  POLL_INTERVAL_MS: '200',
  BATCH_SIZE: '100',
  BULK_ROWS_PER_SEC: '0',
  LOCK_RETRY_DELAY_MS: '50',
};

export function startWorker(env: Record<string, string> = {}): Proc {
  return start('worker', 'dist/src/worker.js', { ...WORKER_DEFAULTS, ...env });
}

export async function kill(proc: Proc, signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
  if (proc.child.exitCode === null && proc.child.signalCode === null) proc.child.kill(signal);
  await proc.exited;
}

export async function killAll(): Promise<void> {
  await Promise.all([...running].map((p) => kill(p, 'SIGKILL')));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Polls fn until it returns a non-undefined value. Throws with `what` and the last value on timeout. */
export async function waitFor<T>(
  what: string,
  fn: () => Promise<T | undefined>,
  timeoutMs = 30000,
  intervalMs = 100,
  procs: Proc[] = [],
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) {
      const logs = procs.map((p) => `--- ${p.name} output ---\n${p.output()}`).join('\n');
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${logs ? `\n${logs}` : ''}`);
    }
    await sleep(intervalMs);
  }
}
