import type { ClientSession, Db, MongoClient } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { applyCommentDeleteCascades } from '../cascades.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import {
  paiseToInrString,
  type BookmarkDoc,
  type CategoryDoc,
  type CommentDoc,
  type ContentDoc,
  type CreatorProfileDoc,
  type FollowerDoc,
  type LikeDoc,
  type NotificationDoc,
  type ReportDoc,
  type ReviewDoc,
  type UserDoc,
} from '../types.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import { isMongoAuthUnavailableError } from './auth.ts';
import { hundredthsToRatingString } from './catalog.ts';
import { resolvePublicCoverUrl } from '../../../lib/media.ts';

/**
 * MongoDB Community Repository (STEP 3 — Sub-Phase F, Final Sub-Phase of STEP 3)
 *
 * Covers all 7 Community collections:
 * - `bookmarks`: atomic toggle, duplicate prevention, user saved-content listing
 * - `likes`: atomic toggle with `contents.likesCount` maintenance, batch like-state hydration
 * - `followers`: atomic toggle (self-follow blocked) with `creator_profiles.followerCount`
 *   maintenance, following/follower lists, creator dashboard recent followers
 * - `comments`: create (comment & reply), edit (ownership), delete (ownership + child reply cascade),
 *   ordered visible thread listing, visible comments count
 * - `reviews`: upsert (1 per user per content), delete (ownership), visible reviews listing,
 *   transactional rating average & count recalculation (`avgRatingHundredths`, `reviewsCount`)
 * - `notifications`: community & report notification creation, user timeline, unread count,
 *   creator status feed, ownership-scoped mark-as-read
 * - `reports`: inappropriate/copyright/spam/other report submission + admin notification fan-out
 *
 * Financial & Admin Boundaries:
 * - Paid-content review eligibility (`purchases`) remains a read-only PostgreSQL check in the route.
 * - `GET /api/community/user-dashboard` keeps `purchases` and `paymentHistory` read-only on PG.
 * - Admin report moderation (`GET/PATCH /api/admin/reports`) and broadcasts stay on PG (STEP 4).
 */

export interface CommunityRepoDeps {
  db?: Db;
  client?: MongoClient;
}

export interface CommentViewRecord {
  id: number;
  parentId: number | null;
  body: string;
  createdAt: Date;
  userId: number;
  userName: string;
  userRole: string;
}

export interface CommentCreatedRecord {
  id: number;
  contentId: number;
  userId: number;
  parentId: number | null;
  body: string;
  isHidden: boolean;
  createdAt: Date;
}

export interface ReviewViewRecord {
  id: number;
  rating: number;
  title: string | null;
  body: string;
  isVerifiedPurchase: boolean;
  createdAt: Date;
  userId: number;
  userName: string;
}

export interface ReviewSavedRecord {
  id: number;
  contentId: number;
  userId: number;
  rating: number;
  title: string | null;
  body: string;
  isVerifiedPurchase: boolean;
  isHidden: boolean;
  createdAt: Date;
}

export interface BookmarkListItemRecord {
  bookmarkId: number;
  bookmarkedAt: Date;
  contentId: number;
  title: string;
  slug: string;
  shortDescription: string;
  coverImageUrl: string | null;
  contentType: string;
  priceInr: string;
  isFree: boolean;
  viewsCount: number;
  likesCount: number;
  avgRating: string;
  publishedAt: Date | null;
  createdAt: Date;
  categoryName: string | null;
  creatorName: string;
  isLiked: boolean;
}

export interface FollowingCreatorRecord {
  creatorId: number;
  name: string;
  displayName: string | null;
  tagline: string | null;
  expertise: string | null;
  verified: boolean;
  followerCount: number;
  followedAt: Date;
}

export interface FollowerListItemRecord {
  id: number;
  followerId: number;
  followerName: string;
  createdAt: Date;
}

export interface NotificationRecord {
  id: number;
  userId: number;
  type: string;
  title: string;
  message: string;
  link: string | null;
  isRead: boolean;
  createdAt: Date;
}

export interface ReportRecord {
  id: number;
  reporterId: number;
  contentId: number;
  reportType: string;
  reason: string;
  details: string | null;
  copyrightProof: string | null;
  status: string;
  resolutionNote: string | null;
  reviewedBy: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContentSocialState {
  isBookmarked: boolean;
  isLiked: boolean;
  isFollowingCreator: boolean;
}

export function isMongoCommunityUnavailableError(err: unknown): boolean {
  return isMongoAuthUnavailableError(err);
}

function isDuplicateKeyError(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return code === 11000 || code === 11001;
}

function makeHttpError(httpStatus: number, message: string): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

async function resolveDb(deps?: CommunityRepoDeps): Promise<Db> {
  if (deps?.db) return deps.db;
  return getMongoDb();
}

async function runTx<T>(
  deps: CommunityRepoDeps | undefined,
  fn: (db: Db, session: ClientSession) => Promise<T>
): Promise<T> {
  if (deps?.client) {
    const db = await resolveDb(deps);
    return withMongoTransaction((session) => fn(db, session), { client: deps.client });
  }
  const db = await resolveDb(deps);
  return withMongoTransaction((session) => fn(db, session));
}

function ratingToHundredths(rating: number): number {
  return Math.max(0, Math.min(500, Math.round(rating * 100)));
}

// =====================================================================
// A. LIKES
// =====================================================================

export async function getUserLikedContentIdsMongo(
  userId: number | undefined | null,
  contentIds: number[],
  deps?: CommunityRepoDeps
): Promise<Set<number>> {
  if (!userId || !Array.isArray(contentIds) || contentIds.length === 0) {
    return new Set<number>();
  }
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const uniqueIds = Array.from(
    new Set(contentIds.map((v) => Number(v)).filter((id) => Number.isSafeInteger(id) && id > 0))
  );
  if (uniqueIds.length === 0) return new Set<number>();

  const db = await resolveDb(deps);
  const likesCol = getMongoCollection<LikeDoc>(MONGO_COLLECTIONS.likes, db);
  const docs = await likesCol
    .find(
      { userId: safeUserId, contentId: { $in: uniqueIds } },
      { projection: { _id: 0, contentId: 1, reaction: 1 } }
    )
    .toArray();

  return new Set(docs.filter((d) => d.reaction !== 'dislike').map((d) => d.contentId));
}

export async function attachUserLikeStateMongo<T extends { id: number }>(
  items: T[],
  userId?: number | null,
  deps?: CommunityRepoDeps
): Promise<Array<T & { isLiked: boolean }>> {
  if (!Array.isArray(items) || items.length === 0) return [];
  const likedSet = await getUserLikedContentIdsMongo(
    userId,
    items.map((i) => i.id),
    deps
  );
  return items.map((item) => ({ ...item, isLiked: likedSet.has(item.id) }));
}

export async function getUserContentReactionMongo(
  userId: number | undefined | null,
  contentId: number,
  deps?: CommunityRepoDeps
): Promise<'like' | 'dislike' | null> {
  if (!userId) return null;
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const db = await resolveDb(deps);
  const likesCol = getMongoCollection<LikeDoc>(MONGO_COLLECTIONS.likes, db);
  const doc = await likesCol.findOne(
    { userId: safeUserId, contentId: safeContentId },
    { projection: { _id: 0, id: 1, reaction: 1 } }
  );
  if (!doc) return null;
  return doc.reaction === 'dislike' ? 'dislike' : 'like';
}

export async function setContentReactionMongo(
  userId: number,
  contentId: number,
  targetReaction: 'like' | 'dislike',
  deps?: CommunityRepoDeps
): Promise<{
  found: boolean;
  reaction: 'like' | 'dislike' | null;
  liked: boolean;
  disliked: boolean;
  likesCount: number;
}> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  if (targetReaction !== 'like' && targetReaction !== 'dislike') {
    throw makeHttpError(400, 'Reaction must be either "like" or "dislike".');
  }

