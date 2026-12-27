import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { listAdminUsersDirectoryMongo, recordAuditLogMongo } from './admin.ts';
import { requestWithdrawalMongo, FinanceValidationError } from './finance.ts';
import { getCreatorProfileByUserIdMongo, updateCreatorPayoutDetailsMongo } from './users.ts';

function getPathValue(obj: Record<string, unknown>, keyPath: string): unknown {
  const parts = keyPath.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return undefined;
    }
  }
  return cur;
}

function matchesCond(doc: Record<string, unknown>, query: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(query)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesCond(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    const actual = getPathValue(doc, k);
    if (v instanceof RegExp) {
      if (typeof actual !== 'string' || !v.test(actual)) return false;
    } else if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
      const ops = v as Record<string, unknown>;
      if ('$in' in ops) {
        const arr = ops.$in as unknown[];
        if (!arr.includes(actual)) return false;
      }
      if ('$lte' in ops) {
        if (actual === null || actual === undefined) return false;
        const a = actual instanceof Date ? actual.getTime() : Number(actual);
        const b = ops.$lte instanceof Date ? ops.$lte.getTime() : Number(ops.$lte);
        if (!(a <= b)) return false;
      }
      if ('$gte' in ops) {
        if (actual === null || actual === undefined) return false;
        const a = actual instanceof Date ? actual.getTime() : Number(actual);
        const b = ops.$gte instanceof Date ? ops.$gte.getTime() : Number(ops.$gte);
        if (!(a >= b)) return false;
      }
    } else if (actual !== v) {
      return false;
    }
  }
  return true;
}

function cloneDoc<T>(doc: T): T {
  if (doc instanceof Date) return new Date(doc.getTime()) as T;
  if (Array.isArray(doc)) return doc.map(cloneDoc) as T;
  if (doc && typeof doc === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
      out[k] = cloneDoc(v);
    }
    return out as T;
  }
  return doc;
}

function createFakeMongoEnv(options?: { failInsertOn?: string }) {
  const store = new Map<string, Array<Record<string, unknown>>>();
  const snapshots: Array<Map<string, Array<Record<string, unknown>>>> = [];
  let seqMap = new Map<string, number>();

  const getRows = (name: string) => {
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
  };

  const makeCollection = (name: string) => ({
    findOne: async (filter: Record<string, unknown>) => {
      const found = getRows(name).find((d) => matchesCond(d, filter));
      return found ? cloneDoc(found) : null;
    },
    find: (filter: Record<string, unknown> = {}) => {
      let rows = getRows(name).filter((d) => matchesCond(d, filter)).map(cloneDoc);
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          rows = rows.sort((a, b) => {
            for (const [field, dir] of Object.entries(spec)) {
              const av = getPathValue(a, field);
              const bv = getPathValue(b, field);
              const an = av instanceof Date ? av.getTime() : av;
              const bn = bv instanceof Date ? bv.getTime() : bv;
              if (an === bn) continue;
              if (typeof an === 'string' && typeof bn === 'string') {
                return an.localeCompare(bn) * dir;
              }
              return ((Number(an) || 0) - (Number(bn) || 0)) * dir;
            }
            return 0;
          });
          return cursor;
        },
        toArray: async () => rows,
      };
      return cursor;
    },
    insertOne: async (doc: Record<string, unknown>) => {
      if (options?.failInsertOn === name) {
        throw new Error(`Simulated insert failure on ${name}`);
      }
      getRows(name).push(cloneDoc(doc));
      return { acknowledged: true, insertedId: doc.id };
    },
    insertMany: async (docs: Array<Record<string, unknown>>) => {
      if (options?.failInsertOn === name) {
        throw new Error(`Simulated insertMany failure on ${name}`);
      }
      for (const d of docs) getRows(name).push(cloneDoc(d));
      return { acknowledged: true, insertedCount: docs.length };
    },
    updateMany: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      let modified = 0;
      const setObj = (update.$set ?? {}) as Record<string, unknown>;
      for (const row of getRows(name)) {
        if (matchesCond(row, filter)) {
          Object.assign(row, cloneDoc(setObj));
          modified++;
        }
      }
      return { matchedCount: modified, modifiedCount: modified };
    },
    updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      const row = getRows(name).find((d) => matchesCond(d, filter));
      if (!row) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(row, cloneDoc(update.$set as Record<string, unknown>));
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc as Record<string, number>)) {
          row[k] = Number(row[k] ?? 0) + Number(delta);
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    findOneAndUpdate: async (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      opts?: { upsert?: boolean; returnDocument?: 'before' | 'after' }
    ) => {
      let row = getRows(name).find((d) => matchesCond(d, filter));
      if (!row && opts?.upsert) {
        row = { ...(update.$setOnInsert as Record<string, unknown> ?? {}) };
        getRows(name).push(row);
      }
      if (!row) return null;
      const before = cloneDoc(row);
      if (update.$set) Object.assign(row, cloneDoc(update.$set as Record<string, unknown>));
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc as Record<string, number>)) {
          row[k] = Number(row[k] ?? 0) + Number(delta);
        }
      }
      return opts?.returnDocument === 'before' ? before : cloneDoc(row);
    },
  });

  const db = {
    collection: (name: string) => {
      if (name === MONGO_COLLECTIONS.counters) {
        return {
          findOneAndUpdate: async (filter: { _id: string }, update: { $inc?: { seq?: number } }) => {
            const key = String(filter._id);
            const next = (seqMap.get(key) ?? 0) + Number(update.$inc?.seq ?? 1);
            seqMap.set(key, next);
            return { _id: key, seq: next };
          },
        };
      }
      return makeCollection(name);
    },
  } as unknown as Db;

  const client = {
    startSession: () => {
      const session = {
        inTransaction: () => false,
        withTransaction: async (fn: (s: ClientSession) => Promise<unknown>) => {
          const snap = new Map<string, Array<Record<string, unknown>>>();
          for (const [k, v] of store.entries()) snap.set(k, cloneDoc(v));
          const seqSnap = new Map(seqMap);
          snapshots.push(snap);
          try {
            return await fn(session as unknown as ClientSession);
          } catch (err) {
            store.clear();
            for (const [k, v] of snap.entries()) store.set(k, v);
            seqMap = seqSnap;
            throw err;
          }
        },
        endSession: async () => {},
      };
      return session as unknown as ClientSession;
    },
  } as unknown as MongoClient;

  return { db, client, getRows, seed: (col: string, docs: Array<Record<string, unknown>>) => store.set(col, cloneDoc(docs)) };
}

