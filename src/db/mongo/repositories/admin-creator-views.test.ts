import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import {
  applyAdminUserUpdateMongo,
  deleteAdminUserWithCascadesMongo,
  getAdminUserDossierMongo,
  listAdminTrackableUsersMongo,
} from './admin.ts';
import {
  listCreatorDashboardContentsMongo,
  listCreatorPublishedMongo,
  pingContentViewSessionMongo,
  startContentViewSessionMongo,
} from './content.ts';

type Doc = Record<string, unknown>;

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof RegExp)) {
    const ops = expected as Record<string, unknown>;
    if ('$in' in ops && Array.isArray(ops.$in)) return ops.$in.includes(actual);
    if ('$ne' in ops) return actual !== ops.$ne;
    return false;
  }
  if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual);
  if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
  return actual === expected;
}

function matchesFilter(doc: Doc, filter: Doc): boolean {
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchesFilter(doc, sub as Doc))) return false;
      continue;
    }
    if (!matchesValue(doc[k], v)) return false;
  }
  return true;
}

function projectDoc(doc: Doc, projection?: Doc): Doc {
  if (!projection) return structuredClone(doc);
  const out: Doc = {};
  for (const [k, v] of Object.entries(projection)) {
    if (v && k in doc) out[k] = structuredClone(doc[k]);
  }
  return out;
}

function createFakeMongoEnv(seed: Record<string, Doc[]> = {}) {
  const store = new Map<string, Doc[]>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, v.map((d) => structuredClone(d)));
  }
  const colDocs = (name: string): Doc[] => {
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
  };
  const makeCursor = (rows: Doc[]) => {
    let items = rows.map((r) => structuredClone(r));
    const cursor = {
      sort(spec: Record<string, number>) {
        const [[field, dir]] = Object.entries(spec);
        items.sort((a, b) => {
          const av = a[field] instanceof Date ? (a[field] as Date).getTime() : (a[field] as number | string);
          const bv = b[field] instanceof Date ? (b[field] as Date).getTime() : (b[field] as number | string);
          if (av < bv) return dir > 0 ? -1 : 1;
          if (av > bv) return dir > 0 ? 1 : -1;
          return 0;
        });
        return cursor;
      },
      limit(n: number) {
        items = items.slice(0, n);
        return cursor;
      },
      async toArray() {
        return items;
      },
    };
    return cursor;
  };

  const db = {
    collection(name: string) {
      return {
        find(filter: Doc = {}, opts?: { projection?: Doc }) {
          const matched = colDocs(name)
            .filter((d) => matchesFilter(d, filter))
            .map((d) => projectDoc(d, opts?.projection));
          return makeCursor(matched);
        },
        async findOne(filter: Doc = {}, opts?: { projection?: Doc }) {
          const doc = colDocs(name).find((d) => matchesFilter(d, filter));
          return doc ? projectDoc(doc, opts?.projection) : null;
        },
        async countDocuments(filter: Doc = {}) {
          return colDocs(name).filter((d) => matchesFilter(d, filter)).length;
        },
        async insertOne(doc: Doc) {
          colDocs(name).push(structuredClone(doc));
          return { acknowledged: true, insertedId: doc.id };
        },
        async updateOne(filter: Doc, update: { $set?: Doc; $inc?: Record<string, number> }) {
          const doc = colDocs(name).find((d) => matchesFilter(d, filter));
          if (!doc) return { matchedCount: 0, modifiedCount: 0 };
          if (update.$set) Object.assign(doc, structuredClone(update.$set));
          if (update.$inc) {
            for (const [k, delta] of Object.entries(update.$inc)) {
              doc[k] = Number(doc[k] || 0) + delta;
            }
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter: Doc, update: { $set?: Doc }) {
          let modified = 0;
          for (const doc of colDocs(name)) {
            if (matchesFilter(doc, filter)) {
              if (update.$set) Object.assign(doc, structuredClone(update.$set));
              modified += 1;
            }
          }
          return { matchedCount: modified, modifiedCount: modified };
        },
        async findOneAndUpdate(
          filter: Doc,
          update: { $set?: Doc; $inc?: Record<string, number>; $setOnInsert?: Doc },
          opts?: { upsert?: boolean; returnDocument?: 'before' | 'after' }
        ) {
          let doc = colDocs(name).find((d) => matchesFilter(d, filter));
          if (!doc && opts?.upsert) {
            doc = structuredClone({ ...filter, ...(update.$setOnInsert || {}) });
            colDocs(name).push(doc);
          }
          if (!doc) return null;
          const before = structuredClone(doc);
          if (update.$set) Object.assign(doc, structuredClone(update.$set));
          if (update.$inc) {
            for (const [k, delta] of Object.entries(update.$inc)) {
              doc[k] = Number(doc[k] || 0) + delta;
            }
          }
          return opts?.returnDocument === 'after' ? structuredClone(doc) : before;
        },
        async deleteOne(filter: Doc) {
          const arr = colDocs(name);
          const idx = arr.findIndex((d) => matchesFilter(d, filter));
          if (idx === -1) return { deletedCount: 0 };
          arr.splice(idx, 1);
          return { deletedCount: 1 };
        },
        async deleteMany(filter: Doc) {
          const arr = colDocs(name);
          const before = arr.length;
          store.set(name, arr.filter((d) => !matchesFilter(d, filter)));
          return { deletedCount: before - store.get(name)!.length };
        },
      };
    },
  } as unknown as Db;

  const client = {
    startSession() {
      return {
        async withTransaction(fn: () => Promise<void>) {
          await fn();
        },
        async endSession() {
          // noop
        },
      };
    },
  } as unknown as MongoClient;

  return { db, client, store };
}