  return runTx(deps, async (db, session) => {
    const likesCol = getMongoCollection<LikeDoc>(MONGO_COLLECTIONS.likes, db);
    const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);

    const contentDoc = await contentsCol.findOne(
      { id: safeContentId },
      { session, projection: { _id: 0, id: 1, likesCount: 1, deletedAt: 1 } }
    );
    if (!contentDoc || contentDoc.deletedAt) {
      return { found: false, reaction: null, liked: false, disliked: false, likesCount: 0 };
    }

    const currentLikes = Math.max(0, Number(contentDoc.likesCount ?? 0));
    const existing = await likesCol.findOne(
      { userId: safeUserId, contentId: safeContentId },
      { session, projection: { _id: 0, id: 1, reaction: 1 } }
    );

    const existingReaction: 'like' | 'dislike' | null = existing
      ? existing.reaction === 'dislike'
        ? 'dislike'
        : 'like'
      : null;

    if (existing && existingReaction === targetReaction) {
      // Toggle off the active reaction
      await likesCol.deleteOne({ id: existing.id, userId: safeUserId }, { session });
      const nextCount = targetReaction === 'like' ? Math.max(0, currentLikes - 1) : currentLikes;
      if (nextCount !== currentLikes) {
        await contentsCol.updateOne(
          { id: safeContentId },
          { $set: { likesCount: nextCount } },
          { session }
        );
      }
      return { found: true, reaction: null, liked: false, disliked: false, likesCount: nextCount };
    }

    if (existing && existingReaction !== targetReaction) {
      // Switch mutually exclusively between like and dislike
      await likesCol.updateOne(
        { id: existing.id, userId: safeUserId },
        { $set: { reaction: targetReaction } },
        { session }
      );
      const nextCount =
        targetReaction === 'like' ? currentLikes + 1 : Math.max(0, currentLikes - 1);
      if (nextCount !== currentLikes) {
        await contentsCol.updateOne(
          { id: safeContentId },
          { $set: { likesCount: nextCount } },
          { session }
        );
      }
      return {
        found: true,
        reaction: targetReaction,
        liked: targetReaction === 'like',
        disliked: targetReaction === 'dislike',
        likesCount: nextCount,
      };
    }

    // Fresh reaction insert
    const id = await getNextSequenceId(MONGO_COLLECTIONS.likes, { db, session });
    try {
      await likesCol.insertOne(
        {
          id,
          userId: safeUserId,
          contentId: safeContentId,
          reaction: targetReaction,
          createdAt: new Date(),
        },
        { session }
      );
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        const raced = await likesCol.findOne(
          { userId: safeUserId, contentId: safeContentId },
          { session, projection: { _id: 0, reaction: 1 } }
        );
        const racedReaction: 'like' | 'dislike' = raced?.reaction === 'dislike' ? 'dislike' : 'like';
        return {
          found: true,
          reaction: racedReaction,
          liked: racedReaction === 'like',
          disliked: racedReaction === 'dislike',
          likesCount: currentLikes,
        };
      }
      throw err;
    }

    const nextCount = targetReaction === 'like' ? currentLikes + 1 : currentLikes;
    if (nextCount !== currentLikes) {
      await contentsCol.updateOne(
        { id: safeContentId },
        { $set: { likesCount: nextCount } },
        { session }
      );
    }
    return {
      found: true,
      reaction: targetReaction,
      liked: targetReaction === 'like',
      disliked: targetReaction === 'dislike',
      likesCount: nextCount,
    };
  });
}

export async function toggleLikeMongo(
  userId: number,
  contentId: number,
  deps?: CommunityRepoDeps
): Promise<{ found: boolean; liked: boolean; likesCount: number }> {
  const res = await setContentReactionMongo(userId, contentId, 'like', deps);
  return { found: res.found, liked: res.liked, likesCount: res.likesCount };
}

// =====================================================================
// B. BOOKMARKS
// =====================================================================

export async function toggleBookmarkMongo(
  userId: number,
  contentId: number,
  deps?: CommunityRepoDeps
): Promise<{ found: boolean; bookmarked: boolean }> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const db = await resolveDb(deps);
  const bookmarksCol = getMongoCollection<BookmarkDoc>(MONGO_COLLECTIONS.bookmarks, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);

  const deleted = await bookmarksCol.deleteOne({ userId: safeUserId, contentId: safeContentId });
  if (deleted.deletedCount > 0) {
    return { found: true, bookmarked: false };
  }

  const contentExists = await contentsCol.findOne(
    { id: safeContentId },
    { projection: { _id: 0, id: 1 } }
  );
  if (!contentExists) return { found: false, bookmarked: false };

  const id = await getNextSequenceId(MONGO_COLLECTIONS.bookmarks, { db });
  try {
    await bookmarksCol.insertOne({
      id,
      userId: safeUserId,
      contentId: safeContentId,
      createdAt: new Date(),
    });
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }
  return { found: true, bookmarked: true };
}

