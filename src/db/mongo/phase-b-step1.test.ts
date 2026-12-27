import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import type { Db, MongoClient } from 'mongodb';
import { isTransientDbError } from '../../lib/db-errors.ts';
import {
  CURRICULUM_TAXONOMY,
  DEFAULT_SETTINGS,
  getCachedAdminSettingsMap,
} from '../../lib/settings.ts';
import { bootstrapAdminAccountMongo } from './repositories/auth.ts';
import { applyUserDeleteCascades } from './cascades.ts';
import { flushPendingViews, getViewFlushBackendMode, queueContentView } from '../../lib/jobs.ts';
import { probeDatabaseDiagnostics } from '../../lib/monitoring.ts';

interface AnyDoc {
  [key: string]: unknown;
}

function matchesFilter(doc: AnyDoc, filter: AnyDoc): boolean {
  for (const [k, cond] of Object.entries(filter)) {
    const val = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      const c = cond as AnyDoc;
      if ('$in' in c) {
        if (!Array.isArray(c.$in) || !c.$in.includes(val)) return false;
      }
      if ('$gt' in c) {
        if (!(val instanceof Date ? val.getTime() > (c.$gt as Date).getTime() : Number(val) > Number(c.$gt))) {
          return false;
        }
      }
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function createFakeMongoEnv(seed: Record<string, AnyDoc[]> = {}) {
  const store = new Map<string, AnyDoc[]>();
  for (const [k, docs] of Object.entries(seed)) {
    store.set(k, docs.map((d) => ({ ...d })));
  }

  const getDocs = (name: string): AnyDoc[] => {
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
  };

  const db = {
    collection(name: string) {
      return {
        async findOne(filter: AnyDoc) {
          const hit = getDocs(name).find((d) => matchesFilter(d, filter));
          return hit ? { ...hit } : null;
        },
        find(filter: AnyDoc) {
          const matches = getDocs(name).filter((d) => matchesFilter(d, filter)).map((d) => ({ ...d }));
          return {
            async toArray() {
              return matches;
            },
          };
        },
        async insertOne(doc: AnyDoc) {
          getDocs(name).push({ ...doc });
          return { insertedId: doc.id ?? doc._id };
        },
        async insertMany(docs: AnyDoc[]) {
          for (const d of docs) getDocs(name).push({ ...d });
          return { insertedCount: docs.length };
        },
        async updateOne(filter: AnyDoc, update: AnyDoc) {
          const idx = getDocs(name).findIndex((d) => matchesFilter(d, filter));
          if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
          const cur = getDocs(name)[idx];
          if (update.$set) Object.assign(cur, update.$set);
          if (update.$inc) {
            for (const [fk, inc] of Object.entries(update.$inc as Record<string, number>)) {
              cur[fk] = Number(cur[fk] || 0) + inc;
            }
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter: AnyDoc, update: AnyDoc) {
          let modified = 0;
          for (const cur of getDocs(name)) {
            if (!matchesFilter(cur, filter)) continue;
            if (update.$set) Object.assign(cur, update.$set);
            modified += 1;
          }
          return { matchedCount: modified, modifiedCount: modified };
        },
        async deleteMany(filter: AnyDoc) {
          const docs = getDocs(name);
          const before = docs.length;
          const kept = docs.filter((d) => !matchesFilter(d, filter));
          store.set(name, kept);
          return { deletedCount: before - kept.length };
        },
        async findOneAndUpdate(filter: AnyDoc, update: AnyDoc, opts?: { upsert?: boolean }) {
          const docs = getDocs(name);
          let doc = docs.find((d) => matchesFilter(d, filter));
          if (!doc && opts?.upsert) {
            doc = { ...filter };
            if (update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
            docs.push(doc);
          }
          if (!doc) return null;
          if (update.$inc) {
            for (const [fk, inc] of Object.entries(update.$inc as Record<string, number>)) {
              doc[fk] = Number(doc[fk] || 0) + inc;
            }
          }
          if (update.$set) Object.assign(doc, update.$set);
          return { ...doc };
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
        async endSession() {},
      };
    },
  } as unknown as MongoClient;

  return { db, client, getDocs };
}

describe('Phase B Step 1 — MongoDB-only refactoring checks', () => {
  it('1. isTransientDbError recognizes MongoDB labels/names/codes and socket resets without DB imports', () => {
    assert.equal(isTransientDbError({ errorLabels: ['TransientTransactionError'] }), true);
    assert.equal(
      isTransientDbError({ hasErrorLabel: (l: string) => l === 'UnknownTransactionCommitResult' }),
      true
    );
    assert.equal(isTransientDbError({ name: 'MongoServerSelectionError', message: 'timed out' }), true);
    assert.equal(isTransientDbError({ code: 10107, message: 'not writable primary' }), true);
    assert.equal(isTransientDbError({ code: 'ECONNRESET', message: 'reset' }), true);
    assert.equal(isTransientDbError({ code: 11000, message: 'duplicate key error' }), false);
    assert.equal(isTransientDbError(new Error('validation failed')), false);
    assert.equal(isTransientDbError(null), false);
  });

  it('2. src/lib/settings.ts exports baseline settings & taxonomy and serves Mongo strictly', async () => {
    assert.equal(DEFAULT_SETTINGS.length, 6);
    assert.equal(CURRICULUM_TAXONOMY.length, 7);
    const totalSubjects = CURRICULUM_TAXONOMY.reduce((sum, c) => sum + c.subjects.length, 0);
    assert.equal(totalSubjects, 44);

    const map = await getCachedAdminSettingsMap({
      bypassCache: true,
      loadMongoSettingsMap: async () => ({ site_name: 'ScholarPress Mongo' }),
    });
    assert.equal(map.site_name, 'ScholarPress Mongo');
  });

  it('3. Legacy PostgreSQL pool modules have been removed', () => {
    assert.equal(fs.existsSync('src/db/index.ts'), false);
    assert.equal(fs.existsSync('src/db/schema.ts'), false);
    assert.equal(fs.existsSync('src/db/bootstrap.ts'), false);
    assert.equal(fs.existsSync('src/db/drizzle.config.ts'), false);
  });

  it('4. bootstrapAdminAccountMongo atomically promotes user, creates verified creator profile + wallet + audit log', async () => {
    const env = createFakeMongoEnv({
      users: [{ id: 10, uid: 'fb-sa', email: 'sa@example.invalid', name: 'Super Admin', role: 'user', status: 'active' }],
    });

    const first = await bootstrapAdminAccountMongo(
      { userId: 10, name: 'Super Admin', email: 'SA@Example.Invalid', ipAddress: '127.0.0.1' },
      { db: env.db, client: env.client }
    );
    assert.equal(first.role, 'admin');
    assert.equal(first.creatorProfileCreated, true);
    assert.equal(first.walletCreated, true);
    assert.equal(first.auditLogId, 1);

    const updatedUser = env.getDocs('users')[0];
    assert.equal(updatedUser.role, 'admin');
    assert.equal(updatedUser.status, 'active');

    const cp = env.getDocs('creator_profiles')[0];
    assert.equal(cp.userId, 10);
    assert.equal(cp.verified, true);
    assert.equal(cp.acceptedCreatorAgreement, true);

    const wallet = env.getDocs('creator_wallets')[0];
    assert.equal(wallet.creatorId, 10);
    assert.equal(wallet.availableBalancePaise, 0);

    const audit = env.getDocs('audit_logs')[0];
    assert.equal(audit.action, 'admin_bootstrap');
    assert.equal(audit.entityType, 'user');
    assert.equal(audit.entityId, '10');
    assert.deepEqual(audit.details, { email: 'sa@example.invalid' });

    // Second call is idempotent on profile and wallet
    const second = await bootstrapAdminAccountMongo(
      { userId: 10, name: 'Super Admin', email: 'sa@example.invalid' },
      { db: env.db, client: env.client }
    );
    assert.equal(second.creatorProfileCreated, false);
    assert.equal(second.walletCreated, false);
    assert.equal(env.getDocs('creator_profiles').length, 1);
    assert.equal(env.getDocs('creator_wallets').length, 1);
    assert.equal(env.getDocs('audit_logs').length, 2);
  });

  it('5. applyUserDeleteCascades removes content_embeddings and other content child docs for owned contents', async () => {
    const env = createFakeMongoEnv({
      contents: [
        { id: 101, creatorId: 7, title: 'Owned' },
        { id: 202, creatorId: 9, title: 'Other User' },
      ],
      content_embeddings: [
        { id: 1, contentId: 101 },
        { id: 2, contentId: 202 },
      ],
      content_files: [
        { id: 1, contentId: 101 },
        { id: 2, contentId: 202 },
      ],
      content_tags: [{ id: 1, contentId: 101 }],
      user_search_history: [{ id: 1, userId: 9, clickedContentId: 101 }],
      transactions: [{ id: 1, userId: 7, creatorId: 9 }],
    });

    await applyUserDeleteCascades(7, { db: env.db });

    assert.deepEqual(env.getDocs('contents').map((d) => d.id), [202]);
    assert.deepEqual(env.getDocs('content_embeddings').map((d) => d.id), [2]);
    assert.deepEqual(env.getDocs('content_files').map((d) => d.id), [2]);
    assert.equal(env.getDocs('content_tags').length, 0);
    assert.equal(env.getDocs('user_search_history')[0].clickedContentId, null);
    assert.equal(env.getDocs('transactions')[0].userId, null);
    assert.equal(env.getDocs('transactions')[0].creatorId, 9);
  });

  it('6. flushPendingViews runs strictly on MongoDB', async () => {
    const mode = getViewFlushBackendMode();
    assert.deepEqual(mode, { contentViewsBackend: 'mongodb', viewEventsBackend: 'mongodb' });

    const fake = createFakeMongoEnv({
      contents: [{ id: 42, viewsCount: 5 }],
    });
    queueContentView(42, { userId: 1, referrerSource: 'direct' });
    const flushed = await flushPendingViews({
      mongoDb: fake.db,
    });
    assert.equal(flushed, 1);
    assert.equal(fake.getDocs('contents')[0].viewsCount, 6);
    assert.equal(fake.getDocs('content_view_events').length, 1);
  });

  it('7. probeDatabaseDiagnostics returns MongoDB engine report', async () => {
    const diag = await probeDatabaseDiagnostics();
    assert.equal(diag.engine, 'MongoDB');
  });

  it('8. Static route hygiene: no drizzle-orm or pg imports in routes, SUPER_ADMIN guard intact in auth.ts', () => {
    for (const file of [
      'src/routes/community.ts',
      'src/routes/auth.ts',
      'src/routes/admin.ts',
      'src/routes/creator.ts',
      'src/routes/catalog.ts',
      'src/routes/payments.ts',
      'src/routes/search.ts',
      'src/routes/monitoring.ts',
    ]) {
      const src = fs.readFileSync(file, 'utf8');
      assert.equal(src.includes('drizzle-orm'), false, `${file} must not reference drizzle-orm`);
      assert.equal(src.includes("from 'pg'"), false, `${file} must not import pg`);
      assert.equal(src.includes("from '../db/index"), false, `${file} must not import removed db/index`);
      assert.equal(src.includes("from '../db/schema"), false, `${file} must not import removed db/schema`);
    }

    const authSrc = fs.readFileSync('src/routes/auth.ts', 'utf8');
    const routeIdx = authSrc.indexOf("router.post('/bootstrap-admin'");
    assert.ok(routeIdx > -1);
    const slice = authSrc.slice(routeIdx, routeIdx + 1200);
    const superIdx = slice.indexOf('isSuperAdminEmail(req.user!.email)');
    const mongoIdx = slice.indexOf('bootstrapAdminAccountMongo(');
    assert.ok(superIdx > -1 && mongoIdx > superIdx);
  });
});
