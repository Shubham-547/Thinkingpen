import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  MONGO_COLLECTIONS,
  MONGO_VALIDATORS,
  activateCreatorProfileMongo,
  ensureCreatorProfileMongo,
  getAuthDbBackend,
  getCreatorProfileByUserIdMongo,
  getUserAvatarMetaMongo,
  getUserProfileByUserIdMongo,
  getUserWithProfilesMongo,
  isAvatarObjectReferencedElsewhereMongo,
  updateCreatorProfileDetailsMongo,
  updateUserAndProfilesMongo,
  updateUserAvatarReferenceMongo,
  upsertUserProfileMongo,
} from '../index.ts';

type Doc = Record<string, any>;

/**
 * In-memory MongoDB mock harness for Sub-Phase B UNIT testing only.
 * Does NOT connect to MongoDB Atlas.
 */
function createMockUsersMongoHarness(options?: {
  simulateFirstInsertDuplicate?: Set<string>;
}) {
  const store = new Map<string, Doc[]>();
  const uniqueIndexes: Record<string, string[]> = {
    [MONGO_COLLECTIONS.users]: ['emailLower', 'uid', 'usernameLower'],
    [MONGO_COLLECTIONS.userProfiles]: ['userId'],
    [MONGO_COLLECTIONS.creatorProfiles]: ['userId'],
  };
  const dupOnce = options?.simulateFirstInsertDuplicate ?? new Set<string>();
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
      for (const [k, v] of Object.entries(val as Doc)) out[k] = clone(v);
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
      const val = doc[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Date) && !Array.isArray(cond)) {
        for (const [op, opVal] of Object.entries(cond as Doc)) {
          if (op === '$ne' && val === opVal) return false;
        }
      } else if (cond === null) {
        if (val !== null && val !== undefined) return false;
      } else if (val !== cond) {
        return false;
      }
    }
    return true;
  }

  function projectDoc(doc: Doc, projection?: Doc): Doc {
    if (!projection) return clone(doc);
    const out: Doc = {};
    for (const [k, v] of Object.entries(projection)) {
      if (v) out[k] = clone(doc[k]);
    }
    return out;
  }

  function applyUpdate(doc: Doc, update: Doc): void {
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
      async findOne(filter: Doc = {}, opts?: { projection?: Doc }) {
        const found = getRows(name).find((r) => matches(r, filter));
        return found ? projectDoc(found, opts?.projection) : null;
      },
      async countDocuments(filter: Doc = {}) {
        return getRows(name).filter((r) => matches(r, filter)).length;
      },
      async insertOne(doc: Doc) {
        if (dupOnce.has(name)) {
          dupOnce.delete(name);
          // Simulate a concurrent winner inserting before us
          getRows(name).push({ ...clone(doc), id: doc.id + 100 });
          throw Object.assign(new Error(`E11000 simulated race on ${name}`), { code: 11000 });
        }
        assertUnique(name, doc);
        const stored = { _id: `oid_${name}_${doc.id}`, ...clone(doc) };
        getRows(name).push(stored);
        return { acknowledged: true, insertedId: stored._id };
      },
      async findOneAndUpdate(
        filter: Doc,
        update: Doc,
        opts?: { upsert?: boolean; returnDocument?: 'before' | 'after'; projection?: Doc }
      ) {
        const rows = getRows(name);
        let row = rows.find((r) => matches(r, filter));
        if (!row) {
          if (!opts?.upsert) return null;
          row = { _id: `oid_${name}_upserted`, ...clone(filter) };
          rows.push(row);
        }
        const before = clone(row);
        const candidate = clone(row);
        applyUpdate(candidate, update);
        assertUnique(name, candidate, row);
        applyUpdate(row, update);
        return projectDoc(opts?.returnDocument === 'before' ? before : row, opts?.projection);
      },
    };
  }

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
          const snapshot = new Map<string, Doc[]>();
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
    getRows,
    stats: () => ({ sessionStarts, sessionEnds, txCommits, txAborts }),
  };
}

