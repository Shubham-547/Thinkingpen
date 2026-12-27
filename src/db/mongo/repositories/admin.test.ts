import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  getAdminDbBackend,
  getAuthDbBackend,
  getCatalogDbBackend,
  getCommunityDbBackend,
  getContentDbBackend,
  getSearchDbBackend,
} from '../mode.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MONGO_VALIDATORS } from '../validators.ts';
import { MONGO_INDEX_DEFINITIONS } from '../indexes.ts';
import {
  applyContentDeleteCascades,
  applyContentFileDeleteCascades,
  applyUserDeleteCascades,
  MONGO_CONTENT_DELETE_RULES,
  MONGO_CONTENT_FILE_DELETE_RULES,
  MONGO_USER_DELETE_RULES,
} from '../cascades.ts';
import { MongoConfigError } from '../config.ts';
import { getOrCompute, invalidateSettingsCache } from '../../../lib/cache.ts';
import {
  createEmailVerificationTokenMongo,
  createPasswordResetTokenMongo,
} from './auth.ts';
import {
  AdminValidationError,
  createContactMessageMongo,
  getAdminHistoryContentSnapshotMongo,
  getAdminHistoryUserSnapshotMongo,
  getAdminSettingMongo,
  getAdminSettingsMapMongo,
  getAuditLogByIdRawMongo,
  isMongoAdminUnavailableError,
  listAdminSettingsMongo,
  listAuditLogsRawMongo,
  listContentAuditLogsByEntityIdsMongo,
  listCreatorContentHistoryByContentIdMongo,
  listCreatorContentHistoryByContentIdsMongo,
  listCreatorContentHistoryMongo,
  listDeletedAccountLogsRawMongo,
  listEntityAuditLogsRawMongo,
  lookupAdminActorSummariesMongo,
  recordAuditLogMongo,
  recordCreatorContentHistoryAdminMongo,
  recordDeletedAccountLogMongo,
  seedDefaultAdminSettingsMongo,
  upsertAdminSettingMongo,
  upsertAdminSettingsBatchMongo,
} from './admin.ts';

/**
 * MOCKED Unit Tests — MongoDB Admin Settings, Governance & History Repository (STEP 4 — Sub-Phase 4A)
 *
 * IMPORTANT: Uses an in-memory mock Db/MongoClient with simulated unique constraints
 * and transactional sessions. Does NOT connect to live MongoDB Atlas or PostgreSQL.
 */

type Doc = Record<string, any>;

function matchesFilter(doc: Doc, filter: Doc): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    const val = doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond) {
        if (!Array.isArray(cond.$in) || !cond.$in.includes(val)) return false;
      } else {
        throw new Error(`Unsupported mock operator for ${key}`);
      }
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function projectDoc(doc: Doc, projection?: Record<string, number>): Doc {
  if (!projection) return structuredClone(doc);
  const includes = Object.entries(projection).filter(([k, v]) => k !== '_id' && v === 1);
  if (includes.length === 0) {
    const copy = structuredClone(doc);
    if (projection._id === 0) delete copy._id;
    return copy;
  }
  const out: Doc = {};
  for (const [k] of includes) {
    if (k in doc) out[k] = structuredClone(doc[k]);
  }
  return out;
}