export async function listUserBookmarksMongo(
  userId: number,
  limit = 100,
  deps?: CommunityRepoDeps
): Promise<BookmarkListItemRecord[]> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
  const db = await resolveDb(deps);
  const bookmarksCol = getMongoCollection<BookmarkDoc>(MONGO_COLLECTIONS.bookmarks, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const catsCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);

  const bmDocs = await bookmarksCol
    .find(
      { userId: safeUserId },
      { projection: { _id: 0, id: 1, contentId: 1, createdAt: 1 } }
    )
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();

  if (bmDocs.length === 0) return [];

  const contentIds = bmDocs.map((b) => b.contentId);
  const contentDocs = await contentsCol
    .find(
      { id: { $in: contentIds } },
      {
        projection: {
          _id: 0,
          id: 1,
          creatorId: 1,
          categoryId: 1,
          title: 1,
          slug: 1,
          shortDescription: 1,
          coverImageUrl: 1,
          contentType: 1,
          pricePaise: 1,
          isFree: 1,
          viewsCount: 1,
          likesCount: 1,
          avgRatingHundredths: 1,
          publishedAt: 1,
          createdAt: 1,
        },
      }
    )
    .toArray();

  const contentMap = new Map(contentDocs.map((c) => [c.id, c]));
  const creatorIds = Array.from(new Set(contentDocs.map((c) => c.creatorId)));
  const categoryIds = Array.from(
    new Set(contentDocs.map((c) => c.categoryId).filter((v): v is number => typeof v === 'number' && v > 0))
  );

  const [userDocs, catDocs, likedSet] = await Promise.all([
    creatorIds.length > 0
      ? usersCol
          .find({ id: { $in: creatorIds } }, { projection: { _id: 0, id: 1, name: 1 } })
          .toArray()
      : Promise.resolve([]),
    categoryIds.length > 0
      ? catsCol
          .find({ id: { $in: categoryIds } }, { projection: { _id: 0, id: 1, name: 1 } })
          .toArray()
      : Promise.resolve([]),
    getUserLikedContentIdsMongo(safeUserId, contentIds, deps),
  ]);

  const userMap = new Map(userDocs.map((u) => [u.id, u.name]));
  const catMap = new Map(catDocs.map((c) => [c.id, c.name]));

  const out: BookmarkListItemRecord[] = [];
  for (const bm of bmDocs) {
    const c = contentMap.get(bm.contentId);
    if (!c) continue;
    const creatorName = userMap.get(c.creatorId);
    if (!creatorName) continue; // Mirrors PG INNER JOIN users
    out.push({
      bookmarkId: bm.id,
      bookmarkedAt: bm.createdAt,
      contentId: c.id,
      title: c.title,
      slug: c.slug,
      shortDescription: c.shortDescription || '',
      coverImageUrl: resolvePublicCoverUrl(c.id, c.coverImageUrl ?? null),
      contentType: c.contentType,
      priceInr: paiseToInrString(c.pricePaise ?? 0),
      isFree: Boolean(c.isFree),
      viewsCount: Number(c.viewsCount ?? 0),
      likesCount: Number(c.likesCount ?? 0),
      avgRating: hundredthsToRatingString(c.avgRatingHundredths ?? 0),
      publishedAt: c.publishedAt ?? null,
      createdAt: c.createdAt,
      categoryName: c.categoryId ? catMap.get(c.categoryId) ?? null : null,
      creatorName,
      isLiked: likedSet.has(c.id),
    });
  }
  return out;
}

// =====================================================================
// C. FOLLOWERS & FOLLOWING
// =====================================================================

export async function isUserFollowingCreatorMongo(
  followerId: number | undefined | null,
  creatorId: number,
  deps?: CommunityRepoDeps
): Promise<boolean> {
  if (!followerId) return false;
  const safeFollowerId = assertPositiveIntId(followerId, 'followerId');
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await resolveDb(deps);
  const followersCol = getMongoCollection<FollowerDoc>(MONGO_COLLECTIONS.followers, db);
  const found = await followersCol.findOne(
    { followerId: safeFollowerId, creatorId: safeCreatorId },
    { projection: { _id: 0, id: 1 } }
  );
  return Boolean(found);
}

export async function toggleFollowMongo(
  followerId: number,
  creatorId: number,
  followerName: string,
  deps?: CommunityRepoDeps
): Promise<{ found: boolean; following: boolean; followerCount: number; notified: boolean }> {
  const safeFollowerId = assertPositiveIntId(followerId, 'followerId');
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const safeName = assertSafeString(followerName || 'Someone', 'followerName').trim();

  if (safeFollowerId === safeCreatorId) {
    throw makeHttpError(400, 'You cannot follow your own profile.');
  }

  return runTx(deps, async (db, session) => {
    const followersCol = getMongoCollection<FollowerDoc>(MONGO_COLLECTIONS.followers, db);
    const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
    const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);

    const existing = await followersCol.findOne(
      { followerId: safeFollowerId, creatorId: safeCreatorId },
      { session, projection: { _id: 0, id: 1 } }
    );

    if (existing) {
      await followersCol.deleteOne({ id: existing.id, followerId: safeFollowerId }, { session });
      const cp = await creatorProfilesCol.findOne(
        { userId: safeCreatorId },
        { session, projection: { _id: 0, followerCount: 1 } }
      );
      const nextCount = Math.max(0, Number(cp?.followerCount ?? 0) - 1);
      if (cp) {
        await creatorProfilesCol.updateOne(
          { userId: safeCreatorId },
          { $set: { followerCount: nextCount } },
          { session }
        );
      }
      return { found: true, following: false, followerCount: nextCount, notified: false };
    }

    const creatorExists = await usersCol.findOne(
      { id: safeCreatorId },
      { session, projection: { _id: 0, id: 1 } }
    );
    if (!creatorExists) {
      return { found: false, following: false, followerCount: 0, notified: false };
    }

    const id = await getNextSequenceId(MONGO_COLLECTIONS.followers, { db, session });
    const cp = await creatorProfilesCol.findOne(
      { userId: safeCreatorId },
      { session, projection: { _id: 0, followerCount: 1 } }
    );
    let inserted = false;
    try {
      await followersCol.insertOne(
        {
          id,
          followerId: safeFollowerId,
          creatorId: safeCreatorId,
          createdAt: new Date(),
        },
        { session }
      );
      inserted = true;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }

    let nextCount = Number(cp?.followerCount ?? 0);
    if (inserted) {
      nextCount += 1;
      if (cp) {
        await creatorProfilesCol.updateOne(
          { userId: safeCreatorId },
          { $set: { followerCount: nextCount } },
          { session }
        );
      }
      await createNotificationMongo(
        {
          userId: safeCreatorId,
          type: 'new_follower',
          title: 'New follower',
          message: `${safeName} started following your publications.`,
          link: '#/creator',
        },
        { db, session }
      );
    }

    return { found: true, following: true, followerCount: nextCount, notified: inserted };
  });
}

