import type { Db, MongoClient, MongoClientOptions } from 'mongodb';
import { closeMongoClient, getMongoConnectionState, initializeMongoDatabase } from './client.ts';
import { getMongoConfig, redactMongoSecrets } from './config.ts';
import { assertMongoOnlyBackendConfig, getAllBackendModes } from './mode.ts';

/**
 * MongoDB-Only Startup Initialization & Graceful Shutdown
 *
 * - Strictly requires DB_BACKEND=mongodb (fails fast if missing, invalid, or postgres).
 * - Validates MongoDB configuration and connects BEFORE accepting traffic.
 * - Fails startup clearly on invalid/unreachable MongoDB with zero fallback.
 * - Never prints credentials, URIs, or secrets.
 */

export interface MongoStartupResult {
  enabled: true;
  initialized: boolean;
  reused: boolean;
  mongoModules: string[];
}

export async function initializeMongoForStartup(options?: {
  env?: NodeJS.ProcessEnv;
  clientFactory?: (uri: string, opts: MongoClientOptions) => MongoClient;
  skipPing?: boolean;
}): Promise<MongoStartupResult> {
  const env = options?.env ?? process.env;
  assertMongoOnlyBackendConfig(env);
  const mongoModules = Object.keys(getAllBackendModes(env));

  // Validate configuration strictly before connecting (throws secret-free MongoConfigError)
  getMongoConfig(env);

  const stateBefore = getMongoConnectionState();
  if (stateBefore.connected) {
    return { enabled: true, initialized: true, reused: true, mongoModules };
  }

  try {
    await initializeMongoDatabase({
      env,
      clientFactory: options?.clientFactory,
      skipPing: options?.skipPing,
    });
    return { enabled: true, initialized: true, reused: false, mongoModules };
  } catch (err) {
    const safeMsg = redactMongoSecrets(err);
    throw new Error(
      `MongoDB startup initialization failed for module(s) [${mongoModules.join(', ')}]: ${safeMsg}`
    );
  }
}

export interface ShutdownResourcesOptions {
  closeMongo?: () => Promise<void>;
}

/**
 * Idempotently closes MongoDB resources during graceful shutdown.
 */
export async function shutdownDatabaseResources(
  options: ShutdownResourcesOptions = {}
): Promise<{ mongoClosed: boolean }> {
  let mongoClosed = false;

  const mongoCloser = options.closeMongo ?? closeMongoClient;
  try {
    await mongoCloser();
    mongoClosed = true;
  } catch {
    // Do not leak internal URIs/errors during shutdown
  }

  return { mongoClosed };
}

export type MongoDbHandle = Db;