function createMockAdminEnv(options?: {
  uniqueKeys?: Record<string, string[][]>;
  injectDuplicateOnce?: Record<string, boolean>;
}) {
  const stores = new Map<string, Doc[]>();
  const uniqueKeys = options?.uniqueKeys ?? {
    [MONGO_COLLECTIONS.adminSettings]: [['key']],
  };
  const injectDuplicateOnce = { ...(options?.injectDuplicateOnce ?? {}) };

  const getStore = (name: string): Doc[] => {
    let s = stores.get(name);
    if (!s) {
      s = [];
      stores.set(name, s);
    }
    return s;
  };

  const makeCollection = (name: string) => ({
    async findOne(filter: Doc, opts?: { projection?: Record<string, number> }) {
      const found = getStore(name).find((d) => matchesFilter(d, filter));
      return found ? projectDoc(found, opts?.projection) : null;
    },
    find(filter: Doc, opts?: { projection?: Record<string, number> }) {
      let rows = getStore(name)
        .filter((d) => matchesFilter(d, filter))
        .map((d) => projectDoc(d, opts?.projection));
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          const entries = Object.entries(spec);
          rows.sort((a, b) => {
            for (const [field, dir] of entries) {
              const av = a[field] instanceof Date ? a[field].getTime() : a[field];
              const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
              if (av < bv) return -1 * dir;
              if (av > bv) return 1 * dir;
            }
            return 0;
          });
          return cursor;
        },
        skip(n: number) {
          rows = rows.slice(n);
          return cursor;
        },
        limit(n: number) {
          rows = rows.slice(0, n);
          return cursor;
        },
        async toArray() {
          return rows;
        },
      };
      return cursor;
    },
    async insertOne(doc: Doc) {
      if (injectDuplicateOnce[name]) {
        injectDuplicateOnce[name] = false;
        const dupErr = Object.assign(new Error(`E11000 duplicate key error on ${name}`), {
          code: 11000,
        });
        throw dupErr;
      }
      const list = getStore(name);
      const keys = uniqueKeys[name] ?? [];
      for (const tuple of keys) {
        const collision = list.find((existing) => tuple.every((k) => existing[k] === doc[k]));
        if (collision) {
          const dupErr = Object.assign(new Error(`E11000 duplicate key error on ${name}`), {
            code: 11000,
          });
          throw dupErr;
        }
      }
      list.push(structuredClone(doc));
      return { insertedId: doc.id ?? list.length };
    },
    async findOneAndUpdate(
      filter: Doc,
      update: { $set?: Doc; $inc?: Doc; $setOnInsert?: Doc },
      opts?: { upsert?: boolean; returnDocument?: 'before' | 'after' }
    ) {
      const list = getStore(name);
      let idx = list.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) {
        if (!opts?.upsert) return null;
        const created: Doc = { ...structuredClone(filter), ...structuredClone(update.$setOnInsert ?? {}) };
        if (update.$inc) {
          for (const [k, v] of Object.entries(update.$inc)) {
            created[k] = (typeof created[k] === 'number' ? created[k] : 0) + Number(v);
          }
        }
        if (update.$set) Object.assign(created, structuredClone(update.$set));
        list.push(created);
        return structuredClone(created);
      }
      const before = structuredClone(list[idx]);
      if (update.$set) Object.assign(list[idx], structuredClone(update.$set));
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          list[idx][k] = (typeof list[idx][k] === 'number' ? list[idx][k] : 0) + Number(v);
        }
      }
      return opts?.returnDocument === 'before' ? before : structuredClone(list[idx]);
    },
    async updateMany(filter: Doc, update: { $set?: Doc }) {
      let modifiedCount = 0;
      for (const doc of getStore(name)) {
        if (matchesFilter(doc, filter)) {
          if (update.$set) Object.assign(doc, structuredClone(update.$set));
          modifiedCount += 1;
        }
      }
      return { modifiedCount };
    },
    async deleteMany(filter: Doc) {
      const list = getStore(name);
      const kept = list.filter((d) => !matchesFilter(d, filter));
      const deletedCount = list.length - kept.length;
      stores.set(name, kept);
      return { deletedCount };
    },
    async deleteOne(filter: Doc) {
      const list = getStore(name);
      const idx = list.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      list.splice(idx, 1);
      return { deletedCount: 1 };
    },
  });

  const db = {
    collection(name: string) {
      return makeCollection(name);
    },
  } as unknown as Db;

  let inTx = false;
  const session = {
    inTransaction: () => inTx,
    withTransaction: async (fn: () => Promise<void>) => {
      inTx = true;
      const snapshot = new Map<string, Doc[]>();
      for (const [k, v] of stores.entries()) snapshot.set(k, structuredClone(v));
      try {
        await fn();
      } catch (err) {
        stores.clear();
        for (const [k, v] of snapshot.entries()) stores.set(k, v);
        throw err;
      } finally {
        inTx = false;
      }
    },
    endSession: async () => {},
  } as unknown as ClientSession;

  const client = {
    startSession: () => session,
  } as unknown as MongoClient;

  return {
    db,
    client,
    getStore,
    seed(name: string, docs: Doc[]) {
      stores.set(name, structuredClone(docs));
    },
  };
}