export async function listFollowingCreatorsMongo(
  followerId: number,
  limit = 100,
  deps?: CommunityRepoDeps
): Promise<FollowingCreatorRecord[]> {
  const safeFollowerId = assertPositiveIntId(followerId, 'followerId');
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
  const db = await resolveDb(deps);
  const followersCol = getMongoCollection<FollowerDoc>(MONGO_COLLECTIONS.followers, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);

  const fDocs = await followersCol
    .find(
      { followerId: safeFollowerId },
      { projection: { _id: 0, creatorId: 1, createdAt: 1 } }
    )
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();

  if (fDocs.length === 0) return [];
  const creatorIds = fDocs.map((f) => f.creatorId);

  const [userDocs, cpDocs] = await Promise.all([
    usersCol
      .find({ id: { $in: creatorIds } }, { projection: { _id: 0, id: 1, name: 1 } })
      .toArray(),
    creatorProfilesCol
      .find(
        { userId: { $in: creatorIds } },
        {
          projection: {
            _id: 0,
            userId: 1,
            displayName: 1,
            tagline: 1,
            expertise: 1,
            verified: 1,
            followerCount: 1,
          },
        }
      )
      .toArray(),
  ]);

  const userMap = new Map(userDocs.map((u) => [u.id, u.name]));
  const cpMap = new Map(cpDocs.map((cp) => [cp.userId, cp]));

  const out: FollowingCreatorRecord[] = [];
  for (const f of fDocs) {
    const name = userMap.get(f.creatorId);
    if (!name) continue;
    const cp = cpMap.get(f.creatorId);
    out.push({
      creatorId: f.creatorId,
      name,
      displayName: cp?.displayName ?? null,
      tagline: cp?.tagline ?? null,
      expertise: cp?.expertise ?? null,
      verified: Boolean(cp?.verified),
      followerCount: Number(cp?.followerCount ?? 0),
      followedAt: f.createdAt,
    });
  }
  return out;
}

export async function listCreatorFollowersMongo(
  creatorId: number,
  limit = 6,
  deps?: CommunityRepoDeps
): Promise<FollowerListItemRecord[]> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 6)));
  const db = await resolveDb(deps);
  const followersCol = getMongoCollection<FollowerDoc>(MONGO_COLLECTIONS.followers, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);

  const fDocs = await followersCol
    .find(
      { creatorId: safeCreatorId },
      { projection: { _id: 0, id: 1, followerId: 1, createdAt: 1 } }
    )
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();

  if (fDocs.length === 0) return [];
  const followerIds = Array.from(new Set(fDocs.map((f) => f.followerId)));
  const userDocs = await usersCol
    .find({ id: { $in: followerIds } }, { projection: { _id: 0, id: 1, name: 1 } })
    .toArray();
  const userMap = new Map(userDocs.map((u) => [u.id, u.name]));

  const out: FollowerListItemRecord[] = [];
  for (const f of fDocs) {
    const name = userMap.get(f.followerId);
    if (!name) continue;
    out.push({
      id: f.id,
      followerId: f.followerId,
      followerName: name,
      createdAt: f.createdAt,
    });
  }
  return out;
}

// =====================================================================
// D. COMMENTS & REPLIES
// =====================================================================

export async function listContentCommentsMongo(
  contentId: number,
  options: { limit?: number; offset?: number } = {},
  deps?: CommunityRepoDeps
): Promise<CommentViewRecord[]> {
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(options.limit) || 200)));
  const safeOffset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const db = await resolveDb(deps);
  const commentsCol = getMongoCollection<CommentDoc>(MONGO_COLLECTIONS.comments, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);

  const docs = await commentsCol
    .find(
      { contentId: safeContentId, isHidden: false },
      {
        projection: {
          _id: 0,
          id: 1,
          parentId: 1,
          body: 1,
          createdAt: 1,
          userId: 1,
        },
      }
    )
    .sort({ createdAt: 1, id: 1 })
    .skip(safeOffset)
    .limit(safeLimit)
    .toArray();

  if (docs.length === 0) return [];
  const userIds = Array.from(new Set(docs.map((d) => d.userId)));
  const userDocs = await usersCol
    .find({ id: { $in: userIds } }, { projection: { _id: 0, id: 1, name: 1, role: 1 } })
    .toArray();
  const userMap = new Map(userDocs.map((u) => [u.id, u]));

  const out: CommentViewRecord[] = [];
  for (const d of docs) {
    const u = userMap.get(d.userId);
    if (!u) continue;
    out.push({
      id: d.id,
      parentId: d.parentId ?? null,
      body: d.body,
      createdAt: d.createdAt,
      userId: u.id,
      userName: u.name,
      userRole: u.role,
    });
  }
  return out;
}