describe('Stage D Blocker Fixes (offline mocked MongoDB)', () => {
  it('listAdminUsersDirectoryMongo auto-unblocks expired users, joins profiles/creators, filters, sorts, and paginates', async () => {
    const env = createFakeMongoEnv();
    const now = new Date('2026-12-26T12:00:00Z');
    env.seed(MONGO_COLLECTIONS.users, [
      {
        id: 1,
        uid: 'u1',
        publicUid: '1000000001',
        username: 'alice',
        email: 'alice@example.invalid',
        name: 'Alice',
        role: 'user',
        status: 'blocked',
        blockedReason: 'Temp',
        blockedUntil: new Date('2026-12-25T00:00:00Z'), // expired -> auto-unblock
        blockedAt: new Date('2026-12-20T00:00:00Z'),
        emailVerified: true,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      {
        id: 2,
        uid: 'u2',
        publicUid: '1000000002',
        username: 'bob_creator',
        email: 'bob@example.invalid',
        name: 'Bob',
        role: 'creator',
        status: 'active',
        blockedReason: null,
        blockedUntil: null,
        blockedAt: null,
        emailVerified: true,
        createdAt: new Date('2026-12-10T00:00:00Z'),
      },
      {
        id: 3,
        uid: 'u3',
        publicUid: '1000000003',
        username: 'carol_admin',
        email: 'carol@example.invalid',
        name: 'Carol',
        role: 'admin',
        status: 'suspended',
        blockedReason: 'Active review',
        blockedUntil: new Date('2027-01-10T00:00:00Z'), // future -> stay suspended
        blockedAt: new Date('2026-12-24T00:00:00Z'),
        emailVerified: true,
        createdAt: new Date('2026-12-05T00:00:00Z'),
      },
    ]);
    env.seed(MONGO_COLLECTIONS.userProfiles, [
      { id: 1, userId: 2, state: 'Karnataka', country: 'India', occupationRole: 'Professor', profileCompleted: true, personalizationEnabled: true, updatedAt: now },
    ]);
    env.seed(MONGO_COLLECTIONS.creatorProfiles, [
      { id: 1, userId: 2, displayName: 'Prof Bob', verified: true, acceptedCreatorAgreement: true, customCommissionRateBps: 1250, totalSales: 7, followerCount: 42, createdAt: now, updatedAt: now },
    ]);

    const allRes = await listAdminUsersDirectoryMongo({ now }, { db: env.db });
    assert.equal(allRes.total, 3);
    assert.deepEqual(allRes.rows.map((r) => r.id), [2, 3, 1]); // newest first

    const alice = allRes.rows.find((r) => r.id === 1)!;
    assert.equal(alice.status, 'active');
    assert.equal(alice.blockedReason, null);
    assert.equal(alice.blockedUntil, null);

    const carol = allRes.rows.find((r) => r.id === 3)!;
    assert.equal(carol.status, 'suspended');

    const bob = allRes.rows.find((r) => r.id === 2)!;
    assert.equal(bob.state, 'Karnataka');
    assert.equal(bob.displayName, 'Prof Bob');
    assert.equal(bob.verified, true);
    assert.equal(bob.customCommissionRate, '12.50');
    assert.equal(bob.totalSales, 7);

    // Filtering + search + sorting + pagination
    const creatorsOnly = await listAdminUsersDirectoryMongo({ role: 'creator', now }, { db: env.db });
    assert.equal(creatorsOnly.total, 1);
    assert.equal(creatorsOnly.rows[0].username, 'bob_creator');

    const searched = await listAdminUsersDirectoryMongo({ q: '1000000003', now }, { db: env.db });
    assert.equal(searched.total, 1);
    assert.equal(searched.rows[0].name, 'Carol');

    const paged = await listAdminUsersDirectoryMongo({ sort: 'name_asc', page: 2, limit: 1, now }, { db: env.db });
    assert.equal(paged.total, 3);
    assert.equal(paged.rows.length, 1);
    assert.equal(paged.rows[0].name, 'Bob');
  });

  it('updateCreatorPayoutDetailsMongo enforces owner scope, validation, and missing profile check', async () => {
    const env = createFakeMongoEnv();
    const now = new Date();
    env.seed(MONGO_COLLECTIONS.creatorProfiles, [
      { id: 1, userId: 10, displayName: 'Creator 10', payoutMethod: 'upi', payoutDetails: { upiId: 'old10@upi' }, verified: false, acceptedCreatorAgreement: true, totalSales: 0, followerCount: 0, createdAt: now, updatedAt: now },
      { id: 2, userId: 20, displayName: 'Creator 20', payoutMethod: 'upi', payoutDetails: { upiId: 'keep20@upi' }, verified: false, acceptedCreatorAgreement: true, totalSales: 0, followerCount: 0, createdAt: now, updatedAt: now },
    ]);

    const upiRes = await updateCreatorPayoutDetailsMongo(
      { userId: 10, payoutMethod: 'upi', payoutDetails: { upiId: 'new10@okaxis' } },
      { db: env.db }
    );
    assert.ok(upiRes);
    assert.deepEqual(upiRes.payoutDetails, { upiId: 'new10@okaxis' });

    const bankRes = await updateCreatorPayoutDetailsMongo(
      {
        userId: 10,
        payoutMethod: 'bank_transfer',
        payoutDetails: {
          accountHolder: 'Creator Ten',
          accountNumber: '123456789012',
          ifscCode: 'hdfc0001234',
          bankName: 'HDFC',
        },
      },
      { db: env.db }
    );
    assert.ok(bankRes);
    assert.equal(bankRes.payoutMethod, 'bank_transfer');
    assert.equal(bankRes.payoutDetails.ifscCode, 'HDFC0001234');

    // Creator 20 remains completely untouched
    const creator20 = await getCreatorProfileByUserIdMongo(20, { db: env.db });
    assert.deepEqual(creator20?.payoutDetails, { upiId: 'keep20@upi' });

    // Invalid UPI & bank payloads reject with 400
    await assert.rejects(
      () => updateCreatorPayoutDetailsMongo({ userId: 10, payoutMethod: 'upi', payoutDetails: { upiId: 'invalid' } }, { db: env.db }),
      (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400
    );
    await assert.rejects(
      () => updateCreatorPayoutDetailsMongo({ userId: 10, payoutMethod: 'bank_transfer', payoutDetails: { accountHolder: 'A', accountNumber: '123', ifscCode: 'HDFC' } }, { db: env.db }),
      (err: unknown) => (err as { httpStatus?: number }).httpStatus === 400
    );

    // Missing creator profile returns null (route returns 404)
    const missing = await updateCreatorPayoutDetailsMongo(
      { userId: 999, payoutMethod: 'upi', payoutDetails: { upiId: 'x@upi' } },
      { db: env.db }
    );
    assert.equal(missing, null);
  });

  it('requestWithdrawalMongo rejects insufficient balance and rolls back wallet debit on transaction failure', async () => {
    const env = createFakeMongoEnv();
    env.seed(MONGO_COLLECTIONS.creatorWallets, [
      { id: 1, creatorId: 10, totalEarningsPaise: 50000, pendingEarningsPaise: 0, availableBalancePaise: 50000, withdrawnAmountPaise: 0, updatedAt: new Date() },
    ]);

    await assert.rejects(
      () =>
        requestWithdrawalMongo(
          {
            creatorId: 10,
            amountPaise: 60000,
            payoutMethod: 'upi',
            payoutDetails: { upiId: 'creator@upi' },
            creatorName: 'Creator 10',
            adminUserIds: [1],
            communityAligned: true,
          },
          { db: env.db, client: env.client }
        ),
      (err: unknown) => err instanceof FinanceValidationError
    );

    assert.equal(env.getRows(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 50000);
    assert.equal(env.getRows(MONGO_COLLECTIONS.withdrawals).length, 0);

    // Rollback check: simulate failure inserting into transactions after debiting wallet
    const rollbackEnv = createFakeMongoEnv({ failInsertOn: MONGO_COLLECTIONS.transactions });
    rollbackEnv.seed(MONGO_COLLECTIONS.creatorWallets, [
      { id: 1, creatorId: 10, totalEarningsPaise: 50000, pendingEarningsPaise: 0, availableBalancePaise: 50000, withdrawnAmountPaise: 0, updatedAt: new Date() },
    ]);

    await assert.rejects(() =>
      requestWithdrawalMongo(
        {
          creatorId: 10,
          amountPaise: 20000,
          payoutMethod: 'upi',
          payoutDetails: { upiId: 'creator@upi' },
          creatorName: 'Creator 10',
          adminUserIds: [1],
          communityAligned: true,
        },
        { db: rollbackEnv.db, client: rollbackEnv.client }
      )
    );
    assert.equal(rollbackEnv.getRows(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 50000);
    assert.equal(rollbackEnv.getRows(MONGO_COLLECTIONS.creatorWallets)[0].pendingEarningsPaise, 0);
    assert.equal(rollbackEnv.getRows(MONGO_COLLECTIONS.withdrawals).length, 0);
  });

  it('recordAuditLogMongo deduplicates repeated dedupKey while preserving existing audit fields', async () => {
    const env = createFakeMongoEnv();
    const first = await recordAuditLogMongo(
      {
        actorId: 99,
        action: 'refund_payment',
        entityType: 'payment',
        entityId: 42,
        details: { reason: 'Customer request' },
        ipAddress: '127.0.0.1',
        dedupKey: 'refund:42:admin_audit',
      },
      { db: env.db }
    );
    const second = await recordAuditLogMongo(
      {
        actorId: 99,
        action: 'refund_payment',
        entityType: 'payment',
        entityId: 42,
        details: { reason: 'Retry' },
        ipAddress: '127.0.0.1',
        dedupKey: 'refund:42:admin_audit',
      },
      { db: env.db }
    );
    const distinct = await recordAuditLogMongo(
      {
        actorId: 99,
        action: 'refund_payment',
        entityType: 'payment',
        entityId: 43,
        details: { reason: 'Another refund' },
        ipAddress: '127.0.0.1',
        dedupKey: 'refund:43:admin_audit',
      },
      { db: env.db }
    );

    assert.equal(first.id, second.id);
    assert.notEqual(first.id, distinct.id);
    assert.equal(env.getRows(MONGO_COLLECTIONS.auditLogs).length, 2);
    assert.equal(first.details?.reason, 'Customer request');
    assert.equal(first.details?.dedupKey, 'refund:42:admin_audit');
    assert.equal(first.ipAddress, '127.0.0.1');
  });

  it('route files use MongoDB-only helpers with zero PostgreSQL calls and forward dedupKey', () => {
    const adminRoute = fs.readFileSync(path.resolve('src/routes/admin.ts'), 'utf8');
    const creatorRoute = fs.readFileSync(path.resolve('src/routes/creator.ts'), 'utf8');

    // logAudit forwards dedupKey
    assert.match(adminRoute, /dedupKey:\s*options\?\.dedupKey\s*\?\?\s*null/);

    // GET /api/admin/users uses listAdminUsersDirectoryMongo with zero PG calls
    const usersRouteIdx = adminRoute.indexOf("router.get('/users'");
    const usersMongoIdx = adminRoute.indexOf('listAdminUsersDirectoryMongo', usersRouteIdx);
    assert.ok(usersRouteIdx >= 0 && usersMongoIdx > usersRouteIdx);
    assert.equal(adminRoute.includes('await db'), false);

    // PUT /api/creator/payout-details uses updateCreatorPayoutDetailsMongo with zero PG calls
    const payoutIdx = creatorRoute.indexOf("router.put('/payout-details'");
    const payoutMongoIdx = creatorRoute.indexOf('updateCreatorPayoutDetailsMongo', payoutIdx);
    assert.ok(payoutIdx >= 0 && payoutMongoIdx > payoutIdx);

    // POST /api/creator/withdrawals uses getCreatorProfileByUserIdMongo with zero PG calls
    const withdrawIdx = creatorRoute.indexOf("router.post('/withdrawals'");
    const withdrawMongoIdx = creatorRoute.indexOf('getCreatorProfileByUserIdMongo', withdrawIdx);
    assert.ok(withdrawIdx >= 0 && withdrawMongoIdx > withdrawIdx);
    assert.equal(creatorRoute.includes('await db'), false);
  });
});
