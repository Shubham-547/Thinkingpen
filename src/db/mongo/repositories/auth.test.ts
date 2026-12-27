import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  MONGO_COLLECTIONS,
  MongoConfigError,
  autoUnblockUserIfExpiredMongo,
  backfillMissingPublicUidsMongo,
  checkAndMarkSupersededMidFlightMongo,
  consumeEmailVerificationTokenMongo,
  consumePasswordResetTokenMongo,
  countRecentPasswordResetRequestsMongo,
  createEmailVerificationTokenMongo,
  createPasswordResetTokenMongo,
  ensureUserProfileExistsMongo,
  findLatestDeletedAccountLogByEmailMongo,
  findUserByEmailMongo,
  findUserByIdMongo,
  findUserByLoginIdentifierMongo,
  generateUnique10DigitUidMongo,
  getAuthDbBackend,
  getAuthEnvelopePartsMongo,
  getOrCreateFirebaseUserMongo,
  healAuthUserRecordMongo,
  initiateSignupOtpMongo,
  invalidatePendingSignupMongo,
  isMongoAuthUnavailableError,
  isPendingSignupSupersededMongo,
  isUsernameTakenMongo,
  mapUserDocToAuthUser,
  purgeExpiredPendingSignupsMongo,
  recordFailedOtpAttemptMongo,
  resendOtpUpdateMongo,
  rotateUserPasswordMongo,
  validatePasswordResetTokenMongo,
  verifyOtpAndCreateUserMongo,
  OTP_MAX_ATTEMPTS_LIMIT,
} from '../index.ts';
import { isAuthDbUnavailableError, resolveUserFromToken } from '../../../middleware/auth.ts';
import { createSessionToken } from '../../../lib/security.ts';

type Doc = Record<string, any>;

/**
 * Lightweight in-memory MongoDB mock harness for UNIT testing only.
 * Does NOT connect to MongoDB Atlas or emulate wired-tiger internals.
 */