/**
 * Lightweight strict MongoDB `$jsonSchema` validator matcher covering the BSON keywords
 * used across Sub-Phase 4A's 7 validators (`bsonType`, `required`, `properties`,
 * `minimum`, `minLength`, `maxLength`, `enum`).
 */
function matchesBsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
    case 'string':
      return typeof value === 'string';
    case 'int':
      return typeof value === 'number' && Number.isInteger(value);
    case 'bool':
      return typeof value === 'boolean';
    case 'date':
      return value instanceof Date && !Number.isNaN(value.getTime());
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function validateAgainstJsonSchema(doc: unknown, schema: Doc): string[] {
  const errors: string[] = [];
  if (schema.bsonType) {
    const allowed = Array.isArray(schema.bsonType) ? schema.bsonType : [schema.bsonType];
    if (!allowed.some((t: string) => matchesBsonType(doc, t))) {
      errors.push(`root expected bsonType ${allowed.join('|')}`);
      return errors;
    }
  }
  if (!matchesBsonType(doc, 'object')) return errors;
  const obj = doc as Doc;

  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (!(key in obj) || obj[key] === undefined) {
        errors.push(`missing required field: ${key}`);
      }
    }
  }

  if (schema.properties && typeof schema.properties === 'object') {
    for (const [key, rule] of Object.entries<Doc>(schema.properties)) {
      if (!(key in obj)) continue;
      const val = obj[key];
      if (rule.bsonType) {
        const allowed = Array.isArray(rule.bsonType) ? rule.bsonType : [rule.bsonType];
        if (!allowed.some((t: string) => matchesBsonType(val, t))) {
          errors.push(`field ${key} expected bsonType ${allowed.join('|')}`);
          continue;
        }
      }
      if (Array.isArray(rule.enum) && !rule.enum.includes(val)) {
        errors.push(`field ${key} value ${String(val)} not in enum [${rule.enum.join(', ')}]`);
      }
      if (typeof val === 'number' && typeof rule.minimum === 'number' && val < rule.minimum) {
        errors.push(`field ${key} below minimum ${rule.minimum}`);
      }
      if (typeof val === 'string') {
        if (typeof rule.minLength === 'number' && val.length < rule.minLength) {
          errors.push(`field ${key} shorter than minLength ${rule.minLength}`);
        }
        if (typeof rule.maxLength === 'number' && val.length > rule.maxLength) {
          errors.push(`field ${key} longer than maxLength ${rule.maxLength}`);
        }
      }
    }
  }
  return errors;
}

const origBackendEnv = {
  DB_ADMIN_BACKEND: process.env.DB_ADMIN_BACKEND,
  DB_AUTH_BACKEND: process.env.DB_AUTH_BACKEND,
  DB_CATALOG_BACKEND: process.env.DB_CATALOG_BACKEND,
  DB_CONTENT_BACKEND: process.env.DB_CONTENT_BACKEND,
  DB_SEARCH_BACKEND: process.env.DB_SEARCH_BACKEND,
  DB_COMMUNITY_BACKEND: process.env.DB_COMMUNITY_BACKEND,
};

