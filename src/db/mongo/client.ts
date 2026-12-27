import { MongoClient, type Db, type MongoClientOptions, type Collection, type Document } from 'mongodb';
import {
  classifyMongoError,
  getMongoConfig,
  MongoConfigError,
  type MongoRuntimeConfig,
} from './config.ts';
import type { MongoCollectionName } from './collections.ts';

/**
 * Centralized Singleton MongoDB Atlas Connection Manager
 *
 * - Reuses a single MongoClient and pooled connections across requests.
 * - Never auto-connects on module import.
 * - Never creates collections or indexes automatically on startup.
 * - Never prints credentials or MONGODB_URI in logs or errors.
 * - Fully isolated from PostgreSQL (src/db/index.ts remains active).
 */

interface MongoState {
  client: MongoClient | null;
  db: Db | null;
  dbName: string | null;
  connectPromise: Promise<Db> | null;
  configFingerprint: string | null;
}

declare global {
  var _scholarpressMongoState: MongoState | undefined;
}

function getState(): MongoState {
  if (!global._scholarpressMongoState) {
    global._scholarpressMongoState = {
      client: null,
      db: null,
      dbName: null,
      connectPromise: null,
      configFingerprint: null,
    };
  }
  return global._scholarpressMongoState;
}

function buildClientOptions(cfg: MongoRuntimeConfig): MongoClientOptions {
  return {
    maxPoolSize: cfg.maxPoolSize,
    minPoolSize: cfg.minPoolSize,
    serverSelectionTimeoutMS: cfg.serverSelectionTimeoutMS,
    connectTimeoutMS: cfg.connectTimeoutMS,
    socketTimeoutMS: cfg.socketTimeoutMS,
    retryWrites: cfg.retryWrites,
    w: 'majority',
    appName: cfg.appName,
  };
}

function buildSafeFingerprint(cfg: MongoRuntimeConfig): string {
  // Non-secret identity fingerprint to detect config switches without retaining raw URI text
  return `${cfg.dbName}|${cfg.maxPoolSize}|${cfg.minPoolSize}|${cfg.serverSelectionTimeoutMS}|${cfg.uri.length}`;
}

/**
 * Initializes (or reuses) the shared MongoDB client and validates reachability via ping.
 * Supports dependency injection of a MongoClient factory for isolated unit testing.
 */
export async function initializeMongoDatabase(options?: {
  env?: NodeJS.ProcessEnv;
  clientFactory?: (uri: string, opts: MongoClientOptions) => MongoClient;
  skipPing?: boolean;
}): Promise<Db> {
  const cfg = getMongoConfig(options?.env ?? process.env);
  const state = getState();
  const fingerprint = buildSafeFingerprint(cfg);

  if (state.db && state.client && state.configFingerprint === fingerprint) {
    return state.db;
  }

  if (state.connectPromise) {
    return state.connectPromise;
  }

  const factory = options?.clientFactory ?? ((uri, opts) => new MongoClient(uri, opts));

  const connectPromise = (async (): Promise<Db> => {
    const client = factory(cfg.uri, buildClientOptions(cfg));
    try {
      await client.connect();
      const db = client.db(cfg.dbName);
      if (!options?.skipPing) {
        await db.command({ ping: 1 });
      }
      state.client = client;
      state.db = db;
      state.dbName = cfg.dbName;
      state.configFingerprint = fingerprint;
      return db;
    } catch (err) {
      try {
        await client.close();
      } catch {
        // Ignore cleanup failure during aborted connect
      }
      const classified = classifyMongoError(err);
      throw new MongoConfigError(classified.category, classified.safeMessage);
    } finally {
      state.connectPromise = null;
    }
  })();

  state.connectPromise = connectPromise;
  return connectPromise;
}

/**
 * Returns the active shared MongoDB client, or null if not initialized.
 */
export function getMongoClient(): MongoClient | null {
  return getState().client;
}

/**
 * Returns the active shared MongoDB database instance (`scholarpress` by default).
 * Throws MongoConfigError('NOT_CONNECTED', ...) if not yet initialized.
 */
export function getMongoDb(): Db {
  const state = getState();
  if (!state.db) {
    throw new MongoConfigError(
      'NOT_CONNECTED',
      'MongoDB database is not initialized. Call initializeMongoDatabase() first.'
    );
  }
  return state.db;
}

/**
 * Returns a typed MongoDB collection reference from the shared database instance.
 */
export function getMongoCollection<T extends Document = Document>(
  name: MongoCollectionName,
  dbOverride?: Db
): Collection<T> {
  const db = dbOverride ?? getMongoDb();
  return db.collection<T>(name);
}

/**
 * Returns true if the shared client and database handle are initialized.
 */
export function isMongoConnected(): boolean {
  const state = getState();
  return Boolean(state.client && state.db);
}

/**
 * Returns safe runtime connection metadata (never includes URI or credentials).
 */
export function getMongoConnectionState(): {
  connected: boolean;
  initializing: boolean;
  databaseName: string | null;
} {
  const state = getState();
  return {
    connected: Boolean(state.client && state.db),
    initializing: Boolean(state.connectPromise),
    databaseName: state.dbName,
  };
}

/**
 * Gracefully closes the shared MongoDB connection pool and clears singleton state.
 * Safe to call multiple times (idempotent).
 */
export async function closeMongoClient(): Promise<void> {
  const state = getState();
  const activeClient = state.client;
  state.client = null;
  state.db = null;
  state.dbName = null;
  state.connectPromise = null;
  state.configFingerprint = null;

  if (activeClient) {
    try {
      await activeClient.close();
    } catch {
      // Safe no-op on shutdown errors; never log raw URI/errors
    }
  }
}
