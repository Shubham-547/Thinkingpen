import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  getAuthDbBackend,
  getCatalogDbBackend,
  getCommunityDbBackend,
  getContentDbBackend,
  getSearchDbBackend,
} from '../mode.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MONGO_VALIDATORS } from '../validators.ts';
import { MONGO_INDEX_DEFINITIONS } from '../indexes.ts';
import { MONGO_COMMENT_DELETE_RULES } from '../cascades.ts';
import { MongoConfigError } from '../config.ts';
import {
  attachUserLikeStateMongo,
  countUnreadNotificationsMongo,
  countVisibleCommentsMongo,
  createCommentMongo,
  createNotificationMongo,
  createReportMongo,
  deleteCommentMongo,
  deleteReviewMongo,
  getContentMetaForReviewEligibilityMongo,
  getContentSocialStateMongo,
  getUserLikedContentIdsMongo,
  isMongoCommunityUnavailableError,
  isUserFollowingCreatorMongo,
  listContentCommentsMongo,
  listContentReviewsMongo,
  listCreatorFollowersMongo,
  listFollowingCreatorsMongo,
  listUserBookmarksMongo,
  listUserNotificationsMongo,
  markNotificationsReadMongo,
  toggleBookmarkMongo,
  toggleFollowMongo,
  toggleLikeMongo,
  updateCommentMongo,
  upsertReviewMongo,
} from './community.ts';

