import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { createWorkspace, insertDeals, prepareDatabase, scalar } from './helpers/db';
import { Api, expectStatus, waitForJob } from './helpers/http';
import { kill, killAll, startApi, startWorker } from './helpers/procs';

let pool: Pool;
let api: Api;

before(async () => {
  pool = await prepareDatabase();
  api = new Api((await startApi()).base);
});

after(async () => {
  await killAll();
  await pool?.end();
});

async function jobsWithKey(key: string): Promise<number> {
  return scalar(pool, 'SELECT count(*)::int FROM jobs WHERE idempotency_key = $1', [key]);
}

// Guards: UNIQUE (workspace_id, idempotency_key) + INSERT ... ON CONFLICT DO NOTHING (LLD 4.7)
test('same key twice returns the same job; second call is a 200 replay', async () => {
  const ws = await createWorkspace(pool, 'idem-twice');
  const key = randomUUID();
  const filter = { stage_id: ws.stages[0] };
  const first = await api.submitJob(ws.ref, filter, ws.stages[2], key);
  expectStatus(first, 202, 'first submit');
  assert.equal(first.body.status, 'created');
  const second = await api.submitJob(ws.ref, filter, ws.stages[2], key);
  expectStatus(second, 200, 'replay with same key');
  assert.equal(second.body.reference_id, first.body.reference_id);
  assert.equal(await jobsWithKey(key), 1);

  // A job no worker has picked up reports health 'queued'.
  const detail = await api.getJob(ws.ref, first.body.reference_id);
  expectStatus(detail, 200, 'GET job');
  assert.equal(detail.body.status, 'created');
  assert.equal(detail.body.health, 'queued');
  assert.deepEqual(detail.body.filter, filter);
});

// Guards: unique key + ON CONFLICT under concurrency: exactly one insert wins, the rest wait and replay.
test('10 concurrent requests with the same key create one job, no 500', async () => {
  const ws = await createWorkspace(pool, 'idem-concurrent');
  const key = randomUUID();
  const filter = { stage_id: ws.stages[1], status: 'open' };
  const results = await Promise.all(
    Array.from({ length: 10 }, () => api.submitJob(ws.ref, filter, ws.stages[4], key)),
  );
  const statuses = results.map((r) => r.status).sort();
  assert.ok(
    results.every((r) => r.status === 200 || r.status === 202),
    `all must be 200/202, got ${JSON.stringify(results.map((r) => [r.status, r.body]))}`,
  );
  assert.equal(statuses.filter((s) => s === 202).length, 1, `exactly one 202, got ${statuses}`);
  const refs = new Set(results.map((r) => r.body.reference_id));
  assert.equal(refs.size, 1, `one reference_id, got ${[...refs]}`);
  assert.equal(await jobsWithKey(key), 1);
});

// Guards: filter column compare on replay (LLD 4.7 step 3)
test('same key with a different body is refused with 422 IDEMPOTENCY_KEY_REUSED', async () => {
  const ws = await createWorkspace(pool, 'idem-reused');
  const key = randomUUID();
  const first = await api.submitJob(ws.ref, { stage_id: ws.stages[0] }, ws.stages[2], key);
  expectStatus(first, 202, 'first submit');

  const otherFilter = await api.submitJob(ws.ref, { stage_id: ws.stages[1] }, ws.stages[2], key);
  expectStatus(otherFilter, 422, 'same key, different filter');
  assert.equal(otherFilter.body.error.code, 'IDEMPOTENCY_KEY_REUSED');

  const otherTarget = await api.submitJob(ws.ref, { stage_id: ws.stages[0] }, ws.stages[3], key);
  expectStatus(otherTarget, 422, 'same key, different target');
  assert.equal(otherTarget.body.error.code, 'IDEMPOTENCY_KEY_REUSED');

  assert.equal(await jobsWithKey(key), 1);
});