afterEach(() => {
  for (const [k, v] of Object.entries(origBackendEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  invalidateSettingsCache();
});

describe('Sub-Phase 4A: DB_ADMIN_BACKEND Feature Flag', () => {
  it('enforces MongoDB-only admin and module backend resolution', () => {
    const env = { DB_BACKEND: 'mongodb' } as NodeJS.ProcessEnv;
    assert.throws(() => getAdminDbBackend({} as NodeJS.ProcessEnv));
    assert.equal(getAdminDbBackend(env), 'mongodb');
    assert.equal(getAdminDbBackend({ DB_BACKEND: 'mongodb', DB_ADMIN_BACKEND: 'MONGODB' }), 'mongodb');
    assert.throws(() => getAdminDbBackend({ DB_BACKEND: 'mongodb', DB_ADMIN_BACKEND: 'postgres' }));
    assert.throws(() => getAdminDbBackend({ DB_BACKEND: 'mongodb', DB_ADMIN_BACKEND: 'invalid' }));
    assert.equal(getAuthDbBackend(env), 'mongodb');
    assert.equal(getCatalogDbBackend(env), 'mongodb');
    assert.equal(getContentDbBackend(env), 'mongodb');
    assert.equal(getSearchDbBackend(env), 'mongodb');
    assert.equal(getCommunityDbBackend(env), 'mongodb');
  });
});

describe('Sub-Phase 4A: admin_settings Repository & Cache Invalidation (MOCKED)', () => {
  it('handles full settings lifecycle including idempotent seed and E11000 concurrent insert retry', async () => {
    const env = createMockAdminEnv();

    const insertedCount = await seedDefaultAdminSettingsMongo(
      [
        { key: 'site_name', value: 'ScholarPress' },
        { key: 'default_commission_rate', value: '10' },
      ],
      env
    );
    assert.equal(insertedCount, 2);

    await upsertAdminSettingMongo(
      { key: 'default_commission_rate', value: '15', updatedBy: 7 },
      env
    );

    // Re-seeding MUST NOT overwrite existing values
    const secondSeed = await seedDefaultAdminSettingsMongo(
      [
        { key: 'site_name', value: 'WrongName' },
        { key: 'default_commission_rate', value: '99' },
        { key: 'announcement_banner', value: 'Welcome!' },
      ],
      env
    );
    assert.equal(secondSeed, 1);

    const map = await getAdminSettingsMapMongo(env);
    assert.deepEqual(map, {
      site_name: 'ScholarPress',
      default_commission_rate: '15',
      announcement_banner: 'Welcome!',
    });

    await upsertAdminSettingsBatchMongo(
      { min_withdrawal_inr: 250, require_content_approval: false },
      9,
      env
    );

    const list = await listAdminSettingsMongo(env);
    assert.deepEqual(
      list.map((d) => d.key),
      [
        'announcement_banner',
        'default_commission_rate',
        'min_withdrawal_inr',
        'require_content_approval',
        'site_name',
      ]
    );
    assert.equal((await getAdminSettingMongo('min_withdrawal_inr', env))?.value, '250');
    assert.equal((await getAdminSettingMongo('min_withdrawal_inr', env))?.updatedBy, 9);
    assert.equal(await getAdminSettingMongo('does_not_exist', env), null);

    // Verify concurrent E11000 retry updates the winning document cleanly
    const origCollection = env.db.collection.bind(env.db);
    let injected = false;
    const racingDb = {
      collection(name: string) {
        const col = origCollection(name);
        if (name !== MONGO_COLLECTIONS.adminSettings) return col;
        return {
          ...col,
          async insertOne(doc: Doc) {
            if (!injected) {
              injected = true;
              env.getStore(name).push({
                id: 99,
                key: doc.key,
                value: 'stale_winner',
                description: null,
                updatedBy: null,
                updatedAt: new Date(),
              });
              throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
            }
            return col.insertOne(doc);
          },
        };
      },
    } as unknown as Db;

    const raced = await upsertAdminSettingMongo(
      { key: 'race_key', value: 'final_value', updatedBy: 3 },
      { db: racingDb }
    );
    assert.equal(raced.key, 'race_key');
    assert.equal(raced.value, 'final_value');
    assert.equal(raced.updatedBy, 3);
    assert.equal(raced.id, 99);
  });

  it('invalidates cached settings map when invalidateSettingsCache() is called', async () => {
    const env = createMockAdminEnv();
    await upsertAdminSettingMongo({ key: 'site_name', value: 'V1' }, env);

    const first = await getOrCompute('settings:map_v1', 60_000, () => getAdminSettingsMapMongo(env));
    assert.equal(first.site_name, 'V1');

    await upsertAdminSettingMongo({ key: 'site_name', value: 'V2' }, env);
    const cached = await getOrCompute('settings:map_v1', 60_000, () => getAdminSettingsMapMongo(env));
    assert.equal(cached.site_name, 'V1');

    invalidateSettingsCache();
    const refreshed = await getOrCompute('settings:map_v1', 60_000, () => getAdminSettingsMapMongo(env));
    assert.equal(refreshed.site_name, 'V2');
  });
});

describe('Sub-Phase 4A: audit_logs, deleted_account_logs, creator_content_history & contact_messages (MOCKED)', () => {
  it('records and queries audit logs with ordering, limit, entity timeline, and batch lookup', async () => {
    const env = createMockAdminEnv();
    const t1 = new Date('2026-01-01T10:00:00Z');
    const t2 = new Date('2026-01-01T11:00:00Z');
    const t3 = new Date('2026-01-01T12:00:00Z');

    const a1 = await recordAuditLogMongo(
      { actorId: 1, action: 'content_created', entityType: 'content', entityId: 42, details: { title: 'Notes' }, createdAt: t1 },
      env
    );
    await recordAuditLogMongo(
      { actorId: 2, action: 'content_approved', entityType: 'content', entityId: '42', ipAddress: '127.0.0.1', createdAt: t2 },
      env
    );
    await recordAuditLogMongo(
      { actorId: null, action: 'settings_updated', entityType: 'settings', entityId: 'global', createdAt: t3 },
      env
    );

    const desc = await listAuditLogsRawMongo(2, env);
    assert.deepEqual(
      desc.map((r) => r.action),
      ['settings_updated', 'content_approved']
    );

    const fetched = await getAuditLogByIdRawMongo(a1.id, env);
    assert.equal(fetched?.action, 'content_created');
    assert.equal(await getAuditLogByIdRawMongo(999, env), null);

    const timelineAsc = await listEntityAuditLogsRawMongo('content', '42', { sortOrder: 'asc' }, env);
    assert.deepEqual(
      timelineAsc.map((r) => r.action),
      ['content_created', 'content_approved']
    );

    const timelineDesc = await listEntityAuditLogsRawMongo('content', '42', { sortOrder: 'desc', limit: 1 }, env);
    assert.deepEqual(
      timelineDesc.map((r) => r.action),
      ['content_approved']
    );

    const byEntityIds = await listContentAuditLogsByEntityIdsMongo(['42', '42', '999'], 50, env);
    assert.equal(byEntityIds.length, 2);
    assert.equal(byEntityIds[0].action, 'content_approved');
    assert.deepEqual(await listContentAuditLogsByEntityIdsMongo([], 50, env), []);
  });

  it('records and lists deleted_account_logs in descending order with cross-module actor lookup', async () => {
    const env = createMockAdminEnv();
    env.seed(MONGO_COLLECTIONS.users, [
      { id: 10, name: 'Admin One', email: 'admin1@example.com' },
    ]);

    await recordDeletedAccountLogMongo(
      {
        deletedUserEmail: 'old@example.com',
        deletedUserName: 'Old User',
        deletedRole: 'user',
        reason: 'Policy violation',
        deletedBy: 10,
        emailSent: true,
        emailStatusNote: 'Delivered',
      },
      env
    );
    await recordDeletedAccountLogMongo(
      {
        deletedUserEmail: 'second@example.com',
        deletedUserName: 'Second User',
        reason: 'User request',
        deletedBy: null,
      },
      env
    );

    const logs = await listDeletedAccountLogsRawMongo(200, env);
    assert.equal(logs.length, 2);
    const actors = await lookupAdminActorSummariesMongo([10, 10, 999], env);
    assert.equal(actors.size, 1);
    assert.equal(actors.get(10)?.email, 'admin1@example.com');
  });

  it('records and queries creator_content_history by creator, contentId, and contentIds', async () => {
    const env = createMockAdminEnv();
    const t1 = new Date('2026-02-01T08:00:00Z');
    const t2 = new Date('2026-02-01T09:00:00Z');

    await recordCreatorContentHistoryAdminMongo(
      { creatorId: 5, contentId: 101, action: 'submitted', contentTitle: 'Calculus I', contentType: 'notes', createdAt: t1 },
      env
    );
    await recordCreatorContentHistoryAdminMongo(
      { creatorId: 5, contentId: 101, action: 'approved', contentTitle: 'Calculus I', contentType: 'notes', authorName: 'Dr. Rao', createdAt: t2 },
      env
    );
    await recordCreatorContentHistoryAdminMongo(
      { creatorId: 6, contentId: 102, action: 'submitted', contentTitle: 'Physics II', contentType: 'pdf', createdAt: t2 },
      env
    );

    const forCreator5 = await listCreatorContentHistoryMongo(5, 50, env);
    assert.deepEqual(
      forCreator5.map((h) => h.action),
      ['approved', 'submitted']
    );

    const asc = await listCreatorContentHistoryByContentIdMongo(101, 'asc', env);
    assert.deepEqual(
      asc.map((h) => h.action),
      ['submitted', 'approved']
    );

    const desc = await listCreatorContentHistoryByContentIdMongo(101, 'desc', env);
    assert.deepEqual(
      desc.map((h) => h.action),
      ['approved', 'submitted']
    );

    const scoped = await listCreatorContentHistoryByContentIdsMongo(5, [101, 102], env);
    assert.equal(scoped.length, 2);
    assert.ok(scoped.every((h) => h.creatorId === 5));
    assert.deepEqual(await listCreatorContentHistoryByContentIdsMongo(5, [], env), []);
  });

  it('validates and persists contact_messages with status=new', async () => {
    const env = createMockAdminEnv();

    await assert.rejects(
      () => createContactMessageMongo({ name: 'A', email: 'a@b.com', subject: 'Hello', message: 'Long enough message' }, env),
      (err: unknown) => err instanceof AdminValidationError && err.httpStatus === 400
    );
    await assert.rejects(
      () => createContactMessageMongo({ name: 'Alice', email: 'not-an-email', subject: 'Hello', message: 'Long enough message' }, env),
      (err: unknown) => err instanceof AdminValidationError
    );
    await assert.rejects(
      () => createContactMessageMongo({ name: 'Alice', email: 'alice@example.com', subject: 'Hi', message: 'Long enough message' }, env),
      (err: unknown) => err instanceof AdminValidationError
    );
    await assert.rejects(
      () => createContactMessageMongo({ name: 'Alice', email: 'alice@example.com', subject: 'Help', message: 'Short' }, env),
      (err: unknown) => err instanceof AdminValidationError
    );

    const saved = await createContactMessageMongo(
      {
        name: '  Alice Verma  ',
        email: '  alice@example.com  ',
        subject: '  Order Inquiry  ',
        message: '  I have a question regarding my study material order.  ',
      },
      env
    );
    assert.equal(saved.status, 'new');
    assert.equal(saved.name, 'Alice Verma');
    assert.equal(saved.email, 'alice@example.com');
  });

  it('returns cross-module user and content snapshots accurately', async () => {
    const env = createMockAdminEnv();
    env.seed(MONGO_COLLECTIONS.users, [
      {
        id: 21,
        name: 'Student Sam',
        email: 'sam@example.com',
        publicUid: '1234567890',
        username: 'sam',
        role: 'user',
        status: 'active',
      },
    ]);
    env.seed(MONGO_COLLECTIONS.contents, [
      {
        id: 301,
        title: 'Organic Chemistry',
        slug: 'organic-chemistry',
        status: 'published',
        pricePaise: 19950,
      },
    ]);

    const userSnap = await getAdminHistoryUserSnapshotMongo(21, env);
    assert.equal(userSnap?.publicUid, '1234567890');
    assert.equal(userSnap?.blockedReason, null);
    assert.equal(await getAdminHistoryUserSnapshotMongo(999, env), null);

    const contentSnap = await getAdminHistoryContentSnapshotMongo(301, env);
    assert.equal(contentSnap?.priceInr, '199.50');
    assert.equal(contentSnap?.authorName, null);
    assert.equal(await getAdminHistoryContentSnapshotMongo(999, env), null);
  });
});

describe('Sub-Phase 4A: Strict $jsonSchema Validators & Indexes', () => {
  const getValidator = (collection: string) => {
    const found = MONGO_VALIDATORS.find((v) => v.collection === collection);
    assert.ok(found, `Missing validator for ${collection}`);
    assert.equal(found.validationLevel, 'strict');
    assert.equal(found.validationAction, 'error');
    return found.validator.$jsonSchema;
  };

  it('registers all 30 validators and 4 new Sub-Phase 4A indexes', () => {
    assert.ok(MONGO_VALIDATORS.length >= 30);
    const indexNames = new Set(MONGO_INDEX_DEFINITIONS.map((i) => i.name));
    assert.ok(indexNames.has('idx_audit_logs_entity_created'));
    assert.ok(indexNames.has('idx_contact_messages_status_created'));
    assert.ok(indexNames.has('idx_deleted_accounts_date'));
    assert.ok(indexNames.has('idx_creator_history_content_created'));
  });

  it('validates real docs produced by auth token and admin repositories against all 7 new strict validators', async () => {
    const env = createMockAdminEnv();

    // 1. auth_tokens
    await createEmailVerificationTokenMongo(
      { userId: 1, token: 'tok-abc', expiresAt: new Date(Date.now() + 3600_000) },
      env
    );
    const authTokenDoc = env.getStore(MONGO_COLLECTIONS.authTokens)[0];
    const authTokenSchema = getValidator(MONGO_COLLECTIONS.authTokens);
    assert.deepEqual(validateAgainstJsonSchema(authTokenDoc, authTokenSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...authTokenDoc, type: 'invalid_type' }, authTokenSchema).length > 0);
    assert.ok(validateAgainstJsonSchema({ ...authTokenDoc, token: undefined }, authTokenSchema).length > 0);

    // 2. password_reset_tokens
    await createPasswordResetTokenMongo(
      { userId: 1, tokenHash: 'hash-123', expiresAt: new Date(Date.now() + 3600_000), ipAddress: '127.0.0.1' },
      env
    );
    const prtDoc = env.getStore(MONGO_COLLECTIONS.passwordResetTokens)[0];
    const prtSchema = getValidator(MONGO_COLLECTIONS.passwordResetTokens);
    assert.deepEqual(validateAgainstJsonSchema(prtDoc, prtSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...prtDoc, userId: 'not-int' }, prtSchema).length > 0);

    // 3. admin_settings
    const settingDoc = await upsertAdminSettingMongo({ key: 'site_name', value: 'ScholarPress' }, env);
    const settingSchema = getValidator(MONGO_COLLECTIONS.adminSettings);
    assert.deepEqual(validateAgainstJsonSchema(settingDoc, settingSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...settingDoc, key: '' }, settingSchema).length > 0);

    // 4. audit_logs
    const auditDoc = await recordAuditLogMongo(
      { actorId: 1, action: 'test', entityType: 'system', entityId: 1, details: { ok: true } },
      env
    );
    const auditSchema = getValidator(MONGO_COLLECTIONS.auditLogs);
    assert.deepEqual(validateAgainstJsonSchema(auditDoc, auditSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...auditDoc, entityType: 123 }, auditSchema).length > 0);

    // 5. contact_messages
    const contactDoc = await createContactMessageMongo(
      { name: 'Alice', email: 'alice@example.com', subject: 'Hello', message: 'Detailed contact message here.' },
      env
    );
    const contactSchema = getValidator(MONGO_COLLECTIONS.contactMessages);
    assert.deepEqual(validateAgainstJsonSchema(contactDoc, contactSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...contactDoc, message: 'short' }, contactSchema).length > 0);

    // 6. deleted_account_logs
    const deletedDoc = await recordDeletedAccountLogMongo(
      { deletedUserEmail: 'bye@example.com', deletedUserName: 'Bye User', reason: 'Requested' },
      env
    );
    const deletedSchema = getValidator(MONGO_COLLECTIONS.deletedAccountLogs);
    assert.deepEqual(validateAgainstJsonSchema(deletedDoc, deletedSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...deletedDoc, emailSent: 'yes' }, deletedSchema).length > 0);

    // 7. creator_content_history
    const histDoc = await recordCreatorContentHistoryAdminMongo(
      { creatorId: 5, contentId: 101, action: 'created', contentTitle: 'Notes', contentType: 'pdf' },
      env
    );
    const histSchema = getValidator(MONGO_COLLECTIONS.creatorContentHistory);
    assert.deepEqual(validateAgainstJsonSchema(histDoc, histSchema), []);
    assert.ok(validateAgainstJsonSchema({ ...histDoc, creatorId: 0 }, histSchema).length > 0);
  });
});

