import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    const useConnectionString = !process.env.SQL_HOST && Boolean(process.env.DATABASE_URL);
    // Keep pool modest by default so Render free/starter PostgreSQL connection caps (~20–97) are never exhausted
    const maxConnections = Math.max(
      4,
      Math.min(30, Number(process.env.PG_POOL_MAX || (process.env.NODE_ENV === 'production' ? 12 : 16)))
    );
    const commonConfig = {
      max: maxConnections,
      idleTimeoutMillis: 10_000,
      maxLifetimeSeconds: 300,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      query_timeout: 15_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      allowExitOnIdle: false,
    };

    const poolConfig = useConnectionString
      ? {
          connectionString: process.env.DATABASE_URL,
          ssl: process.env.DATABASE_URL?.includes('localhost')
            ? undefined
            : { rejectUnauthorized: false },
          ...commonConfig,
        }
      : {
          host: process.env.SQL_HOST,
          user: process.env.SQL_USER,
          password: process.env.SQL_PASSWORD,
          database: process.env.SQL_DB_NAME,
          ...commonConfig,
        };

    global._postgresPool = new Pool(poolConfig);

    global._postgresPool.on('error', (err) => {
      // pg-pool already evicts and closes the idle client before emitting 'error'.
      // Transient idle socket drops (e.g. Cloud SQL / proxy idle sweeps) are normal and recover automatically on next query.
      if (isTransientDbError(err)) {
        return;
      }
      const errObj = err as { code?: unknown; message?: unknown };
      console.error('Unexpected error on idle SQL pool client:', {
        code: errObj?.code ?? 'UNKNOWN',
        message: String(errObj?.message || err),
      });
    });
  }
  return global._postgresPool;
};

const pool = createPool();
export const db = drizzle(pool, { schema });
export { pool };

const TRANSIENT_PG_CODES = new Set([
  '57014', // query_canceled / statement_timeout
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
]);

export function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; cause?: unknown; message?: unknown };
  const code = String(e.code || (e.cause as { code?: unknown } | undefined)?.code || '').trim();
  if (code && TRANSIENT_PG_CODES.has(code)) return true;
  const msg = String(e.message || (e.cause as { message?: unknown } | undefined)?.message || '').toLowerCase();
  return (
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('connection terminated') ||
    msg.includes('canceling statement due to statement timeout') ||
    msg.includes('query read timeout') ||
    msg.includes('remaining connection slots are reserved') ||
    msg.includes('connect etimedout')
  );
}

export async function pingDatabase(timeoutMs = 1500): Promise<{ ok: boolean; latencyMs: number; errorCode?: string }> {
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('Database ping timed out');
          (timeoutErr as { code?: string }).code = 'ETIMEDOUT';
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
    return { ok: true, latencyMs: Math.round(performance.now() - t0) };
  } catch (err) {
    const code = err && typeof err === 'object' ? String((err as { code?: unknown }).code || 'DB_ERROR') : 'DB_ERROR';
    return { ok: false, latencyMs: Math.round(performance.now() - t0), errorCode: code };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

