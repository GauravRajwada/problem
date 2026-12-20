import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Pool } from 'pg';
import { createWorkspace, prepareDatabase, scalar } from './helpers/db';
import { Api } from './helpers/http';
import { killAll, startApi } from './helpers/procs';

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

// Guards: PostgreSQL text cannot hold NUL; the name check must reject it before the INSERT.
test('POST /opportunities with a NUL byte in name is 400 VALIDATION_FAILED and stores nothing', async () => {
  const ws = await createWorkspace(pool, 'opp-nul');
  const r = await api.call('POST', '/opportunities', { ws: ws.ref, user: 7, body: { name: 'a\u0000b', value: '1' } });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  assert.equal(await scalar(pool, 'SELECT count(*)::int FROM opportunities WHERE workspace_id = $1', [ws.id]), 0);
});
