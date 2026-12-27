import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Db } from 'mongodb';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MongoConfigError } from '../config.ts';
import { getDiscoveryDbBackend } from '../mode.ts';
import {
  deleteContentEmbeddingMongo,
  getApprovedDiscoveryContentMongo,
  getContentEmbeddingMongo,
  getWatchProgressMongo,
  isMongoDiscoveryUnavailableError,
  listContentIdsMissingEmbeddingsMongo,
  listContinueWatchingRowsMongo,
  loadContentEmbeddingSourceMongo,
  recordRecommendationEventMongo,
  upsertContentEmbeddingMongo,
  upsertWatchProgressMongo,
} from './discovery.ts';

function getPath(obj: Record<string, any>, path: string): any {
  return path.split('.').reduce((acc, p) => (acc == null ? undefined : acc[p]), obj);
}

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or') {
      if (!Array.isArray(cond) || !cond.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const val = k.includes('.') ? getPath(doc, k) : doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond && (!Array.isArray(cond.$in) || !cond.$in.includes(val))) return false;
      if ('$ne' in cond && val === cond.$ne) return false;
      if ('$gt' in cond && !(typeof val === 'number' && val > cond.$gt)) return false;
      if ('$lt' in cond && !(typeof val === 'number' && val < cond.$lt)) return false;
      if ('$lte' in cond) {
        const tv = val instanceof Date ? val.getTime() : Number(val);
        const tc = cond.$lte instanceof Date ? cond.$lte.getTime() : Number(cond.$lte);
        if (tv > tc) return false;
      }
      if ('$exists' in cond && (val !== undefined) !== Boolean(cond.$exists)) return false;
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function createMockDiscoveryDb() {
  const stores = new Map<string, Array<Record<string, any>>>();
  const counters = new Map<string, number>();
  const getArr = (name: string) => {
    if (!stores.has(name)) stores.set(name, []);
    return stores.get(name)!;
  };
  const db = {
    collection(name: string) {
      return {
        find(filter: Record<string, any> = {}) {
          let rows = getArr(name).filter((d) => matches(d, filter));
          const cursor: any = {
            sort(spec: Record<string, number>) {
              const entries = Object.entries(spec);
              rows = rows.slice().sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? a[f].getTime() : a[f] ?? 0;
                  const bv = b[f] instanceof Date ? b[f].getTime() : b[f] ?? 0;
                  if (av < bv) return dir < 0 ? 1 : -1;
                  if (av > bv) return dir < 0 ? -1 : 1;
                }
                return 0;
              });
              return cursor;
            },
            limit(n: number) {
              rows = rows.slice(0, n);
              return cursor;
            },
            async toArray() {
              return structuredClone(rows);
            },
          };
          return cursor;
        },
        async findOne(filter: Record<string, any> = {}) {
          const hit = getArr(name).find((d) => matches(d, filter));
          return hit ? structuredClone(hit) : null;
        },
        async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>) {
          if (name === MONGO_COLLECTIONS.counters) {
            const key = String(filter._id);
            const next = (counters.get(key) || 0) + (update.$inc?.seq || 1);
            counters.set(key, next);
            return { _id: key, seq: next };
          }
          return null;
        },
        async insertOne(doc: Record<string, any>) {
          getArr(name).push(structuredClone(doc));
          return { insertedId: doc.id };
        },
        async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
          const arr = getArr(name);
          let idx = arr.findIndex((d) => matches(d, filter));
          if (idx === -1) {
            if (!opts?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            const created: Record<string, any> = {};
            if (update.$setOnInsert) Object.assign(created, structuredClone(update.$setOnInsert));
            if (update.$set) Object.assign(created, structuredClone(update.$set));
            if (update.$max) {
              for (const [k, v] of Object.entries(update.$max)) created[k] = v;
            }
            arr.push(created);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
          }
          const target = arr[idx];
          if (update.$set) Object.assign(target, structuredClone(update.$set));
          if (update.$max) {
            for (const [k, v] of Object.entries(update.$max)) {
              const cur = Number(target[k] ?? -Infinity);
              target[k] = Math.max(cur, Number(v));
            }
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async deleteOne(filter: Record<string, any>) {
          const arr = getArr(name);
          const idx = arr.findIndex((d) => matches(d, filter));
          if (idx === -1) return { deletedCount: 0 };
          arr.splice(idx, 1);
          return { deletedCount: 1 };
        },
      };
    },
  } as unknown as Db;

  return {
    db,
    seed(name: string, docs: Array<Record<string, any>>) {
      stores.set(name, structuredClone(docs));
    },
    getStore(name: string) {
      return getArr(name);
    },
  };
}