const isSuperAdminEmail = (email: string | null | undefined) =>
  String(email || '').toLowerCase() === 'super@scholarpress.edu';

describe('MongoDB admin user tracking, dossier, update, and delete parity', () => {
  it('shields Primary Super Admin from track search and dossier lookup', async () => {
    const now = new Date();
    const env = createFakeMongoEnv({
      users: [
        { id: 1, publicUid: '1000000001', username: 'super', email: 'super@scholarpress.edu', name: 'Super Admin', role: 'admin', status: 'active', uid: 'u1', emailVerified: true, createdAt: now, updatedAt: now },
        { id: 2, publicUid: '1000000002', username: 'student', email: 'student@scholarpress.edu', name: 'Asha', role: 'user', status: 'active', uid: 'u2', emailVerified: true, createdAt: now, updatedAt: now },
      ],
      user_profiles: [{ id: 1, userId: 2, state: 'Delhi', country: 'India', occupationRole: 'Student' }],
      user_activity_sessions: [{ id: 1, userId: 2, contentId: 10, pagePath: '/content/calc', pageTitle: 'Calc', durationSeconds: 120, visitDate: '2026-12-25', startedAt: now, lastSeenAt: now }],
      user_daily_visits: [{ id: 1, userId: 2, visitDate: '2026-12-25', visitYear: 2026, visitMonth: 12, visitDay: 25, pageViews: 3, totalSeconds: 300, firstSeenAt: now, lastSeenAt: now }],
      payments: [{ id: 1, userId: 2, contentId: 10, receiptNumber: 'R-1', amountPaise: 14900, status: 'captured', mode: 'live', createdAt: now }],
      contents: [{ id: 10, title: 'Calculus Notes', slug: 'calc', contentType: 'notes', isFree: false, pricePaise: 14900 }],
    });

    const shieldHit = await listAdminTrackableUsersMongo({ query: '1000000001', isSuperAdminEmail }, env);
    assert.equal(shieldHit.protected, true);
    assert.equal(shieldHit.results.length, 0);

    const listAll = await listAdminTrackableUsersMongo({ query: '', isSuperAdminEmail }, env);
    assert.equal(listAll.protected, false);
    assert.equal(listAll.results.length, 1);
    assert.equal(listAll.results[0].totalSpentInr, 149);
    assert.equal(listAll.results[0].totalContentsViewed, 1);

    const forbidden = await getAdminUserDossierMongo({ identifier: 'super@scholarpress.edu', isSuperAdminEmail }, env);
    assert.equal(forbidden.kind, 'forbidden_super_admin');

    const ok = await getAdminUserDossierMongo({ identifier: '1000000002', isSuperAdminEmail }, env);
    assert.equal(ok.kind, 'ok');
    if (ok.kind === 'ok') {
      assert.equal(ok.paymentRows[0].amountInr, '149.00');
      assert.equal(ok.sessionsRows[0].contentTitle, 'Calculus Notes');
    }
  });

  it('updates role, creates creator profile, sets commission bps, and deletes with cascades', async () => {
    const now = new Date();
    const env = createFakeMongoEnv({
      users: [
        { id: 5, publicUid: '1000000005', username: 'maya', email: 'maya@scholarpress.edu', name: 'Maya', role: 'user', status: 'active', uid: 'local-5', emailVerified: true, createdAt: now, updatedAt: now },
      ],
      bookmarks: [{ id: 1, userId: 5, contentId: 10 }],
      counters: [{ _id: 'creator_profiles', seq: 0 }, { _id: 'deleted_account_logs', seq: 0 }],
    });

    const updated = await applyAdminUserUpdateMongo(
      {
        targetId: 5,
        updates: { role: 'creator', status: 'blocked', blockedReason: 'Policy review' },
        ensureCreatorProfile: true,
        updateCustomCommission: true,
        customCommissionRateBps: 1250,
        updateVerified: true,
        verified: true,
      },
      env
    );
    assert.equal(updated?.role, 'creator');
    assert.equal(updated?.status, 'blocked');
    const cp = env.store.get('creator_profiles')?.[0];
    assert.equal(cp?.customCommissionRateBps, 1250);
    assert.equal(cp?.verified, true);

    const deleted = await deleteAdminUserWithCascadesMongo(
      {
        targetId: 5,
        reason: 'Account violation confirmed',
        deletedBy: 1,
        emailSent: false,
        emailStatusNote: 'SMTP disabled',
        deletedAt: now,
      },
      env
    );
    assert.equal(deleted, true);
    assert.equal(env.store.get('users')?.length, 0);
    assert.equal(env.store.get('bookmarks')?.length, 0);
    assert.equal(env.store.get('deleted_account_logs')?.length, 1);
  });
});