function createMockMongoHarness(options?: {
  uniqueIndexes?: Record<string, string[]>;
}) {
  const store = new Map<string, Doc[]>();
  const uniqueIndexes = options?.uniqueIndexes ?? {
    [MONGO_COLLECTIONS.users]: ['emailLower', 'uid'],
    [MONGO_COLLECTIONS.userProfiles]: ['userId'],
  };
  let sessionStarts = 0;
  let sessionEnds = 0;
  let txCommits = 0;
  let txAborts = 0;

  function getRows(name: string): Doc[] {
    let rows = store.get(name);
    if (!rows) {
      rows = [];
      store.set(name, rows);
    }
    return rows;
  }

  function clone<T>(val: T): T {
    if (val instanceof Date) return new Date(val.getTime()) as T;
    if (Array.isArray(val)) return val.map(clone) as T;
    if (val && typeof val === 'object') {
      const out: Doc = {};
      for (const [k, v] of Object.entries(val as Doc)) {
        out[k] = clone(v);
      }
      return out as T;
    }
    return val;
  }

  function matches(doc: Doc, filter: Doc = {}): boolean {
    for (const [key, cond] of Object.entries(filter)) {
      if (key === '$or') {
        if (!(cond as Doc[]).some((sub) => matches(doc, sub))) return false;
        continue;
      }
      if (key === '$and') {
        if (!(cond as Doc[]).every((sub) => matches(doc, sub))) return false;
        continue;
      }
      const val = doc[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, opVal] of Object.entries(cond as Doc)) {
          if (op === '$ne' && val === opVal) return false;
          if (op === '$gt' && !(val != null && new Date(val as any).getTime() > new Date(opVal as any).getTime())) return false;
          if (op === '$lt' && !(val != null && new Date(val as any).getTime() < new Date(opVal as any).getTime())) return false;
          if (op === '$in' && !(opVal as any[]).includes(val)) return false;
          if (op === '$exists' && Boolean(key in doc) !== Boolean(opVal)) return false;
          if (op === '$regex') {
            const flags = String((cond as Doc).$options || '');
            const re = new RegExp(String(opVal), flags);
            if (!re.test(String(val ?? ''))) return false;
          }
          if (op === '$options') {
            // handled with $regex
          }
        }
      } else if (cond === null) {
        if (val !== null && val !== undefined) return false;
      } else if (val !== cond) {
        return false;
      }
    }
    return true;
  }

  function sortRows(rows: Doc[], sort?: Doc): Doc[] {
    if (!sort) return rows;
    const entries = Object.entries(sort);
    return [...rows].sort((a, b) => {
      for (const [field, dir] of entries) {
        const av = a[field] instanceof Date ? a[field].getTime() : a[field];
        const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
        if (av === bv) continue;
        return av < bv ? -Number(dir) : Number(dir);
      }
      return 0;
    });
  }

  function projectDoc(doc: Doc, projection?: Doc): Doc {
    if (!projection) return clone(doc);
    const out: Doc = {};
    for (const [k, v] of Object.entries(projection)) {
      if (v) out[k] = clone(doc[k]);
    }
    return out;
  }

  function applyUpdate(doc: Doc, update: Doc | Doc[]): void {
    if (Array.isArray(update)) {
      // Minimal aggregation pipeline support for atomic OTP failure increment/lock
      for (const stage of update) {
        if (stage.$set) {
          for (const [k, expr] of Object.entries(stage.$set as Doc)) {
            if (k === 'attemptsCount' && expr && typeof expr === 'object' && '$add' in expr) {
              doc.attemptsCount = Number(doc.attemptsCount ?? 0) + Number((expr as Doc).$add[1]);
            } else if (k === 'status' && expr && typeof expr === 'object' && '$cond' in expr) {
              const condArr = (expr as Doc).$cond;
              const threshold = Number(condArr[0].$gte[1]);
              doc.status = Number(doc.attemptsCount ?? 0) >= threshold ? condArr[1] : condArr[2];
            } else {
              doc[k] = clone(expr);
            }
          }
        }
      }
      return;
    }

    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set as Doc)) {
        doc[k] = clone(v);
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc as Doc)) {
        doc[k] = Number(doc[k] ?? 0) + Number(v);
      }
    }
    if (update.$setOnInsert && doc.__isNew) {
      for (const [k, v] of Object.entries(update.$setOnInsert as Doc)) {
        if (!(k in doc)) doc[k] = clone(v);
      }
    }
    delete doc.__isNew;
  }

  function assertUnique(name: string, doc: Doc, excludeDoc?: Doc) {
    const fields = uniqueIndexes[name] || [];
    const rows = getRows(name);
    for (const f of fields) {
      if (doc[f] === null || doc[f] === undefined) continue;
      if (rows.some((r) => r !== excludeDoc && r[f] === doc[f])) {
        throw Object.assign(new Error(`E11000 duplicate key error on ${name}.${f}`), { code: 11000 });
      }
    }
  }

  function makeCollection(name: string) {
    return {
      async findOne(filter: Doc = {}, opts?: { sort?: Doc; projection?: Doc }) {
        const matched = sortRows(
          getRows(name).filter((r) => matches(r, filter)),
          opts?.sort
        );
        return matched[0] ? projectDoc(matched[0], opts?.projection) : null;
      },
      find(filter: Doc = {}, opts?: { projection?: Doc; sort?: Doc }) {
        const matched = sortRows(
          getRows(name).filter((r) => matches(r, filter)),
          opts?.sort
        ).map((r) => projectDoc(r, opts?.projection));
        return {
          async toArray() {
            return matched;
          },
        };
      },
      async countDocuments(filter: Doc = {}) {
        return getRows(name).filter((r) => matches(r, filter)).length;
      },
      async insertOne(doc: Doc) {
        assertUnique(name, doc);
        const stored = clone(doc);
        getRows(name).push(stored);
        return { acknowledged: true, insertedId: stored._id ?? stored.id };
      },
      async updateOne(filter: Doc, update: Doc | Doc[]) {
        const row = getRows(name).find((r) => matches(r, filter));
        if (!row) return { matchedCount: 0, modifiedCount: 0 };
        applyUpdate(row, update);
        return { matchedCount: 1, modifiedCount: 1 };
      },
      async updateMany(filter: Doc, update: Doc | Doc[]) {
        let count = 0;
        for (const row of getRows(name)) {
          if (matches(row, filter)) {
            applyUpdate(row, update);
            count += 1;
          }
        }
        return { matchedCount: count, modifiedCount: count };
      },
      async deleteOne(filter: Doc) {
        const rows = getRows(name);
        const idx = rows.findIndex((r) => matches(r, filter));
        if (idx === -1) return { deletedCount: 0 };
        rows.splice(idx, 1);
        return { deletedCount: 1 };
      },
      async deleteMany(filter: Doc) {
        const rows = getRows(name);
        const kept = rows.filter((r) => !matches(r, filter));
        const deletedCount = rows.length - kept.length;
        store.set(name, kept);
        return { deletedCount };
      },
      async findOneAndUpdate(
        filter: Doc,
        update: Doc | Doc[],
        opts?: { upsert?: boolean; returnDocument?: 'before' | 'after'; projection?: Doc }
      ) {
        const rows = getRows(name);
        let row = rows.find((r) => matches(r, filter));
        if (!row) {
          if (!opts?.upsert) return null;
          row = { __isNew: true };
          for (const [k, v] of Object.entries(filter)) {
            if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof Date || v === null)) {
              row[k] = clone(v);
            }
          }
          rows.push(row);
        }
        const before = clone(row);
        applyUpdate(row, update);
        const result = opts?.returnDocument === 'before' ? before : row;
        return projectDoc(result, opts?.projection);
      },
    };
  }

  let snapshot: Map<string, Doc[]> | null = null;
  let inTx = false;

  const db = {
    databaseName: 'scholarpress_test',
    collection: (name: string) => makeCollection(name),
  } as unknown as Db;

  const client = {
    startSession: () => {
      sessionStarts += 1;
      const session = {
        inTransaction: () => inTx,
        withTransaction: async (fn: () => Promise<void>) => {
          snapshot = clone(store) as Map<string, Doc[]>;
          // Node structured clone safe map snapshot
          snapshot = new Map();
          for (const [k, v] of store.entries()) snapshot.set(k, clone(v));
          inTx = true;
          try {
            await fn();
            txCommits += 1;
          } catch (err) {
            txAborts += 1;
            store.clear();
            for (const [k, v] of snapshot.entries()) store.set(k, clone(v));
            throw err;
          } finally {
            inTx = false;
            snapshot = null;
          }
        },
        endSession: async () => {
          sessionEnds += 1;
        },
      };
      return session as unknown as ClientSession;
    },
  } as unknown as MongoClient;

  return {
    db,
    client,
    store,
    getRows,
    stats: () => ({ sessionStarts, sessionEnds, txCommits, txAborts }),
  };
}