describe('Sub-Phase 4A: Cascade Bug Fix & Regression Checks (MOCKED)', () => {
  it('fixes MONGO_CONTENT_FILE_DELETE_RULES to target content_downloads.fileId without touching content_view_sessions', async () => {
    assert.deepEqual(MONGO_CONTENT_FILE_DELETE_RULES, [
      {
        childCollection: MONGO_COLLECTIONS.contentDownloads,
        foreignField: 'fileId',
        parentCollection: MONGO_COLLECTIONS.contentFiles,
        onDelete: 'set_null',
      },
    ]);

    const env = createMockAdminEnv();
    env.seed(MONGO_COLLECTIONS.contentDownloads, [
      { id: 1, contentId: 10, fileId: 77, userId: 5 },
      { id: 2, contentId: 10, fileId: 88, userId: 5 },
    ]);
    env.seed(MONGO_COLLECTIONS.contentViewSessions, [
      { id: 1, contentId: 10, fileId: 77, userId: 5 },
    ]);

    await applyContentFileDeleteCascades(77, { db: env.db });

    const downloads = env.getStore(MONGO_COLLECTIONS.contentDownloads);
    assert.equal(downloads.find((d) => d.id === 1)?.fileId, null);
    assert.equal(downloads.find((d) => d.id === 2)?.fileId, 88);
    // Must NOT touch content_view_sessions
    assert.equal(env.getStore(MONGO_COLLECTIONS.contentViewSessions)[0].fileId, 77);
  });

  it('preserves content_view_sessions rules on content delete (cascade) and user delete (set_null)', async () => {
    assert.ok(
      MONGO_CONTENT_DELETE_RULES.some(
        (r) =>
          r.childCollection === MONGO_COLLECTIONS.contentViewSessions &&
          r.foreignField === 'contentId' &&
          r.onDelete === 'cascade'
      )
    );
    assert.ok(
      MONGO_USER_DELETE_RULES.some(
        (r) =>
          r.childCollection === MONGO_COLLECTIONS.contentViewSessions &&
          r.foreignField === 'userId' &&
          r.onDelete === 'set_null'
      )
    );

    const env = createMockAdminEnv();
    env.seed(MONGO_COLLECTIONS.contentViewSessions, [
      { id: 1, contentId: 10, userId: 5 },
      { id: 2, contentId: 20, userId: 5 },
    ]);
    env.seed(MONGO_COLLECTIONS.contentDownloads, [
      { id: 1, contentId: 10, userId: 5, fileId: 7 },
      { id: 2, contentId: 20, userId: 5, fileId: 8 },
    ]);

    await applyContentDeleteCascades(10, { db: env.db });
    assert.deepEqual(
      env.getStore(MONGO_COLLECTIONS.contentViewSessions).map((d) => d.id),
      [2]
    );
    assert.deepEqual(
      env.getStore(MONGO_COLLECTIONS.contentDownloads).map((d) => d.id),
      [2]
    );

    await applyUserDeleteCascades(5, { db: env.db });
    assert.equal(env.getStore(MONGO_COLLECTIONS.contentViewSessions)[0].userId, null);
    assert.equal(env.getStore(MONGO_COLLECTIONS.contentDownloads)[0].userId, null);
  });
});