export async function countVisibleCommentsMongo(
  contentId: number,
  deps?: CommunityRepoDeps
): Promise<number> {
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const db = await resolveDb(deps);
  const commentsCol = getMongoCollection<CommentDoc>(MONGO_COLLECTIONS.comments, db);
  return commentsCol.countDocuments({ contentId: safeContentId, isHidden: false });
}

export async function createCommentMongo(
  params: {
    contentId: number;
    userId: number;
    userName: string;
    userRole: string;
    body: string;
    parentId?: number | null;
  },
  deps?: CommunityRepoDeps
): Promise<CommentCreatedRecord> {
  const safeContentId = assertPositiveIntId(params.contentId, 'contentId');
  const safeUserId = assertPositiveIntId(params.userId, 'userId');
  const body = assertSafeString(params.body, 'body').trim();
  const parentId = params.parentId ? assertPositiveIntId(params.parentId, 'parentId') : null;

  if (body.length < 2 || body.length > 2000) {
    throw makeHttpError(400, 'Comment must be between 2 and 2000 characters.');
  }

  const db = await resolveDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const commentsCol = getMongoCollection<CommentDoc>(MONGO_COLLECTIONS.comments, db);

  const content = await contentsCol.findOne(
    { id: safeContentId },
    {
      projection: {
        _id: 0,
        id: 1,
        creatorId: 1,
        title: 1,
        slug: 1,
        visibility: 1,
        allowComments: 1,
        deletedAt: 1,
      },
    }
  );
  if (!content || content.deletedAt) {
    throw makeHttpError(404, 'Publication not found.');
  }
  if (content.visibility === 'private' && content.creatorId !== safeUserId && params.userRole !== 'admin') {
    throw makeHttpError(404, 'Publication not found.');
  }
  if (content.allowComments === false) {
    throw makeHttpError(403, 'Comments are disabled by the creator for this publication.');
  }

  let parentDoc: Pick<CommentDoc, 'id' | 'userId' | 'contentId'> | null = null;
  if (parentId !== null) {
    parentDoc = await commentsCol.findOne(
      { id: parentId, contentId: safeContentId },
      { projection: { _id: 0, id: 1, userId: 1, contentId: 1 } }
    );
    if (!parentDoc) {
      throw makeHttpError(404, 'Parent comment not found.');
    }
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.comments, { db });
  const now = new Date();
  const created: CommentDoc = {
    id,
    contentId: safeContentId,
    userId: safeUserId,
    parentId,
    body,
    isHidden: false,
    createdAt: now,
  };
  await commentsCol.insertOne(created);

  if (content.creatorId !== safeUserId) {
    await createNotificationMongo(
      {
        userId: content.creatorId,
        type: 'new_comment',
        title: 'New comment on your publication',
        message: `${params.userName} commented on "${content.title}".`,
        link: `#/content/${content.slug}`,
      },
      { db }
    );
  }
  if (parentDoc && parentDoc.userId !== safeUserId) {
    await createNotificationMongo(
      {
        userId: parentDoc.userId,
        type: 'comment_reply',
        title: 'New reply to your comment',
        message: `${params.userName} replied to your comment on "${content.title}".`,
        link: `#/content/${content.slug}`,
      },
      { db }
    );
  }

  return {
    id: created.id,
    contentId: created.contentId,
    userId: created.userId,
    parentId: created.parentId,
    body: created.body,
    isHidden: created.isHidden,
    createdAt: created.createdAt,
  };
}

export async function updateCommentMongo(
  params: { commentId: number; userId: number; userRole: string; body: string },
  deps?: CommunityRepoDeps
): Promise<CommentCreatedRecord> {
  const safeCommentId = assertPositiveIntId(params.commentId, 'commentId');
  const safeUserId = assertPositiveIntId(params.userId, 'userId');
  const body = assertSafeString(params.body, 'body').trim();
  if (body.length < 2 || body.length > 2000) {
    throw makeHttpError(400, 'Comment must be between 2 and 2000 characters.');
  }

  const db = await resolveDb(deps);
  const commentsCol = getMongoCollection<CommentDoc>(MONGO_COLLECTIONS.comments, db);
  const existing = await commentsCol.findOne(
    { id: safeCommentId },
    { projection: { _id: 0 } }
  );
  if (!existing) throw makeHttpError(404, 'Comment not found.');
  if (existing.userId !== safeUserId && params.userRole !== 'admin') {
    throw makeHttpError(403, 'You can only edit your own comments.');
  }

  await commentsCol.updateOne({ id: safeCommentId }, { $set: { body } });
  return {
    id: existing.id,
    contentId: existing.contentId,
    userId: existing.userId,
    parentId: existing.parentId ?? null,
    body,
    isHidden: Boolean(existing.isHidden),
    createdAt: existing.createdAt,
  };
}

export async function deleteCommentMongo(
  params: { commentId: number; userId: number; userRole: string },
  deps?: CommunityRepoDeps
): Promise<{ deleted: true; commentId: number }> {
  const safeCommentId = assertPositiveIntId(params.commentId, 'commentId');
  const safeUserId = assertPositiveIntId(params.userId, 'userId');

  return runTx(deps, async (db, session) => {
    const commentsCol = getMongoCollection<CommentDoc>(MONGO_COLLECTIONS.comments, db);
    const existing = await commentsCol.findOne(
      { id: safeCommentId },
      { session, projection: { _id: 0, id: 1, userId: 1 } }
    );
    if (!existing) throw makeHttpError(404, 'Comment not found.');
    if (existing.userId !== safeUserId && params.userRole !== 'admin') {
      throw makeHttpError(403, 'You can only delete your own comments.');
    }

    await applyCommentDeleteCascades(safeCommentId, { db, session });
    await commentsCol.deleteOne({ id: safeCommentId }, { session });
    return { deleted: true as const, commentId: safeCommentId };
  });
}

// =====================================================================
// E. REVIEWS & RATINGS
// =====================================================================

