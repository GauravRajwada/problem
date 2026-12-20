import { Pool, PoolClient } from 'pg';
import { types } from 'pg';
import { config } from '../config/config';

// bigint (int8) as JS number: ids stay far below 2^53. numeric stays a string (money).
types.setTypeParser(20, (v) => Number(v));

/**
 * A lost connection (e.g. the database restarts) emits 'error' on the pool for an idle client and on the
 * client itself while it is checked out. Without a listener either one crashes the process. The query in
 * flight still rejects, so callers see the failure and destroy the client.
 */
export function createPool(max: number, applicationName: string): Pool {
  const pool = new Pool({ connectionString: config.databaseUrl, max, application_name: applicationName });
  const logError = (err: Error) =>
    console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'pg_connection_error', pool: applicationName, error: err.message }));
  pool.on('error', logError);
  pool.on('connect', (client) => client.on('error', logError));
  return pool;
}

/**
 * Runs fn in one READ COMMITTED transaction on a client from pool.
 * A client that saw any error is destroyed (release(err)), never returned to the pool.
 */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    client.release();
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // connection may already be broken; it is destroyed below
    }
    client.release(err as Error);
    throw err;
  }
}
