import pg from 'pg';

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(
  connectionString: string,
  max: number,
  onError?: (err: Error) => void,
): Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // An idle client that loses its connection emits 'error' on the pool; without a listener that
  // would crash the process.
  pool.on('error', onError ?? (() => undefined));
  return pool;
}

export interface TxOptions {
  isolation?: 'read committed' | 'repeatable read' | 'serializable';
  readOnly?: boolean;
}

// pg-pool removes its idle 'error' listener while a client is checked out, and pg's Client emits
// 'error' when its connection ends unexpectedly (DB restart, tunnel drop, pg_terminate_backend,
// idle_in_transaction_session_timeout), even while a query is active. With no listener that emit is
// an uncaught exception that kills the tier. Every checked-out client therefore gets a listener
// for its whole checkout; the failed query still rejects, and a broken client is destroyed on
// release instead of going back to the pool.
export async function withClient<T>(
  pool: Pool,
  fn: (client: PoolClient, markBroken: () => void) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  let broken = false;
  const onError = (error: Error): void => {
    connectionError = error;
  };
  client.on('error', onError);
  try {
    return await fn(client, () => {
      broken = true;
    });
  } finally {
    client.off('error', onError);
    client.release(connectionError ?? broken);
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  options: TxOptions = {},
): Promise<T> {
  return withClient(pool, async (client, markBroken) => {
    let begin = 'BEGIN';
    if (options.isolation) begin += ` ISOLATION LEVEL ${options.isolation.toUpperCase()}`;
    if (options.readOnly) begin += ' READ ONLY';
    await client.query(begin);
    try {
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The connection itself failed; do not return it to the pool.
        markBroken();
      }
      throw error;
    }
  });
}

export function pgErrorCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (pgErrorCode(error) !== '23505') return false;
  if (constraint === undefined) return true;
  return (error as { constraint?: unknown }).constraint === constraint;
}