describe('Discovery, Watch Progress & Embeddings Sub-Phase 4D (MOCKED)', () => {
  it('enforces MongoDB-only discovery backend mode and classifies 503 unavailability', () => {
    assert.throws(() => getDiscoveryDbBackend({} as NodeJS.ProcessEnv));
    assert.equal(getDiscoveryDbBackend({ DB_BACKEND: 'mongodb' } as NodeJS.ProcessEnv), 'mongodb');
    assert.equal(getDiscoveryDbBackend({ DB_BACKEND: 'mongodb', DB_DISCOVERY_BACKEND: 'mongodb' } as NodeJS.ProcessEnv), 'mongodb');
    assert.throws(() => getDiscoveryDbBackend({ DB_BACKEND: 'mongodb', DB_DISCOVERY_BACKEND: 'postgres' } as NodeJS.ProcessEnv));
    assert.equal(isMongoDiscoveryUnavailableError(new MongoConfigError('NOT_CONNECTED', 'down')), true);
    assert.equal(isMongoDiscoveryUnavailableError(new Error('other')), false);
  });

  it('handles embedding create/update/delete, stale-job fencing, missing list, and invalid vector rejection', async () => {
    const env = createMockDiscoveryDb();
    env.seed(MONGO_COLLECTIONS.users, [{ id: 1, name: 'Dr. Rao' }]);
    env.seed(MONGO_COLLECTIONS.categories, [{ id: 2, name: 'Science' }]);
    env.seed(MONGO_COLLECTIONS.subjects, [{ id: 3, name: 'Biology' }]);
    env.seed(MONGO_COLLECTIONS.contentTags, [{ contentId: 10, tag: 'cells' }]);
    env.seed(MONGO_COLLECTIONS.contents, [
      { id: 10, creatorId: 1, categoryId: 2, subjectId: 3, title: 'Cell Bio', status: 'approved', deletedAt: null },
      { id: 11, creatorId: 1, categoryId: 2, subjectId: 3, title: 'Genetics', status: 'approved', deletedAt: null },
    ]);

    const src = await loadContentEmbeddingSourceMongo(10, { db: env.db });
    assert.ok(src);
    assert.equal(src!.creatorName, 'Dr. Rao');
    assert.deepEqual(src!.tags, ['cells']);

    // Reject non-finite vector
    await assert.rejects(() =>
      upsertContentEmbeddingMongo(
        {
          contentId: 10,
          metadataHash: 'h1',
          embeddingModel: 'local-edu-v1',
          vector: [0.5, NaN],
          fallbackVector: [0.5, 0.5],
          normalizedDoc: 'cell bio',
          extractedMeta: {},
        },
        { db: env.db }
      )
    );

    const t1 = new Date('2026-06-01T10:00:00Z');
    const t2 = new Date('2026-06-01T10:05:00Z');

    // Initial insert
    const ins = await upsertContentEmbeddingMongo(
      {
        contentId: 10,
        metadataHash: 'h1',
        embeddingModel: 'local-edu-v1',
        vector: [0.6, 0.8],
        fallbackVector: [0.6, 0.8],
        normalizedDoc: 'cell bio',
        extractedMeta: {},
        jobStartedAt: t1,
        now: t1,
      },
      { db: env.db }
    );
    assert.equal(ins.status, 'upserted');
    assert.equal(ins.dimensions, 2);

    // Duplicate unchanged job -> skipped
    const dup = await upsertContentEmbeddingMongo(
      {
        contentId: 10,
        metadataHash: 'h1',
        embeddingModel: 'local-edu-v1',
        vector: [0.6, 0.8],
        fallbackVector: [0.6, 0.8],
        normalizedDoc: 'cell bio',
        extractedMeta: {},
        jobStartedAt: t2,
        now: t2,
      },
      { db: env.db }
    );
    assert.equal(dup.status, 'skipped_unchanged');

    // Newer job updates hash
    const upd = await upsertContentEmbeddingMongo(
      {
        contentId: 10,
        metadataHash: 'h2',
        embeddingModel: 'local-edu-v1',
        vector: [0.8, 0.6],
        fallbackVector: [0.8, 0.6],
        normalizedDoc: 'cell bio v2',
        extractedMeta: {},
        jobStartedAt: t2,
        now: t2,
      },
      { db: env.db }
    );
    assert.equal(upd.status, 'upserted');

    // Stale job started at t1 MUST NOT overwrite t2
    const stale = await upsertContentEmbeddingMongo(
      {
        contentId: 10,
        metadataHash: 'h_stale',
        embeddingModel: 'local-edu-v1',
        vector: [1, 0],
        fallbackVector: [1, 0],
        normalizedDoc: 'stale',
        extractedMeta: {},
        jobStartedAt: t1,
        now: t1,
      },
      { db: env.db }
    );
    assert.equal(stale.status, 'skipped_stale');
    const saved = await getContentEmbeddingMongo(10, { db: env.db });
    assert.equal(saved?.metadataHash, 'h2');
    assert.equal(env.getStore(MONGO_COLLECTIONS.contentEmbeddings).length, 1);

    // Missing list identifies content 11 only
    const missing = await listContentIdsMissingEmbeddingsMongo('local-edu-v1', { db: env.db });
    assert.deepEqual(missing, [11]);

    // Delete embedding
    const del = await deleteContentEmbeddingMongo(10, { db: env.db });
    assert.equal(del.deletedCount, 1);
    assert.equal(await getContentEmbeddingMongo(10, { db: env.db }), null);
  });

  it('enforces private per-user watch progress, monotonic concurrent max updates, continue watching filtering, and recommendation event dedup', async () => {
    const env = createMockDiscoveryDb();
    env.seed(MONGO_COLLECTIONS.contents, [
      { id: 10, title: 'Lecture 1', status: 'approved', deletedAt: null, durationSeconds: null },
    ]);

    const src = await getApprovedDiscoveryContentMongo(10, { db: env.db });
    assert.ok(src);

    // Concurrent-safe monotonic max: write 120s then older 60s -> stays at 120s
    await upsertWatchProgressMongo(
      {
        userId: 5,
        contentId: 10,
        watchedSeconds: 120,
        durationSeconds: 300,
        lastPositionSeconds: 120,
        completedEvent: false,
      },
      { db: env.db }
    );
    await upsertWatchProgressMongo(
      {
        userId: 5,
        contentId: 10,
        watchedSeconds: 60,
        durationSeconds: 300,
        lastPositionSeconds: 60,
        completedEvent: false,
      },
      { db: env.db }
    );

    const pUser5 = await getWatchProgressMongo(5, 10, { db: env.db });
    assert.equal(pUser5?.watchedSeconds, 120);
    assert.equal(pUser5?.progressPercent, 40);
    assert.equal(pUser5?.completed, false);
    // Duration backfilled onto content doc
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].durationSeconds, 300);

    // User privacy: user 6 cannot see user 5's watch progress
    assert.equal(await getWatchProgressMongo(6, 10, { db: env.db }), null);
    assert.deepEqual(await listContinueWatchingRowsMongo(6, 6, undefined, { db: env.db }), []);
    assert.equal((await listContinueWatchingRowsMongo(5, 6, undefined, { db: env.db })).length, 1);
    assert.equal((await listContinueWatchingRowsMongo(5, 6, 10, { db: env.db })).length, 0);

    // Completion at 100% removes from continue watching
    await upsertWatchProgressMongo(
      {
        userId: 5,
        contentId: 10,
        watchedSeconds: 300,
        durationSeconds: 300,
        lastPositionSeconds: 300,
        completedEvent: true,
      },
      { db: env.db }
    );
    assert.equal((await listContinueWatchingRowsMongo(5, 6, undefined, { db: env.db })).length, 0);

    // Recommendation event dedup
    const e1 = await recordRecommendationEventMongo(
      { userId: 5, sourceContentId: 10, targetContentId: 11, section: 'relatedVideos', eventType: 'click', eventKey: 'evt_1' },
      { db: env.db }
    );
    const e2 = await recordRecommendationEventMongo(
      { userId: 5, sourceContentId: 10, targetContentId: 11, section: 'relatedVideos', eventType: 'click', eventKey: 'evt_1' },
      { db: env.db }
    );
    assert.equal(e1.recorded, true);
    assert.equal(e2.recorded, false);
    assert.equal(e2.deduplicated, true);
  });
});