// Guards: typed filter columns (numeric/timestamptz compare real values, not text)
test('same key, value_min "1000" vs "1000.00" and the same instant in two offsets is the same job', async () => {
  const ws = await createWorkspace(pool, 'idem-typed');
  const key = randomUUID();
  const first = await api.submitJob(
    ws.ref,
    { value_min: '1000', created_from: '2026-01-01T05:30:00+05:30' },
    ws.stages[5],
    key,
  );
  expectStatus(first, 202, 'first submit');
  const second = await api.submitJob(
    ws.ref,
    { value_min: '1000.00', created_from: '2026-01-01T00:00:00.000Z' },
    ws.stages[5],
    key,
  );
  expectStatus(second, 200, 'replay with equal values written differently');
  assert.equal(second.body.reference_id, first.body.reference_id);
  assert.equal(await jobsWithKey(key), 1);
});

// Guards: jobs_one_active_per_filter (NULLS NOT DISTINCT) for a client that makes a new key per retry
test('new key, same filter and target while the first job is still active returns the same job', async () => {
  const ws = await createWorkspace(pool, 'idem-active');
  const filter = { stage_id: ws.stages[0], created_by: 42 };
  const first = await api.submitJob(ws.ref, filter, ws.stages[2], randomUUID());
  expectStatus(first, 202, 'first submit');
  const second = await api.submitJob(ws.ref, filter, ws.stages[2], randomUUID());
  expectStatus(second, 200, 'new key, same active filter');
  assert.equal(second.body.reference_id, first.body.reference_id);
  assert.equal(await scalar(pool, 'SELECT count(*)::int FROM jobs WHERE workspace_id = $1', [ws.id]), 1);
});

// Guards: the active-filter rule is partial (created/in_progress only); a finished job does not block a new one.
test('same filter again after the first job completed creates a new job (202)', async () => {
  const ws = await createWorkspace(pool, 'idem-after-done');
  await insertDeals(pool, ws, ws.stages[0], 20);
  const filter = { stage_id: ws.stages[0] };
  const first = await api.submitJob(ws.ref, filter, ws.stages[2], randomUUID());
  expectStatus(first, 202, 'first submit');

  const worker = startWorker();
  try {
    const done = await waitForJob(api, ws.ref, first.body.reference_id, 'completed', (j) => j.status === 'completed', 30000, [worker]);
    assert.equal(done.health, 'done');
    assert.equal(done.total_items, 20);
  } finally {
    await kill(worker);
  }

  const second = await api.submitJob(ws.ref, filter, ws.stages[2], randomUUID());
  expectStatus(second, 202, 'same filter after completion');
  assert.notEqual(second.body.reference_id, first.body.reference_id);
  assert.equal(await scalar(pool, 'SELECT count(*)::int FROM jobs WHERE workspace_id = $1', [ws.id]), 2);
});

// Guards: UNIQUE (workspace_id, idempotency_key) on its own. Once the job is completed the active-filter index
// no longer applies, so only the key index turns a late retry into a replay instead of a second job.
test('same key and body after the job completed is a 200 replay of the first job', async () => {
  const ws = await createWorkspace(pool, 'idem-key-after-done');
  await insertDeals(pool, ws, ws.stages[0], 20);
  const key = randomUUID();
  const filter = { stage_id: ws.stages[0] };
  const first = await api.submitJob(ws.ref, filter, ws.stages[2], key);
  expectStatus(first, 202, 'first submit');

  const worker = startWorker();
  try {
    await waitForJob(api, ws.ref, first.body.reference_id, 'completed', (j) => j.status === 'completed', 30000, [worker]);
  } finally {
    await kill(worker);
  }

  const retry = await api.submitJob(ws.ref, filter, ws.stages[2], key);
  expectStatus(retry, 200, 'same key and body after completion');
  assert.equal(retry.body.reference_id, first.body.reference_id);
  assert.equal(retry.body.status, 'completed');
  assert.equal(await jobsWithKey(key), 1);
});
