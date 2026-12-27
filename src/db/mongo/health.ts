import {
  classifyMongoError,
  getMongoConfig,
  isMongoConfigured,
  type MongoErrorCategory,
} from './config.ts';
import {
  getMongoConnectionState,
  getMongoDb,
  initializeMongoDatabase,
} from './client.ts';

/**
 * Isolated MongoDB Health-Check & Diagnostics Utility
 *
 * - Never returns credentials, connection strings, or internal stack traces.
 */

export interface MongoHealthReport {
  configured: boolean;
  connected: boolean;
  reachable: boolean;
  databaseName: string;
  latencyMs: number | null;
  errorCategory?: MongoErrorCategory;
  message?: string;
}

export async function checkMongoHealth(options?: {
  timeoutMs?: number;
  connectIfNeeded?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<MongoHealthReport> {
  const env = options?.env ?? process.env;
  const databaseName = (env.MONGODB_DB_NAME || '').trim();

  if (!isMongoConfigured(env)) {
    return {
      configured: false,
      connected: false,
      reachable: false,
      databaseName,
      latencyMs: null,
      errorCategory: 'NOT_CONFIGURED',
      message: 'MONGODB_URI is not set in the environment.',
    };
  }

  try {
    getMongoConfig(env);
  } catch (err) {
    const classified = classifyMongoError(err);
    return {
      configured: false,
      connected: false,
      reachable: false,
      databaseName,
      latencyMs: null,
      errorCategory: classified.category,
      message: classified.safeMessage,
    };
  }

  const timeoutMs = Math.max(500, Math.min(10_000, options?.timeoutMs ?? 2_500));
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    const pingWork = async () => {
      const state = getMongoConnectionState();
      const db = state.connected
        ? getMongoDb()
        : options?.connectIfNeeded
        ? await initializeMongoDatabase({ env, skipPing: true })
        : null;

      if (!db) {
        return { connected: false, reachable: false };
      }
      await db.command({ ping: 1 });
      return { connected: true, reachable: true };
    };

    const res = await Promise.race([
      pingWork(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error('MongoDB health ping timed out.');
          timeoutErr.name = 'MongoNetworkTimeoutError';
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);

    if (!res.connected) {
      return {
        configured: true,
        connected: false,
        reachable: false,
        databaseName,
        latencyMs: null,
        errorCategory: 'NOT_CONNECTED',
        message: 'MongoDB client is configured but not yet initialized.',
      };
    }

    return {
      configured: true,
      connected: true,
      reachable: true,
      databaseName,
      latencyMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    const classified = classifyMongoError(err);
    return {
      configured: true,
      connected: getMongoConnectionState().connected,
      reachable: false,
      databaseName,
      latencyMs: Math.round(performance.now() - t0),
      errorCategory: classified.category,
      message: classified.safeMessage,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
