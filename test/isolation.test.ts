import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { assertJobConsistent, createWorkspace, insertDeals, jobIdOf, prepareDatabase } from './helpers/db';
import { Api, expectStatus, Res, waitForJob } from './helpers/http';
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

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// Guards: worker slots and separate API/worker pools: workspace B's interactive calls succeed while
// workspace A's job runs. Latency is recorded, with only a generous bound so the test does not flake.
test('job in workspace A running, API calls in workspace B succeed during it', async (t) => {
  const a = await createWorkspace(pool, 'isolation-a');
  const b = await createWorkspace(pool, 'isolation-b');
  await insertDeals(pool, a, a.stages[0], 4000);
  const bDeals = await insertDeals(pool, b, b.stages[0], 200);

  const sub = await api.submitJob(a.ref, { stage_id: a.stages[0] }, a.stages[6]);
  expectStatus(sub, 202, 'submit in A');
  const ref = sub.body.reference_id;
  const worker = startWorker({ WORKER_SLOTS: '2', BATCH_SIZE: '200', BULK_ROWS_PER_SEC: '800' });
  try {
    await waitForJob(api, a.ref, ref, 'in_progress with progress', (j) => j.status === 'in_progress' && j.total_items_completed > 0, 30000, [worker]);

    const results: { what: string; r: Res }[] = [];
    for (let i = 0; i < 50; i++) {
      const page = (i % 4) + 1;
      results.push({
        what: `GET /opportunities page ${page}`,
        r: await api.call('GET', `/opportunities?stage_id=${b.stages[0]}&page_no=${page}&limit=50`, { ws: b.ref }),
      });
    }
    for (let i = 0; i < 5; i++) {
      results.push({
        what: 'POST /opportunities',
        r: await api.call('POST', '/opportunities', { ws: b.ref, user: 5, body: { name: `b-${i}`, value: '10.00' } }),
      });
      results.push({ what: 'PUT stage', r: await api.moveDeal(b.ref, bDeals[i], b.stages[1 + (i % 3)]) });
    }
    results.push({ what: 'GET /stages', r: await api.call('GET', '/stages', { ws: b.ref }) });

    const during = (await api.getJob(a.ref, ref)).body;
    assert.equal(during.status, 'in_progress', 'A must still be running after B finished its calls, or the test proved nothing');

    for (const { what, r } of results) {
      assert.ok(r.status >= 200 && r.status < 300, `${what} -> ${r.status} ${JSON.stringify(r.body)}`);
    }
    const ms = results.map((x) => x.r.ms).sort((x, y) => x - y);
    t.diagnostic(
      `workspace B during A's job: n=${ms.length} p50=${pct(ms, 50).toFixed(1)}ms p95=${pct(ms, 95).toFixed(1)}ms max=${ms[ms.length - 1].toFixed(1)}ms`,
    );
    assert.ok(ms[ms.length - 1] < 2000, `max latency ${ms[ms.length - 1].toFixed(0)} ms must be < 2000 ms`);

    // Workspace scoping: B cannot see A's job.
    const cross = await api.getJob(b.ref, ref);
    assert.equal(cross.status, 404);

    await waitForJob(api, a.ref, ref, 'completed', (j) => j.status === 'completed', 60000, [worker]);
  } finally {
    await kill(worker);
  }
  await assertJobConsistent(pool, await jobIdOf(pool, ref), assert);
});

// LLD 4.1: another workspace's data is always 404, also as a list filter.
test("GET /opportunities with another workspace's stage_id is 404; own empty stage is 200", async () => {
  const a = await createWorkspace(pool, 'list-scope-a');
  const b = await createWorkspace(pool, 'list-scope-b');
  await insertDeals(pool, b, b.stages[0], 3);

  const cross = await api.call('GET', `/opportunities?stage_id=${b.stages[0]}`, { ws: a.ref });
  assert.equal(cross.status, 404, JSON.stringify(cross.body));
  assert.equal(cross.body.error.code, 'NOT_FOUND');

  const missing = await api.call('GET', '/opportunities?stage_id=999999999', { ws: a.ref });
  assert.equal(missing.status, 404, JSON.stringify(missing.body));

  const empty = await api.call('GET', `/opportunities?stage_id=${a.stages[0]}`, { ws: a.ref });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body.items, []);
  assert.equal(empty.body.pagination.has_next, false);

  const own = await api.call('GET', `/opportunities?stage_id=${b.stages[0]}&limit=2`, { ws: b.ref });
  assert.equal(own.status, 200);
  assert.equal(own.body.items.length, 2);
  assert.equal(own.body.pagination.has_next, true);
  assert.equal(own.body.items[0].stage_name, 'Stage 1');

  const past = await api.call('GET', `/opportunities?stage_id=${b.stages[0]}&page_no=5`, { ws: b.ref });
  assert.equal(past.status, 200);
  assert.deepEqual(past.body.items, []);
});

// Guards: the selection's workspace condition. A filter without stage_id (created_by, status) matches
// deals in every workspace; only the job's workspace may be selected and moved.
test("a filter without stage_id selects and moves only the job's workspace deals", async () => {
  const a = await createWorkspace(pool, 'select-scope-a');
  const b = await createWorkspace(pool, 'select-scope-b');
  const user = 800000000 + Math.floor(Math.random() * 100000000);
  const aIds = await insertDeals(pool, a, a.stages[0], 30, { createdBy: user, status: 'won' });
  const bIds = await insertDeals(pool, b, b.stages[0], 30, { createdBy: user, status: 'won' });

  const sub = await api.submitJob(a.ref, { created_by: user, status: 'won' }, a.stages[2]);
  expectStatus(sub, 202, 'submit');
  const ref = sub.body.reference_id;
  const worker = startWorker();
  let done: any;
  try {
    done = await waitForJob(api, a.ref, ref, 'finished', (j) => j.status === 'completed' || j.status === 'failed', 30000, [worker]);
  } finally {
    await kill(worker);
  }
  assert.equal(done.status, 'completed', `job must complete, got ${done.status} ${done.remark ?? ''}`);
  assert.equal(done.total_items, aIds.length);

  const items = await api.allItems(a.ref, ref);
  assert.deepEqual(items.map((i: any) => i.opportunity_id).sort((x: number, y: number) => x - y), aIds);
  const bMoved = await pool.query(
    'SELECT count(*)::int AS n FROM opportunities WHERE id = ANY($1::bigint[]) AND stage_id <> $2',
    [bIds, b.stages[0]],
  );
  assert.equal(bMoved.rows[0].n, 0, "the other workspace's deals stay in their stage");
  const bItems = await pool.query('SELECT count(*)::int AS n FROM job_items WHERE opportunity_id = ANY($1::bigint[])', [bIds]);
  assert.equal(bItems.rows[0].n, 0, "no job_items row for the other workspace's deals");
  await assertJobConsistent(pool, await jobIdOf(pool, ref), assert);
});