function seedUser(h: ReturnType<typeof createMockUsersMongoHarness>, overrides: Partial<Doc> = {}) {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const id = overrides.id ?? 1;
  const doc: Doc = {
    _id: `oid_users_${id}`,
    id,
    uid: `local-u${id}`,
    publicUid: String(1000000000 + Number(id)),
    username: `user_${id}`,
    usernameLower: `user_${id}`,
    email: `user_${id}@example.com`,
    emailLower: `user_${id}@example.com`,
    passwordHash: 'scrypt:abc',
    name: 'Alice Scholar',
    role: 'user',
    status: 'active',
    blockedReason: null,
    blockedUntil: null,
    blockedAt: null,
    blockedBy: null,
    emailVerified: true,
    avatarUrl: null,
    bio: null,
    sessionVersion: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
  h.getRows(MONGO_COLLECTIONS.users).push(doc);
  return doc;
}

describe('STEP 3 Sub-Phase B — Users, Profiles, Creator Profiles & Avatar Metadata', () => {
  it('enforces MongoDB-only auth backend mode', () => {
    assert.throws(() => getAuthDbBackend({}));
    assert.equal(getAuthDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getAuthDbBackend({ DB_BACKEND: 'mongodb', DB_AUTH_BACKEND: 'mongodb' }), 'mongodb');
    assert.throws(() => getAuthDbBackend({ DB_BACKEND: 'mongodb', DB_AUTH_BACKEND: 'postgres' }));
  });

  it('includes strict declarative $jsonSchema validators for user_profiles and creator_profiles', () => {
    const up = MONGO_VALIDATORS.find((v) => v.collection === MONGO_COLLECTIONS.userProfiles);
    const cp = MONGO_VALIDATORS.find((v) => v.collection === MONGO_COLLECTIONS.creatorProfiles);
    assert.ok(up);
    assert.ok(cp);
    assert.equal(up.validationLevel, 'strict');
    assert.equal(cp.validationLevel, 'strict');
  });

  it('retrieves and updates user profile atomically, preserves publicUid, enforces username uniqueness, and rolls back on conflict', async () => {
    const h = createMockUsersMongoHarness();
    const deps = { db: h.db, client: h.client };
    seedUser(h, { id: 1, uid: 'u1', email: 'alice@example.com', emailLower: 'alice@example.com', username: 'alice', usernameLower: 'alice', publicUid: '1000000001' });
    seedUser(h, { id: 2, uid: 'u2', email: 'bob@example.com', emailLower: 'bob@example.com', username: 'BobHandle', usernameLower: 'bobhandle', publicUid: '1000000002' });

    // Initial profile is null
    assert.equal(await getUserProfileByUserIdMongo(1, deps), null);

    // Update profile creates user_profiles & updates users
    const res1 = await updateUserAndProfilesMongo(
      {
        userId: 1,
        name: 'Alice Updated',
        bio: 'Mathematics educator',
        username: '@Alice_New',
        profile: {
          headline: 'Educator',
          institution: 'IIT',
          state: 'Delhi',
          country: 'India',
          location: 'Delhi, India',
          occupationRole: 'Teacher / Educator',
          languagePreference: 'English',
          websiteUrl: 'https://example.org',
          personalizationEnabled: false,
        },
        // Regular user passing creatorProfile must NOT create a creator profile
        creatorProfile: { displayName: 'Should Be Ignored', tagline: 'x', expertise: 'y' },
      },
      deps
    );
    assert.equal(res1.user.name, 'Alice Updated');
    assert.equal(res1.user.username, 'alice_new');
    assert.equal(res1.user.publicUid, '1000000001');
    assert.equal('_id' in res1.profile, false);
    assert.equal(res1.profile.profileCompleted, true);
    assert.equal(res1.profile.personalizationEnabled, false);
    assert.equal(res1.creatorProfile, null);
    assert.equal(h.getRows(MONGO_COLLECTIONS.creatorProfiles).length, 0);

    // Keeping own username (different case) succeeds
    const resSelf = await updateUserAndProfilesMongo(
      {
        userId: 1,
        name: 'Alice Again',
        bio: 'Bio 2',
        username: 'ALICE_NEW',
        profile: { headline: 'Lead Educator' },
      },
      deps
    );
    assert.equal(resSelf.user.username, 'alice_new');

    // Taking Bob's username case-insensitively MUST throw 409 AND roll back name/bio change
    await assert.rejects(
      () =>
        updateUserAndProfilesMongo(
          {
            userId: 1,
            name: 'Should Rollback',
            bio: 'Should Rollback',
            username: '@bobhandle',
            profile: { headline: 'Should Rollback' },
          },
          deps
        ),
      (err: any) => err.httpStatus === 409
    );

    const afterRollback = await getUserWithProfilesMongo(1, deps);
    assert.equal(afterRollback.user?.name, 'Alice Again');
    assert.equal(afterRollback.user?.publicUid, '1000000001');
    assert.equal(afterRollback.profile?.headline, 'Lead Educator');
    assert.equal(h.stats().txAborts, 1);
    assert.equal(h.stats().sessionStarts, h.stats().sessionEnds);
  });

  it('activates creator profile without touching creator_wallets, prevents duplicates, preserves admin role, and supports creator updates', async () => {
    const h = createMockUsersMongoHarness();
    const deps = { db: h.db, client: h.client };
    seedUser(h, { id: 10, uid: 'u10', role: 'user', email: 'c@example.com', emailLower: 'c@example.com' });
    seedUser(h, { id: 11, uid: 'u11', role: 'admin', email: 'a@example.com', emailLower: 'a@example.com' });

    // Agreement required
    await assert.rejects(
      () =>
        activateCreatorProfileMongo(
          {
            userId: 10,
            displayName: 'Creator Ten',
            tagline: 'Tag',
            expertise: 'Physics',
            payoutMethod: 'upi',
            payoutDetails: { upiId: 'creator@upi' },
            acceptedAgreement: false,
          },
          deps
        ),
      (err: any) => err.httpStatus === 400
    );

    let hookUserId: number | null = null;
    const act1 = await activateCreatorProfileMongo(
      {
        userId: 10,
        displayName: 'Creator Ten',
        tagline: 'Physics notes',
        expertise: 'JEE Physics',
        payoutMethod: 'upi',
        payoutDetails: { upiId: 'creator@upi' },
        acceptedAgreement: true,
      },
      deps,
      {
        onCreatorActivated: async (uid) => {
          hookUserId = uid;
        },
      }
    );
    assert.equal(act1.created, true);
    assert.equal(act1.user.role, 'creator');
    assert.equal(hookUserId, 10);
    assert.equal('_id' in act1.creatorProfile, false);
    // Strict STEP 4 boundary: creator_wallets MUST stay empty
    assert.equal(h.getRows(MONGO_COLLECTIONS.creatorWallets).length, 0);
    assert.equal(h.getRows(MONGO_COLLECTIONS.notifications).length, 1);

    // Seed verified/sales counters to confirm re-activation prevents duplicates and preserves stats
    h.getRows(MONGO_COLLECTIONS.creatorProfiles)[0].verified = true;
    h.getRows(MONGO_COLLECTIONS.creatorProfiles)[0].totalSales = 42;
    h.getRows(MONGO_COLLECTIONS.creatorProfiles)[0].followerCount = 17;

    const act2 = await activateCreatorProfileMongo(
      {
        userId: 10,
        displayName: 'Creator Ten Pro',
        tagline: 'Updated tagline',
        expertise: 'JEE & NEET',
        payoutMethod: 'bank_transfer',
        payoutDetails: { accountHolder: 'Ten', accountNumber: '12345678', ifscCode: 'sbin0001234', bankName: 'SBI' },
        acceptedAgreement: true,
      },
      deps
    );
    assert.equal(act2.created, false);
    assert.equal(h.getRows(MONGO_COLLECTIONS.creatorProfiles).length, 1);
    assert.equal(act2.creatorProfile.verified, true);
    assert.equal(act2.creatorProfile.totalSales, 42);
    assert.equal(act2.creatorProfile.followerCount, 17);
    assert.equal(act2.creatorProfile.payoutDetails?.ifscCode, 'SBIN0001234');

    // Admin activation MUST NOT downgrade admin to creator
    const adminAct = await activateCreatorProfileMongo(
      {
        userId: 11,
        displayName: 'Admin Publisher',
        tagline: 'Official',
        expertise: 'All',
        payoutMethod: 'upi',
        payoutDetails: {},
        acceptedAgreement: true,
      },
      deps
    );
    assert.equal(adminAct.user.role, 'admin');

    // Get & owner-scoped update creator profile
    const fetched = await getCreatorProfileByUserIdMongo(10, deps);
    assert.equal(fetched?.displayName, 'Creator Ten Pro');
    const updatedCp = await updateCreatorProfileDetailsMongo(
      { userId: 10, displayName: 'Creator Ten Final', tagline: 'Final tag', expertise: 'Physics' },
      deps
    );
    assert.equal(updatedCp?.displayName, 'Creator Ten Final');
    // Non-existent user returns null (cannot hijack another creator profile)
    assert.equal(
      await updateCreatorProfileDetailsMongo({ userId: 999, displayName: 'Ghost' }, deps),
      null
    );

    assert.equal(h.stats().sessionStarts, h.stats().sessionEnds);
  });

  it('recovers cleanly from concurrent E11000 duplicate-key races on user_profiles and creator_profiles', async () => {
    const h = createMockUsersMongoHarness({
      simulateFirstInsertDuplicate: new Set([
        MONGO_COLLECTIONS.userProfiles,
        MONGO_COLLECTIONS.creatorProfiles,
      ]),
    });
    const deps = { db: h.db, client: h.client };
    seedUser(h, { id: 20, uid: 'u20', role: 'creator', email: 'race@example.com', emailLower: 'race@example.com' });

    const up = await upsertUserProfileMongo(20, { headline: 'Race Winner' }, deps);
    assert.equal(up.userId, 20);
    assert.equal(up.headline, 'Race Winner');
    assert.equal(h.getRows(MONGO_COLLECTIONS.userProfiles).length, 1);

    const cp = await ensureCreatorProfileMongo(
      { userId: 20, displayName: 'Race Creator', acceptedCreatorAgreement: true },
      deps
    );
    assert.equal(cp.created, false);
    assert.equal(cp.creatorProfile.displayName, 'Race Creator');
    assert.equal(h.getRows(MONGO_COLLECTIONS.creatorProfiles).length, 1);
  });

  it('manages avatar metadata references and cross-reference checks without touching object storage', async () => {
    const h = createMockUsersMongoHarness();
    const deps = { db: h.db, client: h.client };
    seedUser(h, { id: 1, uid: 'u1', email: 'a@example.com', emailLower: 'a@example.com', avatarUrl: 's3://avatars/1/old.webp' });
    seedUser(h, { id: 2, uid: 'u2', email: 'b@example.com', emailLower: 'b@example.com', avatarUrl: 's3://avatars/1/shared.webp' });
    h.getRows(MONGO_COLLECTIONS.contentFiles).push({ id: 1, storageKey: 'avatars/1/doc.webp' });

    const meta = await getUserAvatarMetaMongo(1, deps);
    assert.deepEqual(meta, { id: 1, status: 'active', avatarUrl: 's3://avatars/1/old.webp' });

    assert.equal(
      await isAvatarObjectReferencedElsewhereMongo(1, 's3://avatars/1/old.webp', 'avatars/1/old.webp', deps),
      false
    );
    assert.equal(
      await isAvatarObjectReferencedElsewhereMongo(1, 's3://avatars/1/shared.webp', 'avatars/1/shared.webp', deps),
      true
    );
    assert.equal(
      await isAvatarObjectReferencedElsewhereMongo(1, 's3://avatars/1/doc.webp', 'avatars/1/doc.webp', deps),
      true
    );

    const upd = await updateUserAvatarReferenceMongo(1, 's3://avatars/1/new.webp', deps);
    assert.deepEqual(upd, {
      previousAvatarUrl: 's3://avatars/1/old.webp',
      avatarUrl: 's3://avatars/1/new.webp',
    });

    const cleared = await updateUserAvatarReferenceMongo(1, null, deps);
    assert.deepEqual(cleared, {
      previousAvatarUrl: 's3://avatars/1/new.webp',
      avatarUrl: null,
    });
    assert.equal((await getUserAvatarMetaMongo(1, deps))?.avatarUrl, null);
    assert.equal(await updateUserAvatarReferenceMongo(999, 's3://x', deps), null);
  });
});