export async function listContentReviewsMongo(
  contentId: number,
  options: { limit?: number; offset?: number } = {},
  deps?: CommunityRepoDeps
): Promise<ReviewViewRecord[]> {
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(options.limit) || 100)));
  const safeOffset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const db = await resolveDb(deps);
  const reviewsCol = getMongoCollection<ReviewDoc>(MONGO_COLLECTIONS.reviews, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);

  const docs = await reviewsCol
    .find(
      { contentId: safeContentId, isHidden: false },
      {
        projection: {
          _id: 0,
          id: 1,
          rating: 1,
          title: 1,
          body: 1,
          isVerifiedPurchase: 1,
          createdAt: 1,
          userId: 1,
        },
      }
    )
    .sort({ createdAt: -1, id: -1 })
    .skip(safeOffset)
    .limit(safeLimit)
    .toArray();

  if (docs.length === 0) return [];
  const userIds = Array.from(new Set(docs.map((d) => d.userId)));
  const userDocs = await usersCol
    .find({ id: { $in: userIds } }, { projection: { _id: 0, id: 1, name: 1 } })
    .toArray();
  const userMap = new Map(userDocs.map((u) => [u.id, u.name]));

  const out: ReviewViewRecord[] = [];
  for (const d of docs) {
    const name = userMap.get(d.userId);
    if (!name) continue;
    out.push({
      id: d.id,
      rating: d.rating,
      title: d.title ?? null,
      body: d.body,
      isVerifiedPurchase: Boolean(d.isVerifiedPurchase),
      createdAt: d.createdAt,
      userId: d.userId,
      userName: name,
    });
  }
  return out;
}

export async function recomputeContentRatingMongo(
  contentId: number,
  options: { db: Db; session?: ClientSession }
): Promise<{ avgRating: string; reviewsCount: number }> {
  const reviewsCol = getMongoCollection<ReviewDoc>(MONGO_COLLECTIONS.reviews, options.db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, options.db);
  const sessionOpt = options.session ? { session: options.session } : undefined;

  const visible = await reviewsCol
    .find(
      { contentId, isHidden: false },
      { ...sessionOpt, projection: { _id: 0, rating: 1 } }
    )
    .toArray();

  const totalCount = visible.length;
  const avg =
    totalCount > 0
      ? visible.reduce((sum, r) => sum + Number(r.rating || 0), 0) / totalCount
      : 0;
  const avgStr = avg.toFixed(2);
  await contentsCol.updateOne(
    { id: contentId },
    {
      $set: {
        avgRatingHundredths: ratingToHundredths(avg),
        reviewsCount: totalCount,
      },
    },
    sessionOpt
  );
  return { avgRating: avgStr, reviewsCount: totalCount };
}

export async function getContentMetaForReviewEligibilityMongo(
  contentId: number,
  deps?: CommunityRepoDeps
): Promise<{
  id: number;
  creatorId: number;
  visibility: string;
  isFree: boolean;
  allowReviews: boolean;
  deletedAt: Date | null;
} | null> {
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const db = await resolveDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const doc = await contentsCol.findOne(
    { id: safeContentId },
    {
      projection: {
        _id: 0,
        id: 1,
        creatorId: 1,
        visibility: 1,
        isFree: 1,
        allowReviews: 1,
        deletedAt: 1,
      },
    }
  );
  if (!doc) return null;
  return {
    id: doc.id,
    creatorId: doc.creatorId,
    visibility: doc.visibility,
    isFree: Boolean(doc.isFree),
    allowReviews: doc.allowReviews !== false,
    deletedAt: doc.deletedAt ?? null,
  };
}

export async function upsertReviewMongo(
  params: {
    contentId: number;
    userId: number;
    userName: string;
    rating: number;
    title?: string | null;
    body: string;
    isVerifiedPurchase: boolean;
  },
  deps?: CommunityRepoDeps
): Promise<{ review: ReviewSavedRecord; avgRating: string; reviewsCount: number }> {
  const safeContentId = assertPositiveIntId(params.contentId, 'contentId');
  const safeUserId = assertPositiveIntId(params.userId, 'userId');
  const rating = Number(params.rating);
  const title = params.title ? assertSafeString(params.title, 'title').trim().slice(0, 120) : '';
  const body = assertSafeString(params.body, 'body').trim();

  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw makeHttpError(400, 'Rating must be between 1 and 5 stars.');
  }
  if (body.length < 6 || body.length > 2000) {
    throw makeHttpError(400, 'Review text must be between 6 and 2000 characters.');
  }

  return runTx(deps, async (db, session) => {
    const reviewsCol = getMongoCollection<ReviewDoc>(MONGO_COLLECTIONS.reviews, db);
    const existing = await reviewsCol.findOne(
      { userId: safeUserId, contentId: safeContentId },
      { session, projection: { _id: 0 } }
    );

    let saved: ReviewDoc;
    if (existing) {
      await reviewsCol.updateOne(
        { id: existing.id },
        {
          $set: {
            rating,
            title: title || null,
            body,
            isVerifiedPurchase: Boolean(params.isVerifiedPurchase),
          },
        },
        { session }
      );
      saved = {
        ...existing,
        rating,
        title: title || null,
        body,
        isVerifiedPurchase: Boolean(params.isVerifiedPurchase),
      };
    } else {
      const id = await getNextSequenceId(MONGO_COLLECTIONS.reviews, { db, session });
      saved = {
        id,
        contentId: safeContentId,
        userId: safeUserId,
        rating,
        title: title || null,
        body,
        isVerifiedPurchase: Boolean(params.isVerifiedPurchase),
        isHidden: false,
        createdAt: new Date(),
      };
      try {
        await reviewsCol.insertOne(saved, { session });
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          const raced = await reviewsCol.findOne(
            { userId: safeUserId, contentId: safeContentId },
            { session, projection: { _id: 0 } }
          );
          if (!raced) throw err;
          await reviewsCol.updateOne(
            { id: raced.id },
            {
              $set: {
                rating,
                title: title || null,
                body,
                isVerifiedPurchase: Boolean(params.isVerifiedPurchase),
              },
            },
            { session }
          );
          saved = {
            ...raced,
            rating,
            title: title || null,
            body,
            isVerifiedPurchase: Boolean(params.isVerifiedPurchase),
          };
        } else {
          throw err;
        }
      }
    }

    const agg = await recomputeContentRatingMongo(safeContentId, { db, session });
    return {
      review: {
        id: saved.id,
        contentId: saved.contentId,
        userId: saved.userId,
        rating: saved.rating,
        title: saved.title ?? null,
        body: saved.body,
        isVerifiedPurchase: Boolean(saved.isVerifiedPurchase),
        isHidden: Boolean(saved.isHidden),
        createdAt: saved.createdAt,
      },
      avgRating: agg.avgRating,
      reviewsCount: agg.reviewsCount,
    };
  });
}

