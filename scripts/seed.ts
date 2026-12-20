import { Client } from 'pg';
import { config } from '../src/config/config';

// Two-int key, apart from the job locks' bigint keys; (727274, 1) is the migrator's.
const SEED_LOCK_KEY = [727274, 2];
const DAYS_BACK = 548;
const USERS = 50;

const STAGES: Array<[name: string, weight: number]> = [
  ['New Lead', 22],
  ['Contacted', 17],
  ['Qualified', 13],
  ['Discovery', 10],
  ['Demo Scheduled', 8],
  ['Proposal Sent', 7],
  ['Negotiation', 5],
  ['Contract Sent', 3],
  ['Verbal Commit', 2],
  ['Closed Won', 6],
  ['Closed Lost', 5],
  ['On Hold', 2],
];

interface WorkspaceSpec {
  name: string;
  deals: number;
}

const SMALL_SET: WorkspaceSpec[] = [2000, 2750, 3500, 4250, 5000].map((deals, i) => ({
  name: `Small workspace ${i + 1}`,
  deals,
}));
const MAIN: WorkspaceSpec = { name: 'Main workspace', deals: 20_000 };
const LARGE: WorkspaceSpec = { name: 'Large workspace', deals: 500_000 };

function parseSize(argv: string[]): 'small' | 'large' {
  const i = argv.findIndex((a) => a === '--size' || a.startsWith('--size='));
  if (i === -1) return 'small';
  const value = argv[i].includes('=') ? argv[i].split('=')[1] : argv[i + 1];
  if (value !== 'small' && value !== 'large') throw new Error(`--size must be small or large, got "${value}"`);
  return value;
}

async function createWorkspace(client: Client, spec: WorkspaceSpec): Promise<void> {
  await client.query('BEGIN');
  try {
    const ws = await client.query('INSERT INTO workspaces (name) VALUES ($1) RETURNING id', [spec.name]);
    const wsId: number = Number(ws.rows[0].id);
    await client.query(
      `INSERT INTO stages (workspace_id, name, sort_order)
       SELECT $1, s.name, s.ord FROM unnest($2::text[]) WITH ORDINALITY AS s(name, ord)`,
      [wsId, STAGES.map(([name]) => name)],
    );
    // Stage is picked by a random draw against cumulative weights; ids follow created_at like real inserts do.
    await client.query(
      `WITH w AS (
         SELECT st.id AS stage_id, st.sort_order,
                (sum(x.weight) OVER (ORDER BY x.ord) - x.weight)::float8 / sum(x.weight) OVER () AS lo,
                sum(x.weight) OVER (ORDER BY x.ord)::float8 / sum(x.weight) OVER () AS hi
         FROM unnest($3::int[]) WITH ORDINALITY AS x(weight, ord)
         JOIN stages st ON st.workspace_id = $1 AND st.sort_order = x.ord
       ),
       r AS (
         SELECT g, random() AS r_stage, random() AS r_status, random() AS r_user, random() AS r_value
         FROM generate_series(1, $2::int) AS g
       )
       INSERT INTO opportunities (workspace_id, stage_id, name, value, status, created_by, updated_by, created_at, updated_at)
       SELECT $1, w.stage_id, $4 || ' deal ' || r.g,
              round((500 * power(1000, r.r_value))::numeric, 2),
              CASE
                WHEN w.sort_order = 10 THEN 'won'
                WHEN w.sort_order = 11 THEN 'lost'
                WHEN r.r_status < 0.92 THEN 'open'
                WHEN r.r_status < 0.96 THEN 'abandoned'
                WHEN r.r_status < 0.98 THEN 'won'
                ELSE 'lost'
              END,
              u.user_id, u.user_id, t.ts, t.ts
       FROM r
       JOIN w ON r.r_stage >= w.lo AND (r.r_stage < w.hi OR w.sort_order = 12)
       CROSS JOIN LATERAL (SELECT 1 + floor(${USERS} * r.r_user)::bigint AS user_id) u
       CROSS JOIN LATERAL (SELECT now() - ($2::int - r.g)::float8 / $2::int * interval '${DAYS_BACK} days' AS ts) t
       ORDER BY r.g`,
      [wsId, spec.deals, STAGES.map(([, weight]) => weight), spec.name],
    );
    await client.query(
      `INSERT INTO opportunity_history (opportunity_id, stage_id, status, job_id, created_by, created_at)
       SELECT id, stage_id, status, NULL, created_by, created_at FROM opportunities WHERE workspace_id = $1`,
      [wsId],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

async function main(): Promise<void> {
  const size = parseSize(process.argv.slice(2));
  const wanted = size === 'large' ? [LARGE, ...SMALL_SET] : [MAIN, ...SMALL_SET];
  const client = new Client({ connectionString: config.databaseUrl, application_name: 'seed' });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1::int, $2::int)', SEED_LOCK_KEY);
    const started = Date.now();
    const created: string[] = [];
    for (const spec of wanted) {
      const exists = await client.query('SELECT 1 FROM workspaces WHERE name = $1', [spec.name]);
      if (exists.rowCount) continue;
      const t0 = Date.now();
      await createWorkspace(client, spec);
      created.push(spec.name);
      console.log(`created ${spec.name}: ${spec.deals} deals in ${Date.now() - t0} ms`);
    }
    if (created.length) {
      const t0 = Date.now();
      await client.query('ANALYZE workspaces, stages, opportunities, opportunity_history');
      console.log(`analyze: ${Date.now() - t0} ms`);
    }
    console.log(`seed --size ${size}: ${created.length ? `created ${created.length}` : 'nothing to do'} in ${Date.now() - started} ms`);
    const rows = await client.query(
      `SELECT w.name, w.reference_id, (SELECT count(*) FROM opportunities o WHERE o.workspace_id = w.id) AS deals
       FROM workspaces w WHERE w.name = ANY($1) ORDER BY w.id`,
      [[MAIN, LARGE, ...SMALL_SET].map((s) => s.name)],
    );
    for (const r of rows.rows) console.log(`${r.name}\t${r.reference_id}\t${r.deals}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
