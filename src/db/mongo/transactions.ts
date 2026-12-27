import type { ClientSession, MongoClient, TransactionOptions } from 'mongodb';
import { getMongoClient } from './client.ts';
import { classifyMongoError, MongoConfigError } from './config.ts';

/**
 * Reusable MongoDB Multi-Document ACID Transaction Abstraction
 *
 * Deployment Requirement:
 * - MongoDB multi-document transactions require a Replica Set or Sharded Cluster.
 * - Target Atlas Cluster (`cluster1`, MongoDB 8.0.40, 3-node Replica Set) supports transactions;
 *   exact M0 shared-tier latency/timeout limits remain NOT VERIFIED until authorized live testing.
 *
 * Safety Guarantees:
 * - Prevents accidental nested transactions: if an active `existingSession` is supplied,
 *   the callback reuses that session without starting a second transaction.
 * - Always ends newly created sessions inside `finally` (even on abort or error).
 * - Never logs connection strings or secrets.
 */

export const DEFAULT_TRANSACTION_OPTIONS: TransactionOptions = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
  readPreference: 'primary',
};

export interface MongoTransactionContext {
  session: ClientSession;
  reusedSession: boolean;
}

export async function withMongoTransaction<T>(
  work: (session: ClientSession) => Promise<T>,
  options?: {
    client?: MongoClient;
    existingSession?: ClientSession;
    transactionOptions?: TransactionOptions;
  }
): Promise<T> {
  // Prevent nested transaction misuse by safely joining an already active session
  if (options?.existingSession) {
    if (!options.existingSession.inTransaction()) {
      throw new MongoConfigError(
        'TRANSACTION_ERROR',
        'Provided existingSession is not inside an active transaction.'
      );
    }
    return work(options.existingSession);
  }

  const client = options?.client ?? getMongoClient();
  if (!client) {
    throw new MongoConfigError(
      'NOT_CONNECTED',
      'Cannot start MongoDB transaction: client is not initialized.'
    );
  }

  const session = client.startSession();
  try {
    let result!: T;
    await session.withTransaction(async () => {
      result = await work(session);
    }, options?.transactionOptions ?? DEFAULT_TRANSACTION_OPTIONS);
    return result;
  } catch (err) {
    // Preserve application-level domain errors (e.g. 400/409 from auth workflows)
    // so routes return accurate HTTP status codes and payloads.
    if (
      err &&
      typeof err === 'object' &&
      typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
    ) {
      throw err;
    }
    const classified = classifyMongoError(err);
    throw new MongoConfigError(classified.category, classified.safeMessage);
  } finally {
    await session.endSession();
  }
}