export async function deleteReviewMongo(
  params: { reviewId: number; userId: number; userRole: string },
  deps?: CommunityRepoDeps
): Promise<{ deleted: true; avgRating: string; reviewsCount: number }> {
  const safeReviewId = assertPositiveIntId(params.reviewId, 'reviewId');
  const safeUserId = assertPositiveIntId(params.userId, 'userId');

  return runTx(deps, async (db, session) => {
    const reviewsCol = getMongoCollection<ReviewDoc>(MONGO_COLLECTIONS.reviews, db);
    const existing = await reviewsCol.findOne(
      { id: safeReviewId },
      { session, projection: { _id: 0, id: 1, userId: 1, contentId: 1 } }
    );
    if (!existing) throw makeHttpError(404, 'Review not found.');
    if (existing.userId !== safeUserId && params.userRole !== 'admin') {
      throw makeHttpError(403, 'You can only delete your own reviews.');
    }

    await reviewsCol.deleteOne({ id: safeReviewId }, { session });
    const agg = await recomputeContentRatingMongo(existing.contentId, { db, session });
    return { deleted: true as const, avgRating: agg.avgRating, reviewsCount: agg.reviewsCount };
  });
}

// =====================================================================
// F. NOTIFICATIONS
// =====================================================================

export async function createNotificationMongo(
  params: {
    userId: number;
    type: string;
    title: string;
    message: string;
    link?: string | null;
  },
  options: { db?: Db; session?: ClientSession } = {}
): Promise<NotificationRecord> {
  const safeUserId = assertPositiveIntId(params.userId, 'userId');
  const db = options.db ?? (await getMongoDb());
  const col = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.notifications, {
    db,
    session: options.session,
  });
  const doc: NotificationDoc = {
    id,
    userId: safeUserId,
    type: assertSafeString(params.type, 'type').trim(),
    title: assertSafeString(params.title, 'title').trim(),
    message: assertSafeString(params.message, 'message').trim(),
    link: params.link ?? null,
    isRead: false,
    createdAt: new Date(),
  };
  await col.insertOne(doc, options.session ? { session: options.session } : undefined);
  return { ...doc };
}

export async function listUserNotificationsMongo(
  userId: number,
  options: { limit?: number; types?: string[] } = {},
  deps?: CommunityRepoDeps
): Promise<NotificationRecord[]> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeLimit = Math.min(100, Math.max(1, Math.floor(Number(options.limit) || 50)));
  const db = await resolveDb(deps);
  const col = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);

  const filter: Record<string, unknown> = { userId: safeUserId };
  if (Array.isArray(options.types) && options.types.length > 0) {
    filter.type = { $in: options.types };
  }

  const docs = await col
    .find(filter, { projection: { _id: 0 } })
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();

  return docs.map((d) => ({
    id: d.id,
    userId: d.userId,
    type: d.type,
    title: d.title,
    message: d.message,
    link: d.link ?? null,
    isRead: Boolean(d.isRead),
    createdAt: d.createdAt,
  }));
}

export async function countUnreadNotificationsMongo(
  userId: number,
  deps?: CommunityRepoDeps
): Promise<number> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const db = await resolveDb(deps);
  const col = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
  return col.countDocuments({ userId: safeUserId, isRead: false });
}

export async function markNotificationsReadMongo(
  userId: number,
  notificationId?: number | null,
  deps?: CommunityRepoDeps
): Promise<{ modifiedCount: number }> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const db = await resolveDb(deps);
  const col = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);

  if (notificationId) {
    const safeNotifId = assertPositiveIntId(notificationId, 'notificationId');
    const res = await col.updateOne(
      { id: safeNotifId, userId: safeUserId },
      { $set: { isRead: true } }
    );
    return { modifiedCount: res.modifiedCount };
  }

  const res = await col.updateMany(
    { userId: safeUserId, isRead: false },
    { $set: { isRead: true } }
  );
  return { modifiedCount: res.modifiedCount };
}

// =====================================================================
// G. REPORTS
// =====================================================================

export async function createReportMongo(
  params: {
    reporterId: number;
    contentId: number;
    reportType: 'inappropriate' | 'copyright' | 'spam' | 'other';
    reason: string;
    details?: string | null;
    copyrightProof?: string | null;
  },
  deps?: CommunityRepoDeps
): Promise<ReportRecord> {
  const safeReporterId = assertPositiveIntId(params.reporterId, 'reporterId');
  const safeContentId = assertPositiveIntId(params.contentId, 'contentId');
  const reason = assertSafeString(params.reason, 'reason').trim();
  if (reason.length < 4) {
    throw makeHttpError(400, 'Please provide a clear reason for this report.');
  }

  const db = await resolveDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const reportsCol = getMongoCollection<ReportDoc>(MONGO_COLLECTIONS.reports, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);

  const content = await contentsCol.findOne(
    { id: safeContentId },
    { projection: { _id: 0, id: 1, title: 1 } }
  );
  if (!content) throw makeHttpError(404, 'Publication not found.');

  const existingActive = await reportsCol.findOne(
    {
      reporterId: safeReporterId,
      contentId: safeContentId,
      status: { $in: ['open', 'reviewing'] },
    },
    { projection: { _id: 0, id: 1, status: 1 } }
  );
  if (existingActive) {
    throw makeHttpError(
      409,
      'You already have an active report for this content. Our team is reviewing it.'
    );
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.reports, { db });
  const now = new Date();
  const doc: ReportDoc = {
    id,
    reporterId: safeReporterId,
    contentId: safeContentId,
    reportType: params.reportType,
    reason,
    details: params.details ? params.details.trim() : null,
    copyrightProof: params.copyrightProof ? params.copyrightProof.trim() : null,
    status: 'open',
    resolutionNote: null,
    reviewedBy: null,
    createdAt: now,
    updatedAt: now,
  };
  await reportsCol.insertOne(doc);

  const admins = await usersCol
    .find({ role: 'admin' }, { projection: { _id: 0, id: 1 } })
    .toArray();

  for (const admin of admins) {
    await createNotificationMongo(
      {
        userId: admin.id,
        type: params.reportType === 'copyright' ? 'copyright_report' : 'content_report',
        title:
          params.reportType === 'copyright'
            ? 'New copyright takedown complaint'
            : 'New content report submitted',
        message: `"${content.title}" was reported for: ${reason}`,
        link: '#/admin/reports',
      },
      { db }
    );
  }

  return { ...doc };
}

