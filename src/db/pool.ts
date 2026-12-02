import pg from 'pg';
import { config } from '../config';
import { logger } from '../logger';

// NUMERIC (money) and BIGINT (count(*)) come back as strings by default; the values here
// stay well inside JS number precision, so return numbers in JSON.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, parseFloat);
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => parseInt(v, 10));
// Keep DATE as 'YYYY-MM-DD'; converting to a JS Date would shift it by the server's UTC offset.
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);

const url = config.NODE_ENV === 'test' ? config.TEST_DATABASE_URL : config.DATABASE_URL;

export const pool = new pg.Pool({
  connectionString: url,
  max: config.DB_POOL_MAX,
  // UTC so timestamps serialised inside json_agg match top-level ones; a statement timeout bounds lock waits.
  options: `-c TimeZone=UTC -c statement_timeout=${config.DB_STATEMENT_TIMEOUT_MS}`,
});
pool.on('error', (err) => logger.error({ err }, 'idle pg client error'));

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