/**
 * MOCKED Unit Tests — MongoDB Community Repository (STEP 3 — Sub-Phase F)
 *
 * IMPORTANT: These tests use an in-memory mock Db/MongoClient with simulated
 * unique constraints and transaction snapshot rollback. They do NOT connect to
 * live MongoDB Atlas (`MONGODB_URI` is NOT set in this environment).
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

function createMockCommunityEnv(options?: {
  uniqueKeys?: Record<string, string[][]>;
  injectDuplicateOnce?: Record<string, boolean>;
}) {
  const stores = new Map<string, Doc[]>();
  const uniqueKeys = options?.uniqueKeys ?? {
    [MONGO_COLLECTIONS.likes]: [['userId', 'contentId']],
    [MONGO_COLLECTIONS.bookmarks]: [['userId', 'contentId']],
    [MONGO_COLLECTIONS.followers]: [['followerId', 'creatorId']],
    [MONGO_COLLECTIONS.reviews]: [['userId', 'contentId']],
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
    async countDocuments(filter: Doc) {
      return getStore(name).filter((d) => matchesFilter(d, filter)).length;
    },
    async insertOne(doc: Doc) {
      if (injectDuplicateOnce[name]) {
        injectDuplicateOnce[name] = false;
        const dupErr = Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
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
      return { acknowledged: true, insertedId: doc.id ?? 'mock-id' };
    },
    async updateOne(filter: Doc, update: Doc) {
      const list = getStore(name);
      const target = list.find((d) => matchesFilter(d, filter));
      if (!target) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$set) Object.assign(target, structuredClone(update.$set));
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) {
          target[k] = Number(target[k] ?? 0) + Number(delta);
        }
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(filter: Doc, update: Doc) {
      let modifiedCount = 0;
      for (const target of getStore(name)) {
        if (!matchesFilter(target, filter)) continue;
        if (update.$set) Object.assign(target, structuredClone(update.$set));
        modifiedCount++;
      }
      return { matchedCount: modifiedCount, modifiedCount };
    },
    async deleteOne(filter: Doc) {
      const list = getStore(name);
      const idx = list.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) return { deletedCount: 0 };
      list.splice(idx, 1);
      return { deletedCount: 1 };
    },
    async deleteMany(filter: Doc) {
      const list = getStore(name);
      const kept = list.filter((d) => !matchesFilter(d, filter));
      const deletedCount = list.length - kept.length;
      stores.set(name, kept);
      return { deletedCount };
    },
    async findOneAndUpdate(filter: Doc, update: Doc, opts?: { upsert?: boolean; returnDocument?: string }) {
      const list = getStore(name);
      let target = list.find((d) => matchesFilter(d, filter));
      if (!target && opts?.upsert) {
        target = { ...structuredClone(filter), seq: 0 };
        if (update.$setOnInsert) Object.assign(target, structuredClone(update.$setOnInsert));
        list.push(target);
      }
      if (!target) return null;
      if (update.$inc) {
        for (const [k, delta] of Object.entries(update.$inc)) {
          target[k] = Number(target[k] ?? 0) + Number(delta);
        }
      }
      if (update.$set) Object.assign(target, structuredClone(update.$set));
      return structuredClone(target);
    },
  });

  const db = {
    collection: (name: string) => makeCollection(name),
  } as unknown as Db;

  let txDepth = 0;
  let endCount = 0;
  const client = {
    startSession() {
      const session = {
        inTransaction: () => txDepth > 0,
        async withTransaction(fn: () => Promise<void>) {
          const snapshot = structuredClone(stores);
          txDepth++;
          try {
            await fn();
          } catch (err) {
            stores.clear();
            for (const [k, v] of snapshot.entries()) stores.set(k, v);
            throw err;
          } finally {
            txDepth--;
          }
        },
        async endSession() {
          endCount++;
        },
      } as unknown as ClientSession;
      return session;
    },
  } as unknown as MongoClient;

  return {
    db,
    client,
    stores,
    getStore,
    seed(name: string, docs: Doc[]) {
      getStore(name).push(...docs.map((d) => structuredClone(d)));
    },
    getEndedSessions: () => endCount,
  };
}

function seedBaseFixtures(env: ReturnType<typeof createMockCommunityEnv>) {
  const now = new Date('2026-12-20T10:00:00.000Z');
  env.seed(MONGO_COLLECTIONS.users, [
    { id: 1, name: 'Dr. Creator', role: 'creator', email: 'creator@example.com' },
    { id: 2, name: 'Student Alice', role: 'user', email: 'alice@example.com' },
    { id: 3, name: 'Student Bob', role: 'user', email: 'bob@example.com' },
    { id: 9, name: 'Editorial Admin', role: 'admin', email: 'admin@example.com' },
  ]);
  env.seed(MONGO_COLLECTIONS.creatorProfiles, [
    {
      userId: 1,
      displayName: 'Prof. Creator',
      tagline: 'Linear Algebra Notes',
      expertise: 'Mathematics',
      verified: true,
      followerCount: 1,
    },
  ]);
  env.seed(MONGO_COLLECTIONS.categories, [{ id: 10, name: 'Mathematics', slug: 'mathematics' }]);
  env.seed(MONGO_COLLECTIONS.contents, [
    {
      id: 100,
      creatorId: 1,
      categoryId: 10,
      title: 'Calculus Mastery',
      slug: 'calculus-mastery',
      shortDescription: 'Complete calculus guide',
      coverImageUrl: null,
      contentType: 'ebook',
      pricePaise: 19900,
      isFree: false,
      visibility: 'public',
      allowComments: true,
      allowReviews: true,
      viewsCount: 50,
      likesCount: 0,
      avgRatingHundredths: 0,
      reviewsCount: 0,
      publishedAt: now,
      createdAt: now,
      deletedAt: null,
    },
    {
      id: 101,
      creatorId: 1,
      categoryId: 10,
      title: 'Locked Discussion Note',
      slug: 'locked-discussion-note',
      shortDescription: 'Comments disabled',
      coverImageUrl: null,
      contentType: 'note',
      pricePaise: 0,
      isFree: true,
      visibility: 'public',
      allowComments: false,
      allowReviews: false,
      viewsCount: 10,
      likesCount: 0,
      avgRatingHundredths: 0,
      reviewsCount: 0,
      publishedAt: now,
      createdAt: now,
      deletedAt: null,
    },
    {
      id: 102,
      creatorId: 1,
      categoryId: 10,
      title: 'Private Draft',
      slug: 'private-draft',
      shortDescription: 'Private only',
      coverImageUrl: null,
      contentType: 'note',
      pricePaise: 0,
      isFree: true,
      visibility: 'private',
      allowComments: true,
      allowReviews: true,
      viewsCount: 0,
      likesCount: 0,
      avgRatingHundredths: 0,
      reviewsCount: 0,
      publishedAt: null,
      createdAt: now,
      deletedAt: null,
    },
    {
      id: 103,
      creatorId: 1,
      categoryId: 10,
      title: 'Deleted Note',
      slug: 'deleted-note',
      shortDescription: 'Soft deleted',
      coverImageUrl: null,
      contentType: 'note',
      pricePaise: 0,
      isFree: true,
      visibility: 'public',
      allowComments: true,
      allowReviews: true,
      viewsCount: 0,
      likesCount: 2,
      avgRatingHundredths: 0,
      reviewsCount: 0,
      publishedAt: now,
      createdAt: now,
      deletedAt: now,
    },
  ]);
}

describe('Community DB backend mode (MOCKED)', () => {
  it('enforces MongoDB-only resolution across community and sibling modules', () => {
    assert.throws(() => getCommunityDbBackend({}));
    assert.equal(getCommunityDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getCommunityDbBackend({ DB_BACKEND: 'mongodb', DB_COMMUNITY_BACKEND: 'mongodb' }), 'mongodb');
    assert.throws(() => getCommunityDbBackend({ DB_BACKEND: 'mongodb', DB_COMMUNITY_BACKEND: 'postgres' }));
    assert.equal(getAuthDbBackend({ DB_BACKEND: 'mongodb', DB_COMMUNITY_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getCatalogDbBackend({ DB_BACKEND: 'mongodb', DB_COMMUNITY_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getContentDbBackend({ DB_BACKEND: 'mongodb', DB_COMMUNITY_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getSearchDbBackend({ DB_BACKEND: 'mongodb', DB_COMMUNITY_BACKEND: 'mongodb' }), 'mongodb');
  });
});

describe('Community validators, indexes, and cascades', () => {
  it('defines strict validators for all 7 community collections (>= 23 total)', () => {
    assert.ok(MONGO_VALIDATORS.length >= 23);
    const communityCollections = [
      MONGO_COLLECTIONS.bookmarks,
      MONGO_COLLECTIONS.likes,
      MONGO_COLLECTIONS.comments,
      MONGO_COLLECTIONS.reviews,
      MONGO_COLLECTIONS.followers,
      MONGO_COLLECTIONS.notifications,
      MONGO_COLLECTIONS.reports,
    ];
    for (const col of communityCollections) {
      const spec = MONGO_VALIDATORS.find((v) => v.collection === col);
      assert.ok(spec, `Missing validator for ${col}`);
      assert.equal(spec.validationLevel, 'strict');
      assert.equal(spec.validationAction, 'error');
    }
  });

  it('declares all 4 new Sub-Phase F indexes and comment delete cascade rule', () => {
    const names = new Set(MONGO_INDEX_DEFINITIONS.map((s) => s.name));
    assert.ok(names.has('idx_bookmarks_user_created'));
    assert.ok(names.has('idx_comments_parent'));
    assert.ok(names.has('idx_followers_follower_created'));
    assert.ok(names.has('idx_notifications_user_created'));

    assert.ok(
      MONGO_COMMENT_DELETE_RULES.some(
        (r) =>
          r.childCollection === MONGO_COLLECTIONS.comments &&
          r.foreignField === 'parentId' &&
          r.onDelete === 'cascade'
      )
    );
  });
});

describe('Likes (MOCKED)', () => {
  it('toggles like and unlike transactionally with non-negative likesCount clamping', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    const liked = await toggleLikeMongo(2, 100, env);
    assert.deepEqual(liked, { found: true, liked: true, likesCount: 1 });
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].likesCount, 1);

    const likedIds = await getUserLikedContentIdsMongo(2, [100, 101], env);
    assert.deepEqual(Array.from(likedIds), [100]);

    const hydrated = await attachUserLikeStateMongo([{ id: 100 }, { id: 101 }], 2, env);
    assert.deepEqual(hydrated, [
      { id: 100, isLiked: true },
      { id: 101, isLiked: false },
    ]);

    const unliked = await toggleLikeMongo(2, 100, env);
    assert.deepEqual(unliked, { found: true, liked: false, likesCount: 0 });
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].likesCount, 0);

    // Clamp non-negative even if likesCount drifted to 0 while a like doc existed
    env.seed(MONGO_COLLECTIONS.likes, [{ id: 99, userId: 3, contentId: 100, createdAt: new Date() }]);
    const clamped = await toggleLikeMongo(3, 100, env);
    assert.deepEqual(clamped, { found: true, liked: false, likesCount: 0 });

    // Deleted content returns found: false
    const deletedRes = await toggleLikeMongo(2, 103, env);
    assert.deepEqual(deletedRes, { found: false, liked: false, likesCount: 0 });
  });

  it('handles duplicate E11000 race on like insert safely without double-incrementing', async () => {
    const env = createMockCommunityEnv({
      injectDuplicateOnce: { [MONGO_COLLECTIONS.likes]: true },
    });
    seedBaseFixtures(env);
    const res = await toggleLikeMongo(2, 100, env);
    assert.deepEqual(res, { found: true, liked: true, likesCount: 0 });
  });
});

describe('Bookmarks (MOCKED)', () => {
  it('toggles bookmarks, handles duplicate race, and lists hydrated saved items', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    assert.deepEqual(await toggleBookmarkMongo(2, 999, env), { found: false, bookmarked: false });
    assert.deepEqual(await toggleBookmarkMongo(2, 100, env), { found: true, bookmarked: true });
    await toggleLikeMongo(2, 100, env);

    const list = await listUserBookmarksMongo(2, 100, env);
    assert.equal(list.length, 1);
    assert.equal(list[0].contentId, 100);
    assert.equal(list[0].priceInr, '199.00');
    assert.equal(list[0].categoryName, 'Mathematics');
    assert.equal(list[0].creatorName, 'Dr. Creator');
    assert.equal(list[0].isLiked, true);

    assert.deepEqual(await toggleBookmarkMongo(2, 100, env), { found: true, bookmarked: false });
    assert.equal((await listUserBookmarksMongo(2, 100, env)).length, 0);

    const dupEnv = createMockCommunityEnv({
      injectDuplicateOnce: { [MONGO_COLLECTIONS.bookmarks]: true },
    });
    seedBaseFixtures(dupEnv);
    assert.deepEqual(await toggleBookmarkMongo(2, 100, dupEnv), { found: true, bookmarked: true });
  });
});

describe('Followers & Following (MOCKED)', () => {
  it('blocks self-follow, toggles follow/unfollow, updates followerCount, and notifies creator', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    await assert.rejects(
      () => toggleFollowMongo(1, 1, 'Dr. Creator', env),
      (err: any) => err.httpStatus === 400
    );

    const missing = await toggleFollowMongo(2, 999, 'Alice', env);
    assert.equal(missing.found, false);

    const followed = await toggleFollowMongo(2, 1, 'Student Alice', env);
    assert.deepEqual(followed, { found: true, following: true, followerCount: 2, notified: true });
    assert.equal(await isUserFollowingCreatorMongo(2, 1, env), true);

    const notifs = await listUserNotificationsMongo(1, {}, env);
    assert.equal(notifs.length, 1);
    assert.equal(notifs[0].type, 'new_follower');

    const following = await listFollowingCreatorsMongo(2, 100, env);
    assert.equal(following.length, 1);
    assert.equal(following[0].displayName, 'Prof. Creator');
    assert.equal(following[0].followerCount, 2);

    const followers = await listCreatorFollowersMongo(1, 6, env);
    assert.equal(followers.length, 1);
    assert.equal(followers[0].followerName, 'Student Alice');

    const unfollowed = await toggleFollowMongo(2, 1, 'Student Alice', env);
    assert.deepEqual(unfollowed, { found: true, following: false, followerCount: 1, notified: false });
    assert.equal(await isUserFollowingCreatorMongo(2, 1, env), false);
  });

  it('handles duplicate E11000 race on follow insert without double notification', async () => {
    const env = createMockCommunityEnv({
      injectDuplicateOnce: { [MONGO_COLLECTIONS.followers]: true },
    });
    seedBaseFixtures(env);
    const res = await toggleFollowMongo(2, 1, 'Student Alice', env);
    assert.deepEqual(res, { found: true, following: true, followerCount: 1, notified: false });
    assert.equal((await listUserNotificationsMongo(1, {}, env)).length, 0);
  });
});

describe('Comments & Replies (MOCKED)', () => {
  it('supports creation, replies, notifications, visibility checks, edits, ordering, and cascade delete', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    await assert.rejects(
      () =>
        createCommentMongo(
          { contentId: 101, userId: 2, userName: 'Alice', userRole: 'user', body: 'Trying disabled' },
          env
        ),
      (err: any) => err.httpStatus === 403
    );

    await assert.rejects(
      () =>
        createCommentMongo(
          { contentId: 102, userId: 2, userName: 'Alice', userRole: 'user', body: 'Private note' },
          env
        ),
      (err: any) => err.httpStatus === 404
    );

    const root = await createCommentMongo(
      { contentId: 100, userId: 2, userName: 'Student Alice', userRole: 'user', body: 'Great chapter!' },
      env
    );
    assert.equal(root.id, 1);

    await assert.rejects(
      () =>
        createCommentMongo(
          {
            contentId: 100,
            userId: 3,
            userName: 'Student Bob',
            userRole: 'user',
            body: 'Bad parent',
            parentId: 999,
          },
          env
        ),
      (err: any) => err.httpStatus === 404
    );

    const reply = await createCommentMongo(
      {
        contentId: 100,
        userId: 3,
        userName: 'Student Bob',
        userRole: 'user',
        body: 'Agreed with Alice!',
        parentId: root.id,
      },
      env
    );
    assert.equal(reply.parentId, root.id);

    // Creator got 2 new_comment notifications; Alice got 1 comment_reply notification
    assert.equal((await listUserNotificationsMongo(1, { types: ['new_comment'] }, env)).length, 2);
    assert.equal((await listUserNotificationsMongo(2, { types: ['comment_reply'] }, env)).length, 1);

    assert.equal(await countVisibleCommentsMongo(100, env), 2);
    const thread = await listContentCommentsMongo(100, { limit: 10, offset: 0 }, env);
    assert.equal(thread.length, 2);
    assert.equal(thread[0].id, root.id);
    assert.equal(thread[1].parentId, root.id);

    // Ownership checks for edit & delete
    await assert.rejects(
      () => updateCommentMongo({ commentId: root.id, userId: 3, userRole: 'user', body: 'Hijack' }, env),
      (err: any) => err.httpStatus === 403
    );
    const edited = await updateCommentMongo(
      { commentId: root.id, userId: 2, userRole: 'user', body: 'Updated chapter comment' },
      env
    );
    assert.equal(edited.body, 'Updated chapter comment');

    await assert.rejects(
      () => deleteCommentMongo({ commentId: root.id, userId: 3, userRole: 'user' }, env),
      (err: any) => err.httpStatus === 403
    );

    // Deleting root cascades reply removal
    const deleted = await deleteCommentMongo({ commentId: root.id, userId: 2, userRole: 'user' }, env);
    assert.deepEqual(deleted, { deleted: true, commentId: root.id });
    assert.equal(await countVisibleCommentsMongo(100, env), 0);
  });
});

describe('Reviews & Rating Aggregates (MOCKED)', () => {
  it('upserts reviews, excludes hidden reviews from aggregates, handles races, and recomputes on delete', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    const meta = await getContentMetaForReviewEligibilityMongo(100, env);
    assert.equal(meta?.isFree, false);
    assert.equal(meta?.allowReviews, true);

    await assert.rejects(
      () =>
        upsertReviewMongo(
          {
            contentId: 100,
            userId: 2,
            userName: 'Alice',
            rating: 6,
            body: 'Invalid star rating',
            isVerifiedPurchase: true,
          },
          env
        ),
      (err: any) => err.httpStatus === 400
    );

    const r1 = await upsertReviewMongo(
      {
        contentId: 100,
        userId: 2,
        userName: 'Student Alice',
        rating: 5,
        title: 'Excellent',
        body: 'Very clear explanation.',
        isVerifiedPurchase: true,
      },
      env
    );
    assert.equal(r1.avgRating, '5.00');
    assert.equal(r1.reviewsCount, 1);

    // Update same user review (no duplicate)
    const r1Updated = await upsertReviewMongo(
      {
        contentId: 100,
        userId: 2,
        userName: 'Student Alice',
        rating: 4,
        title: 'Good',
        body: 'Revised rating after full read.',
        isVerifiedPurchase: true,
      },
      env
    );
    assert.equal(r1Updated.review.id, r1.review.id);
    assert.equal(r1Updated.avgRating, '4.00');
    assert.equal(r1Updated.reviewsCount, 1);

    // Second user + hidden review excluded
    await upsertReviewMongo(
      {
        contentId: 100,
        userId: 3,
        userName: 'Student Bob',
        rating: 2,
        body: 'Needs more examples.',
        isVerifiedPurchase: false,
      },
      env
    );
    env.seed(MONGO_COLLECTIONS.reviews, [
      {
        id: 999,
        contentId: 100,
        userId: 9,
        rating: 1,
        title: 'Spam',
        body: 'Hidden review',
        isVerifiedPurchase: false,
        isHidden: true,
        createdAt: new Date(),
      },
    ]);
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].avgRatingHundredths, 300);

    const visibleReviews = await listContentReviewsMongo(100, {}, env);
    assert.equal(visibleReviews.length, 2);

    await assert.rejects(
      () => deleteReviewMongo({ reviewId: r1.review.id, userId: 3, userRole: 'user' }, env),
      (err: any) => err.httpStatus === 403
    );

    const afterDelete = await deleteReviewMongo({ reviewId: r1.review.id, userId: 2, userRole: 'user' }, env);
    assert.deepEqual(afterDelete, { deleted: true, avgRating: '2.00', reviewsCount: 1 });
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].avgRatingHundredths, 200);
  });
});

describe('Notifications, Reports & Combined Social State (MOCKED)', () => {
  it('supports ownership-scoped mark-as-read and unread counts', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    const n1 = await createNotificationMongo(
      { userId: 2, type: 'new_comment', title: 'A', message: 'Msg A' },
      { db: env.db }
    );
    await createNotificationMongo(
      { userId: 2, type: 'new_follower', title: 'B', message: 'Msg B' },
      { db: env.db }
    );
    const other = await createNotificationMongo(
      { userId: 3, type: 'new_comment', title: 'C', message: 'Msg C' },
      { db: env.db }
    );

    assert.equal(await countUnreadNotificationsMongo(2, env), 2);
    // Cannot mark another user's notification read
    const blocked = await markNotificationsReadMongo(2, other.id, env);
    assert.equal(blocked.modifiedCount, 0);
    assert.equal(await countUnreadNotificationsMongo(3, env), 1);

    const one = await markNotificationsReadMongo(2, n1.id, env);
    assert.equal(one.modifiedCount, 1);
    assert.equal(await countUnreadNotificationsMongo(2, env), 1);

    const all = await markNotificationsReadMongo(2, null, env);
    assert.equal(all.modifiedCount, 1);
    assert.equal(await countUnreadNotificationsMongo(2, env), 0);
  });

  it('creates content reports and notifies all admins', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    await assert.rejects(
      () =>
        createReportMongo(
          { reporterId: 2, contentId: 100, reportType: 'copyright', reason: 'bad' },
          env
        ),
      (err: any) => err.httpStatus === 400
    );

    const created = await createReportMongo(
      {
        reporterId: 2,
        contentId: 100,
        reportType: 'copyright',
        reason: 'Copied textbook chapter',
        details: 'Chapter 3 matches ISBN ...',
        copyrightProof: 'https://example.com/proof',
      },
      env
    );
    assert.equal(created.status, 'open');
    const adminNotifs = await listUserNotificationsMongo(9, {}, env);
    assert.equal(adminNotifs.length, 1);
    assert.equal(adminNotifs[0].type, 'copyright_report');
  });

  it('returns combined content social state for authenticated and anonymous callers', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    assert.deepEqual(await getContentSocialStateMongo(undefined, 100, 1, env), {
      isBookmarked: false,
      isLiked: false,
      isFollowingCreator: false,
    });

    await toggleBookmarkMongo(2, 100, env);
    await toggleLikeMongo(2, 100, env);
    await toggleFollowMongo(2, 1, 'Student Alice', env);

    assert.deepEqual(await getContentSocialStateMongo(2, 100, 1, env), {
      isBookmarked: true,
      isLiked: true,
      isFollowingCreator: true,
    });
  });
});

describe('Security, Rollback & Outage Classification (MOCKED)', () => {
  it('rejects invalid IDs and NoSQL operator injection values', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    await assert.rejects(() => toggleBookmarkMongo(0, 100, env));
    await assert.rejects(() => toggleLikeMongo(2, -5, env));
    await assert.rejects(() =>
      createCommentMongo(
        {
          contentId: 100,
          userId: 2,
          userName: 'Alice',
          userRole: 'user',
          body: ({ $ne: '' } as unknown) as string,
        },
        env
      )
    );
  });

  it('rolls back transactional changes on failure and classifies outages accurately', async () => {
    const env = createMockCommunityEnv();
    seedBaseFixtures(env);

    // Force counter update failure inside toggleLikeMongo transaction
    const originalCollection = env.db.collection.bind(env.db);
    const failingDb = {
      collection(name: string) {
        const col = originalCollection(name);
        if (name === MONGO_COLLECTIONS.contents) {
          return {
            ...col,
            async updateOne() {
              throw new Error('simulated network disconnect');
            },
          };
        }
        return col;
      },
    } as unknown as Db;

    await assert.rejects(() => toggleLikeMongo(2, 100, { db: failingDb, client: env.client }));
    // Like insert MUST have been rolled back
    assert.equal(env.getStore(MONGO_COLLECTIONS.likes).length, 0);
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].likesCount, 0);
    assert.equal(env.getEndedSessions(), 1);

    assert.equal(
      isMongoCommunityUnavailableError(new MongoConfigError('NOT_CONNECTED', 'Mongo down')),
      true
    );
    assert.equal(
      isMongoCommunityUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'No URI')),
      true
    );
    assert.equal(isMongoCommunityUnavailableError(Object.assign(new Error('bad'), { httpStatus: 400 })), false);
  });
});