// =====================================================================
// H. COMBINED SOCIAL STATE (for A–E Integration: Content Detail, Cards)
// =====================================================================

export async function getContentSocialStateMongo(
  userId: number | undefined | null,
  contentId: number,
  creatorId: number,
  deps?: CommunityRepoDeps
): Promise<ContentSocialState> {
  if (!userId) {
    return { isBookmarked: false, isLiked: false, isFollowingCreator: false };
  }
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await resolveDb(deps);

  const bookmarksCol = getMongoCollection<BookmarkDoc>(MONGO_COLLECTIONS.bookmarks, db);
  const likesCol = getMongoCollection<LikeDoc>(MONGO_COLLECTIONS.likes, db);
  const followersCol = getMongoCollection<FollowerDoc>(MONGO_COLLECTIONS.followers, db);

  const [bm, lk, fl] = await Promise.all([
    bookmarksCol.findOne(
      { userId: safeUserId, contentId: safeContentId },
      { projection: { _id: 0, id: 1 } }
    ),
    likesCol.findOne(
      { userId: safeUserId, contentId: safeContentId },
      { projection: { _id: 0, id: 1, reaction: 1 } }
    ),
    followersCol.findOne(
      { followerId: safeUserId, creatorId: safeCreatorId },
      { projection: { _id: 0, id: 1 } }
    ),
  ]);

  return {
    isBookmarked: Boolean(bm),
    isLiked: Boolean(lk && lk.reaction !== 'dislike'),
    isFollowingCreator: Boolean(fl),
  };
}

// =====================================================================
// I. ADMIN MODERATION & BROADCASTS (STEP 4 — Sub-Phase 4F)
// =====================================================================

export interface AdminReportRawRecord {
  id: number;
  reporterId: number;
  contentId: number;
  reportType: string;
  reason: string;
  details: string | null;
  copyrightProof: string | null;
  status: string;
  resolutionNote: string | null;
  createdAt: Date;
}

export async function listAdminReportsRawMongo(
  deps?: CommunityRepoDeps
): Promise<AdminReportRawRecord[]> {
  const db = await resolveDb(deps);
  const col = getMongoCollection<ReportDoc>(MONGO_COLLECTIONS.reports, db);
  const docs = await col.find({}).sort({ createdAt: -1 }).toArray();
  return docs.map((d) => ({
    id: d.id,
    reporterId: d.reporterId,
    contentId: d.contentId,
    reportType: d.reportType,
    reason: d.reason,
    details: d.details ?? null,
    copyrightProof: d.copyrightProof ?? null,
    status: d.status,
    resolutionNote: d.resolutionNote ?? null,
    createdAt: d.createdAt,
  }));
}

export async function resolveAdminReportMongo(
  params: {
    reportId: number;
    status: 'open' | 'reviewing' | 'resolved' | 'dismissed';
    resolutionNote: string | null;
    reviewedBy: number;
    removeContent: boolean;
    contentAligned?: boolean;
  },
  deps?: CommunityRepoDeps
): Promise<{
  report: ReportDoc;
  removedContent: { id: number; creatorId: number; title: string } | null;
}> {
  const safeId = assertPositiveIntId(params.reportId, 'reportId');
  const safeReviewer = assertPositiveIntId(params.reviewedBy, 'reviewedBy');
  const db = await resolveDb(deps);
  const reportsCol = getMongoCollection<ReportDoc>(MONGO_COLLECTIONS.reports, db);

  const existing = await reportsCol.findOne({ id: safeId });
  if (!existing) {
    throw makeHttpError(404, 'Report not found.');
  }

  const now = new Date();
  const updated = await reportsCol.findOneAndUpdate(
    { id: safeId },
    {
      $set: {
        status: params.status,
        resolutionNote: params.resolutionNote || null,
        reviewedBy: safeReviewer,
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );
  if (!updated) {
    throw makeHttpError(404, 'Report not found.');
  }

  let removedContent: { id: number; creatorId: number; title: string } | null = null;
  if (params.removeContent && params.contentAligned !== false) {
    const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
    const contentDoc = await contentsCol.findOneAndUpdate(
      { id: existing.contentId },
      {
        $set: {
          status: 'removed',
          rejectionReason:
            params.resolutionNote || `Removed following ${existing.reportType} complaint #${safeId}`,
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );
    if (contentDoc) {
      removedContent = {
        id: contentDoc.id,
        creatorId: contentDoc.creatorId,
        title: contentDoc.title,
      };
      await createNotificationMongo(
        {
          userId: contentDoc.creatorId,
          type: 'content_takedown',
          title: 'Content removed following policy/copyright review',
          message: `"${contentDoc.title}" was taken down. Note: ${params.resolutionNote || existing.reason}`,
          link: '#/creator',
        },
        { db }
      );
    }
  }

  return { report: updated, removedContent };
}

export async function broadcastNotificationsMongo(
  params: {
    recipientIds: number[];
    title: string;
    message: string;
    type?: string;
    link?: string;
  },
  deps?: CommunityRepoDeps
): Promise<{ sentCount: number }> {
  const uniqueIds = Array.from(
    new Set(params.recipientIds.filter((id) => Number.isInteger(id) && id > 0))
  );
  if (uniqueIds.length === 0) return { sentCount: 0 };

  const db = await resolveDb(deps);
  const type = params.type || 'admin_announcement';
  const link = params.link || '#/dashboard/notifications';

  for (const userId of uniqueIds) {
    await createNotificationMongo(
      {
        userId,
        type,
        title: params.title,
        message: params.message,
        link,
      },
      { db }
    );
  }
  return { sentCount: uniqueIds.length };
}

