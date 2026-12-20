import { randomUUID } from 'node:crypto';
import { Proc, waitFor } from './procs';

export interface Res {
  status: number;
  body: any;
  ms: number;
}

export interface CallOpts {
  ws: string;
  user?: number;
  key?: string;
  body?: unknown;
  timeoutMs?: number;
}

export class Api {
  constructor(public readonly base: string) {}

  async call(method: string, path: string, opts: CallOpts): Promise<Res> {
    const headers: Record<string, string> = { 'X-Workspace-Id': opts.ws };
    if (opts.user !== undefined) headers['X-User-Id'] = String(opts.user);
    if (opts.key !== undefined) headers['Idempotency-Key'] = opts.key;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const t0 = performance.now();
    const r = await fetch(this.base + path, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
    });
    const text = await r.text();
    const ms = performance.now() - t0;
    let body: any = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // keep raw text
    }
    return { status: r.status, body, ms };
  }

  submitJob(ws: string, filter: Record<string, unknown>, target: number, key: string = randomUUID(), user = 42) {
    return this.call('POST', '/jobs', { ws, user, key, body: { filter, target_stage_id: target } });
  }

  getJob(ws: string, ref: string) {
    return this.call('GET', `/jobs/${ref}`, { ws });
  }

  moveDeal(ws: string, id: number, stageId: number, user = 99, timeoutMs?: number) {
    return this.call('PUT', `/opportunities/${id}/stage`, { ws, user, body: { stage_id: stageId }, timeoutMs });
  }

  /** Reads every page of GET /jobs/{ref}/items?status=... */
  async allItems(ws: string, ref: string, status?: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; ; page++) {
      const q = `page_no=${page}&limit=200${status ? `&status=${status}` : ''}`;
      const r = await this.call('GET', `/jobs/${ref}/items?${q}`, { ws });
      if (r.status !== 200) throw new Error(`GET items page ${page} -> ${r.status} ${JSON.stringify(r.body)}`);
      out.push(...r.body.items);
      if (!r.body.pagination.has_next) return out;
    }
  }
}

export function expectStatus(r: Res, expected: number, what: string): void {
  if (r.status !== expected) {
    throw new Error(`${what}: expected HTTP ${expected}, got ${r.status} ${JSON.stringify(r.body)}`);
  }
}

export async function waitForJob(
  api: Api,
  ws: string,
  ref: string,
  what: string,
  done: (job: any) => boolean,
  timeoutMs = 30000,
  procs: Proc[] = [],
): Promise<any> {
  let last: any;
  try {
    return await waitFor(
      `job ${ref} ${what}`,
      async () => {
        const r = await api.getJob(ws, ref);
        expectStatus(r, 200, `GET /jobs/${ref}`);
        last = r.body;
        return done(r.body) ? r.body : undefined;
      },
      timeoutMs,
      50,
      procs,
    );
  } catch (err) {
    throw new Error(`${(err as Error).message}\nlast job state: ${JSON.stringify(last)}`);
  }
}
