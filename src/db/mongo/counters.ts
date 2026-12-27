import type { ClientSession, Db } from 'mongodb';
import { getMongoCollection } from './client.ts';
import { MONGO_COLLECTIONS, MONGO_COLLECTION_METADATA, type MongoCollectionName } from './collections.ts';
import type { CounterDoc } from './types.ts';

/**
 * Atomic Dual-ID Sequence Allocator (`counters` collection)
 *
 * Allocates strictly increasing positive integer IDs matching PostgreSQL `serial()` semantics,
 * preserving full compatibility with existing numeric URLs, API contracts, and frontend code.
 *
 * Only call inside authorized write workflows (never automatically during startup).
 */

export async function getNextSequenceId(
  collectionName: MongoCollectionName,
  options?: { db?: Db; session?: ClientSession }
): Promise<number> {
  if (!MONGO_COLLECTION_METADATA[collectionName]?.usesIntegerSequenceId) {
    throw new Error(`Collection "${collectionName}" does not use integer sequence IDs.`);
  }

  const col = getMongoCollection<CounterDoc>(MONGO_COLLECTIONS.counters, options?.db);
  const now = new Date();
  const updated = await col.findOneAndUpdate(
    { _id: collectionName },
    {
      $inc: { seq: 1 },
      $set: { updatedAt: now },
    },
    {
      upsert: true,
      returnDocument: 'after',
      ...(options?.session ? { session: options.session } : {}),
    }
  );

  const seq = updated?.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) {
    throw new Error(`Failed to allocate next sequence ID for "${collectionName}".`);
  }
  return seq;
}

/**
 * Reads the current sequence value without modifying it (returns 0 if uninitialized).
 */
export async function peekSequenceId(
  collectionName: MongoCollectionName,
  options?: { db?: Db; session?: ClientSession }
): Promise<number> {
  const col = getMongoCollection<CounterDoc>(MONGO_COLLECTIONS.counters, options?.db);
  const doc = await col.findOne(
    { _id: collectionName },
    options?.session ? { session: options.session } : undefined
  );
  return typeof doc?.seq === 'number' && Number.isSafeInteger(doc.seq) ? doc.seq : 0;
}

/**
 * Ensures the sequence counter is at least `minValue` (used after PostgreSQL data import).
 */
export async function ensureCounterAtLeast(
  collectionName: MongoCollectionName,
  minValue: number,
  options?: { db?: Db; session?: ClientSession }
): Promise<void> {
  if (!Number.isSafeInteger(minValue) || minValue < 0) {
    throw new Error('Counter minValue must be a non-negative integer.');
  }
  const col = getMongoCollection<CounterDoc>(MONGO_COLLECTIONS.counters, options?.db);
  await col.updateOne(
    { _id: collectionName },
    {
      $max: { seq: minValue },
      $set: { updatedAt: new Date() },
    },
    {
      upsert: true,
      ...(options?.session ? { session: options.session } : {}),
    }
  );
}