describe('Sub-Phase 4A: Input Guards, Outage Classification & No Silent Fallback', () => {
  it('rejects NoSQL operator objects and invalid numeric IDs', async () => {
    const env = createMockAdminEnv();
    await assert.rejects(() => getAdminSettingMongo(({ $gt: '' } as unknown) as string, env));
    await assert.rejects(() => getAuditLogByIdRawMongo(0, env));
    await assert.rejects(() => listCreatorContentHistoryMongo(-3, 10, env));
    await assert.rejects(() =>
      createContactMessageMongo(
        { name: ({ $ne: '' } as unknown) as string, email: 'a@b.com', subject: 'Hi there', message: 'Long enough body' },
        env
      )
    );
  });

  it('classifies MongoDB outages for HTTP 503 responses and never silently falls back to PostgreSQL', async () => {
    assert.equal(isMongoAdminUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'Missing URI')), true);
    assert.equal(isMongoAdminUnavailableError(new MongoConfigError('NOT_CONNECTED', 'Offline')), true);
    assert.equal(isMongoAdminUnavailableError(new AdminValidationError('Bad input')), false);

    // Without a connected MongoDB client or injected deps.db, repo throws MongoConfigError
    await assert.rejects(
      () => listAdminSettingsMongo(),
      (err: unknown) => err instanceof MongoConfigError && isMongoAdminUnavailableError(err)
    );
  });
});