describe('MongoDB creator dashboard, published list, and anti-spoof view sessions', () => {
  it('returns dashboard contents + deleted count and filtered published list with tags', async () => {
    const now = new Date();
    const env = createFakeMongoEnv({
      categories: [{ id: 1, name: 'Engineering' }],
      subjects: [{ id: 2, name: 'Algorithms' }],
      contents: [
        { id: 101, creatorId: 7, title: 'Graph Theory', slug: 'graph-theory', shortDescription: 'BFS DFS', contentType: 'notes', language: 'English', pricePaise: 9900, isFree: false, visibility: 'public', status: 'approved', categoryId: 1, subjectId: 2, viewsCount: 40, downloadsCount: 5, likesCount: 8, purchasesCount: 2, avgRatingHundredths: 450, reviewsCount: 2, deletedAt: null, publishedAt: now, createdAt: now, updatedAt: now },
        { id: 102, creatorId: 7, title: 'Free Trees', slug: 'free-trees', shortDescription: 'Binary trees', contentType: 'article', language: 'English', pricePaise: 0, isFree: true, visibility: 'public', status: 'approved', categoryId: 1, subjectId: 2, viewsCount: 100, downloadsCount: 2, likesCount: 15, purchasesCount: 0, avgRatingHundredths: 500, reviewsCount: 1, deletedAt: null, publishedAt: now, createdAt: now, updatedAt: now },
        { id: 103, creatorId: 7, title: 'Old Deleted', slug: 'old-deleted', shortDescription: '', contentType: 'notes', language: 'English', pricePaise: 0, isFree: true, visibility: 'public', status: 'draft', deletedAt: now, createdAt: now, updatedAt: now },
      ],
      content_tags: [{ id: 1, contentId: 101, tag: 'graphs' }],
    });

    const dash = await listCreatorDashboardContentsMongo(7, env);
    assert.equal(dash.items.length, 2);
    assert.equal(dash.deletedCount, 1);
    assert.equal(dash.items[0].categoryName, 'Engineering');

    const pub = await listCreatorPublishedMongo(
      { creatorId: 7, tier: 'paid', query: 'graphs', sort: 'views', page: 1, limit: 10 },
      env
    );
    assert.equal(pub.counts.all, 2);
    assert.equal(pub.counts.free, 1);
    assert.equal(pub.counts.paid, 1);
    assert.equal(pub.items.length, 1);
    assert.equal(pub.items[0].id, 101);
    assert.deepEqual(pub.items[0].tags, ['graphs']);
  });

  it('enforces wall-clock 300s threshold and counts at most once per visit', async () => {
    const token = 'a'.repeat(32);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const started = new Date('2026-12-25T10:00:00Z');
    const env = createFakeMongoEnv({
      contents: [{ id: 50, creatorId: 9, status: 'approved', deletedAt: null, visibility: 'public', viewsCount: 10 }],
      counters: [{ _id: 'content_view_sessions', seq: 0 }, { _id: 'content_view_events', seq: 0 }],
    });

    const startRes = await startContentViewSessionMongo(
      {
        contentId: 50,
        visitKey: 'g:v1',
        sessionTokenHash: tokenHash,
        userId: null,
        visitorHash: 'hash1',
        referrerSource: 'direct',
        referrerLabel: null,
        actorUserId: null,
        actorRole: null,
      },
      env
    );
    assert.equal(startRes.kind, 'created');
    if (startRes.kind !== 'created') return;

    // Force startedAt & lastPingAt into past so wall clock matches 300s
    const sessDoc = env.store.get('content_view_sessions')![0];
    sessDoc.startedAt = started;
    sessDoc.lastPingAt = new Date('2026-12-25T10:04:30Z');
    sessDoc.activeSeconds = 270;

    // Spoof check: invalid token rejected
    const bad = await pingContentViewSessionMongo(
      {
        sessionId: startRes.sessionId,
        providedTokenHash: crypto.createHash('sha256').update('b'.repeat(32)).digest('hex'),
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 30,
        thresholdSeconds: 300,
        now: new Date('2026-12-25T10:05:00Z'),
      },
      env
    );
    assert.equal(bad.kind, 'invalid_token');

    // Valid ping crosses 300s -> counts once
    const counted = await pingContentViewSessionMongo(
      {
        sessionId: startRes.sessionId,
        providedTokenHash: tokenHash,
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 30,
        thresholdSeconds: 300,
        now: new Date('2026-12-25T10:05:00Z'),
      },
      env
    );
    assert.equal(counted.kind, 'ok');
    if (counted.kind === 'ok') {
      assert.equal(counted.justCounted, true);
      assert.equal(counted.viewsCount, 11);
    }

    // Second ping never double-counts
    const repeat = await pingContentViewSessionMongo(
      {
        sessionId: startRes.sessionId,
        providedTokenHash: tokenHash,
        actorUserId: null,
        isVisible: true,
        isActive: true,
        rawDelta: 30,
        thresholdSeconds: 300,
        now: new Date('2026-12-25T10:05:30Z'),
      },
      env
    );
    assert.equal(repeat.kind, 'ok');
    if (repeat.kind === 'ok') {
      assert.equal(repeat.justCounted, false);
      assert.equal(repeat.alreadyCountedInVisit, true);
      assert.equal(repeat.viewsCount, 11);
    }
  });
});