describe('STEP 3 Sub-Phase A — MongoDB-Only Backend Mode', () => {
  it('requires DB_BACKEND=mongodb and accepts explicit mongodb module override', () => {
    assert.throws(() => getAuthDbBackend({}));
    assert.equal(getAuthDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getAuthDbBackend({ DB_BACKEND: 'mongodb', DB_AUTH_BACKEND: 'mongodb' }), 'mongodb');
  });

  it('rejects postgres overrides on DB_BACKEND or DB_AUTH_BACKEND', () => {
    assert.throws(() => getAuthDbBackend({ DB_BACKEND: 'postgres' }));
    assert.throws(() => getAuthDbBackend({ DB_BACKEND: 'mongodb', DB_AUTH_BACKEND: 'postgres' }));
  });
});

describe('STEP 3 Sub-Phase A — MongoDB Auth Repository (Mocked Unit Tests)', () => {
  it('maps UserDoc cleanly without leaking _id, emailLower, or usernameLower', () => {
    const now = new Date();
    const mapped = mapUserDocToAuthUser({
      _id: { toString: () => 'objid' } as any,
      id: 7,
      uid: 'local-abc',
      publicUid: '1234567890',
      username: 'alice',
      usernameLower: 'alice',
      email: 'alice@example.com',
      emailLower: 'alice@example.com',
      passwordHash: 'hash1',
      name: 'Alice',
      role: 'user',
      status: 'active',
      blockedReason: null,
      blockedUntil: null,
      blockedAt: null,
      blockedBy: null,
      emailVerified: true,
      avatarUrl: null,
      bio: null,
      sessionVersion: 2,
      createdAt: now,
      updatedAt: now,
    });

    assert.equal(mapped.id, 7);
    assert.equal(mapped.sessionVersion, 2);
    assert.equal('_id' in mapped, false);
    assert.equal('emailLower' in mapped, false);
    assert.equal('usernameLower' in mapped, false);
  });

  it('runs full OTP initiate -> atomic fail lock -> supersede -> resend -> verify -> creator hook boundary', async () => {
    const h = createMockMongoHarness();
    const deps = { db: h.db, client: h.client };

    // 1. Initiate first signup attempt
    const init1 = await initiateSignupOtpMongo(
      {
        pendingToken: 'tok-1',
        clientAttemptId: 'att-1',
        email: 'Creator@Example.com',
        username: 'creator_one',
        name: 'Creator One',
        passwordHash: 'scrypt:fake1',
        role: 'creator',
        profilePayload: { state: 'MH', country: 'India', occupationRole: 'Teacher / Educator' },
        otpHash: 'otp-hash-1',
        otpExpiresAt: new Date(Date.now() + 120_000),
        ipAddress: '127.0.0.1',
      },
      deps
    );
    assert.equal(init1.status, 201);
    assert.equal(init1.createdPending.attemptVersion, 1);
    assert.equal(h.getRows(MONGO_COLLECTIONS.signupLocks).length, 1);

    // 2. Cooldown blocks immediate identical retry
    const cooldown = await initiateSignupOtpMongo(
      {
        pendingToken: 'tok-dup',
        clientAttemptId: 'att-1',
        email: 'creator@example.com',
        username: 'creator_one',
        name: 'Creator One',
        passwordHash: 'scrypt:fake1',
        role: 'creator',
        profilePayload: {},
        otpHash: 'otp-hash-dup',
        otpExpiresAt: new Date(Date.now() + 120_000),
        ipAddress: '127.0.0.1',
      },
      deps
    );
    assert.equal(cooldown.status, 429);

    // 3. New details supersede attempt 1 and bump attemptVersion to 2
    const init2 = await initiateSignupOtpMongo(
      {
        pendingToken: 'tok-2',
        clientAttemptId: 'att-2',
        previousPendingToken: 'tok-1',
        email: 'creator@example.com',
        username: 'creator_one',
        name: 'Creator One Updated',
        passwordHash: 'scrypt:fake2',
        role: 'creator',
        profilePayload: { state: 'MH', country: 'India', occupationRole: 'Teacher / Educator' },
        otpHash: 'otp-hash-2',
        otpExpiresAt: new Date(Date.now() + 120_000),
        ipAddress: '127.0.0.1',
      },
      deps
    );
    assert.equal(init2.status, 201);
    assert.equal(init2.createdPending.attemptVersion, 2);
    assert.equal(await isPendingSignupSupersededMongo(init1.createdPending, deps), true);
    assert.equal(
      await checkAndMarkSupersededMidFlightMongo(init1.createdPending.id, 'creator@example.com', 1, deps),
      true
    );

    // 4. Attempting to verify superseded attempt throws 409 superseded & preserves error through tx
    await assert.rejects(
      () => verifyOtpAndCreateUserMongo(init1.createdPending, deps),
      (err: any) => err.httpStatus === 409 && err.superseded === true
    );

    // 5. Atomic 5-attempt failure lock
    for (let i = 1; i <= OTP_MAX_ATTEMPTS_LIMIT; i += 1) {
      const res = await recordFailedOtpAttemptMongo(init2.createdPending.id, i - 1, deps);
      assert.equal(res.attemptsCount, i);
      assert.equal(res.status, i >= OTP_MAX_ATTEMPTS_LIMIT ? 'locked' : 'pending');
    }

    // 6. Resend unlocks attempt and resets counter
    const resent = await resendOtpUpdateMongo(
      {
        id: init2.createdPending.id,
        otpHash: 'otp-hash-2b',
        otpExpiresAt: new Date(Date.now() + 120_000),
      },
      deps
    );
    assert.equal(resent, true);

    // 7. Successful OTP verify creates user, user_profile, creator_profile, notification & invokes hook
    let hookCreatorId: number | null = null;
    const createdUser = await verifyOtpAndCreateUserMongo(init2.createdPending, deps, {
      onCreatorCreated: async (uid) => {
        hookCreatorId = uid;
      },
    });
    assert.equal(createdUser.email, 'creator@example.com');
    assert.equal(createdUser.role, 'creator');
    assert.equal(createdUser.publicUid?.length, 10);
    assert.equal(hookCreatorId, createdUser.id);
    assert.equal(h.getRows(MONGO_COLLECTIONS.users).length, 1);
    assert.equal(h.getRows(MONGO_COLLECTIONS.userProfiles).length, 1);
    assert.equal(h.getRows(MONGO_COLLECTIONS.creatorProfiles).length, 1);
    assert.equal(h.getRows(MONGO_COLLECTIONS.notifications).length, 1);
    // STEP 4 boundary: creator_wallets MUST NOT be written by Sub-Phase A repo
    assert.equal(h.getRows(MONGO_COLLECTIONS.creatorWallets).length, 0);

    // 8. Envelope parts load cleanly from MongoDB
    const envParts = await getAuthEnvelopePartsMongo(createdUser.id, deps);
    assert.equal(envParts.user?.id, createdUser.id);
    assert.equal(envParts.profile?.userId, createdUser.id);
    assert.equal(envParts.creatorProfile?.userId, createdUser.id);
    assert.equal(envParts.unreadNotifications, 1);

    // Every started transaction session was ended cleanly
    assert.equal(h.stats().sessionStarts, h.stats().sessionEnds);
    assert.equal(h.stats().txAborts, 1);
  });

  it('enforces 5/15m OTP initiation rate limit and invalidatePendingSignupMongo', async () => {
    const h = createMockMongoHarness();
    const deps = { db: h.db, client: h.client };

    for (let i = 1; i <= 5; i += 1) {
      const r = await initiateSignupOtpMongo(
        {
          pendingToken: `pt-${i}`,
          clientAttemptId: `ca-${i}`,
          email: 'burst@example.com',
          username: null,
          name: `Burst User ${i}`,
          passwordHash: 'hash',
          role: 'user',
          profilePayload: {},
          otpHash: 'otp',
          otpExpiresAt: new Date(Date.now() + 60_000),
          ipAddress: null,
        },
        deps
      );
      assert.equal(r.status, 201);
    }

    const sixth = await initiateSignupOtpMongo(
      {
        pendingToken: 'pt-6',
        clientAttemptId: 'ca-6',
        email: 'burst@example.com',
        username: null,
        name: 'Burst User 6',
        passwordHash: 'hash',
        role: 'user',
        profilePayload: {},
        otpHash: 'otp',
        otpExpiresAt: new Date(Date.now() + 60_000),
        ipAddress: null,
      },
      deps
    );
    assert.equal(sixth.status, 429);

    const invalidated = await invalidatePendingSignupMongo({ pendingToken: 'pt-5' }, deps);
    assert.equal(invalidated, true);

    await purgeExpiredPendingSignupsMongo(deps);
  });

  it('supports login by email, @username, 10-digit publicUid, deleted log regex safety, and auto-unblock', async () => {
    const h = createMockMongoHarness();
    const deps = { db: h.db, client: h.client };
    const now = new Date();
    h.getRows(MONGO_COLLECTIONS.users).push({
      id: 1,
      uid: 'local-1',
      publicUid: '9876543210',
      username: 'ScholarOne',
      usernameLower: 'scholarone',
      email: 'scholar@example.com',
      emailLower: 'scholar@example.com',
      passwordHash: 'pw1',
      name: 'Scholar One',
      role: 'user',
      status: 'blocked',
      blockedReason: 'Temp',
      blockedUntil: new Date(Date.now() - 10_000),
      blockedAt: new Date(Date.now() - 60_000),
      blockedBy: 99,
      emailVerified: true,
      avatarUrl: null,
      bio: null,
      sessionVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
    h.getRows(MONGO_COLLECTIONS.deletedAccountLogs).push({
      id: 1,
      deletedUserEmail: 'gone+user.test@example.com',
      reason: 'Policy test',
      deletedAt: now,
    });

    assert.equal((await findUserByLoginIdentifierMongo('Scholar@Example.com', deps))?.id, 1);
    assert.equal((await findUserByLoginIdentifierMongo('@scholarone', deps))?.id, 1);
    assert.equal((await findUserByLoginIdentifierMongo('9876543210', deps))?.id, 1);
    assert.equal((await findUserByEmailMongo('scholar@example.com', deps))?.id, 1);
    assert.equal((await findUserByIdMongo(1, deps))?.id, 1);

    const unblocked = await autoUnblockUserIfExpiredMongo((await findUserByIdMongo(1, deps))!, deps);
    assert.equal(unblocked.status, 'active');
    assert.equal(unblocked.blockedUntil, null);

    const del = await findLatestDeletedAccountLogByEmailMongo('GONE+user.test@example.com', deps);
    assert.equal(del?.reason, 'Policy test');
    const miss = await findLatestDeletedAccountLogByEmailMongo('goneXuserXtest@example.com', deps);
    assert.equal(miss, null);
  });

  it('handles password reset single-use claim, sessionVersion bump, legacy auth_tokens invalidation, and errors', async () => {
    const h = createMockMongoHarness();
    const deps = { db: h.db, client: h.client };
    const now = new Date();
    h.getRows(MONGO_COLLECTIONS.users).push({
      id: 10,
      uid: 'local-10',
      publicUid: '1122334455',
      username: 'resetme',
      usernameLower: 'resetme',
      email: 'reset@example.com',
      emailLower: 'reset@example.com',
      passwordHash: 'old',
      name: 'Reset User',
      role: 'user',
      status: 'active',
      blockedReason: null,
      blockedUntil: null,
      blockedAt: null,
      blockedBy: null,
      emailVerified: false,
      avatarUrl: null,
      bio: null,
      sessionVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
    h.getRows(MONGO_COLLECTIONS.authTokens).push({
      id: 1,
      userId: 10,
      token: 'legacy-reset',
      type: 'password_reset',
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      createdAt: now,
    });

    const tok1 = await createPasswordResetTokenMongo(
      { userId: 10, tokenHash: 'h1', expiresAt: new Date(Date.now() + 60_000), ipAddress: null },
      deps
    );
    const tok2 = await createPasswordResetTokenMongo(
      { userId: 10, tokenHash: 'h2', expiresAt: new Date(Date.now() + 60_000), ipAddress: null },
      deps
    );
    assert.ok(tok1.id < tok2.id);
    assert.equal(await countRecentPasswordResetRequestsMongo(10, new Date(Date.now() - 60_000), deps), 2);
    assert.notEqual((await validatePasswordResetTokenMongo('h1', deps))?.usedAt, null);
    assert.equal((await validatePasswordResetTokenMongo('h2', deps))?.usedAt, null);

    // Used token returns httpStatus 400 reason='used'
    await assert.rejects(
      () => consumePasswordResetTokenMongo('h1', 'new-hash', deps),
      (err: any) => err.httpStatus === 400 && err.reason === 'used'
    );

    const res = await consumePasswordResetTokenMongo('h2', 'new-hash', deps);
    assert.equal(res.id, 10);

    const updated = await findUserByIdMongo(10, deps);
    assert.equal(updated?.passwordHash, 'new-hash');
    assert.equal(updated?.sessionVersion, 2);
    assert.equal(updated?.emailVerified, true);
    assert.notEqual(h.getRows(MONGO_COLLECTIONS.authTokens)[0].usedAt, null);
    assert.equal(h.getRows(MONGO_COLLECTIONS.notifications)[0].type, 'security');

    // Replay blocked
    await assert.rejects(
      () => consumePasswordResetTokenMongo('h2', 'newer-hash', deps),
      (err: any) => err.httpStatus === 400 && err.reason === 'used'
    );

    await rotateUserPasswordMongo(10, 'rotated-hash', deps);
    assert.equal((await findUserByIdMongo(10, deps))?.passwordHash, 'rotated-hash');

    await createEmailVerificationTokenMongo(
      { userId: 10, token: 'ev-1', expiresAt: new Date(Date.now() + 60_000) },
      deps
    );
    const ev = await consumeEmailVerificationTokenMongo('ev-1', deps);
    assert.deepEqual(ev, { userId: 10 });
    assert.equal(await consumeEmailVerificationTokenMongo('ev-1', deps), null);
  });

  it('syncs Firebase users, heals Super Admin, handles identity helpers and profile ensure', async () => {
    const h = createMockMongoHarness();
    const deps = { db: h.db, client: h.client, superAdminEmail: 'owner@scholarpress.test' };

    const created = await getOrCreateFirebaseUserMongo(
      { uid: 'fb-1', email: 'OWNER@scholarpress.test', name: 'Owner' },
      deps
    );
    assert.equal(created.role, 'admin');
    assert.equal(created.publicUid?.length, 10);

    // Read-only fast path returns same record
    const again = await getOrCreateFirebaseUserMongo(
      { uid: 'fb-1', email: 'owner@scholarpress.test', name: 'Owner' },
      deps
    );
    assert.equal(again.id, created.id);

    // Heal missing publicUid & demoted super admin
    h.getRows(MONGO_COLLECTIONS.users)[0].publicUid = null;
    h.getRows(MONGO_COLLECTIONS.users)[0].role = 'user';
    const healed = await healAuthUserRecordMongo(
      (await findUserByIdMongo(created.id, deps))!,
      deps
    );
    assert.equal(healed.role, 'admin');
    assert.equal(healed.publicUid?.length, 10);

    const profile = await ensureUserProfileExistsMongo(created.id, deps);
    assert.equal(profile.userId, created.id);
    const profileAgain = await ensureUserProfileExistsMongo(created.id, deps);
    assert.equal(profileAgain.id, profile.id);

    // Backfill & username uniqueness
    h.getRows(MONGO_COLLECTIONS.users)[0].publicUid = null;
    h.getRows(MONGO_COLLECTIONS.users)[0].username = 'OwnerHandle';
    h.getRows(MONGO_COLLECTIONS.users)[0].usernameLower = 'ownerhandle';
    assert.equal(await backfillMissingPublicUidsMongo(deps), 1);
    assert.equal(await isUsernameTakenMongo('@ownerhandle', undefined, deps), true);
    assert.equal(await isUsernameTakenMongo('@ownerhandle', created.id, deps), false);
    const generated = await generateUnique10DigitUidMongo(deps);
    assert.match(generated, /^\d{10}$/);
  });

  it('distinguishes MongoDB/DB outage (503) from genuinely invalid session token (401)', async () => {
    assert.equal(isMongoAuthUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'missing')), true);
    assert.equal(isMongoAuthUnavailableError(new MongoConfigError('DUPLICATE_KEY', 'dup')), false);
    assert.equal(
      isAuthDbUnavailableError(new Error('wrapped', { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) })),
      true
    );
    assert.equal(isAuthDbUnavailableError(new Error('invalid token signature')), false);

    // Invalid sp1 token returns null (401)
    assert.equal(await resolveUserFromToken('sp1.invalid.signature'), null);

    // Valid sp1 token when DB_AUTH_BACKEND=mongodb and Mongo client is NOT connected MUST throw (503), NOT return null (401)
    const prevMode = process.env.DB_AUTH_BACKEND;
    process.env.DB_AUTH_BACKEND = 'mongodb';
    try {
      const validToken = createSessionToken({
        uid: 'local-9999',
        userId: 9999,
        email: 'outage@example.com',
        role: 'user',
        sv: 1,
      });
      await assert.rejects(
        () => resolveUserFromToken(validToken),
        (err: unknown) => isAuthDbUnavailableError(err)
      );
    } finally {
      if (prevMode === undefined) delete process.env.DB_AUTH_BACKEND;
      else process.env.DB_AUTH_BACKEND = prevMode;
    }
  });
});
