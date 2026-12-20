import { Pool, PoolClient } from 'pg';
import { types } from 'pg';
import { config } from '../config/config';

// bigint (int8) as JS number: ids stay far below 2^53. numeric stays a string (money).
types.setTypeParser(20, (v) => Number(v));

export function createPool(max: number, applicationName: string): Pool {
  return new Pool({ connectionString: config.databaseUrl, max, application_name: applicationName });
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
