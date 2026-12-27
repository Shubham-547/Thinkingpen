import type { Db, MongoClient } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { getNextSequenceId } from '../counters.ts';
import {
  paiseToInrString,
  type CategoryDoc,
  type ContentDoc,
  type ContentEmbeddingDoc,
  type ContentTagDoc,
  type CreatorContentHistoryDoc,
  type RecommendationEventDoc,
  type SubjectDoc,
  type UserDoc,
  type UserProfileDoc,
  type UserSearchHistoryDoc,
  type VideoWatchProgressDoc,
} from '../types.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import { isMongoAuthUnavailableError } from './auth.ts';
import { hundredthsToRatingString } from './catalog.ts';
import { getOrCompute } from '../../../lib/cache.ts';
import { LruCache } from '../../../lib/dsa.ts';
import {
  normalizeEduQuery,
  stemEduToken,
  tokenizeEdu,
} from '../../../lib/embeddings.ts';
import {
  buildCatalogIndexBundleFromItems,
  buildIndexedCatalogItem,
  classifyDraftTypeGroup,
  executeCreatorDraftSmartSearch,
  executeCreatorPendingSmartSearch,
  executeSmartSearchWithBundle,
  executeSmartSuggestionsWithBundle,
  precomputeSuggestionsMeta,
  type CatalogIndexBundle,
  type CreatorDraftSearchParams,
  type CreatorPendingSearchParams,
  type IndexedCatalogItem,
  type SearchParams,
  type SearchSuggestionsMeta,
  type UserPersonalizationSignals,
} from '../../../lib/search-engine.ts';

/**
 * MongoDB Search Repository (STEP 3 — Sub-Phase E)
 *
 * Scope:
 * - Smart Search catalog bundle loader (approved, non-deleted, non-private)
 * - Autocomplete suggestions loader (popular queries + taxonomy)
 * - Personalization signal loader (user_profiles, user_search_history, video_watch_progress)
 * - Search history CRUD (create, list, click tracking, single delete, clear all)
 * - Search preferences update (user_profiles.personalizationEnabled)
 * - Creator-isolated Draft & Pending smart search loaders + moderation history lookup
 *
 * Reuses the existing pure in-memory ranking, fuzzy matching, Hinglish expansion,
 * semantic scoring, filtering, and DTO serialization helpers from src/lib/search-engine.ts
 * so MongoDB mode preserves 100% behavioral parity with PostgreSQL mode.
 *
 * Boundaries:
 * - No dual-writes; no silent fallback to PostgreSQL on outage.
 * - Community likes are not yet migrated; search routes return `isLiked: false`.
 * - Recommendation/watch-progress write routes stay on PostgreSQL.
 */

export interface SearchRepoDeps {
  db?: Db;
  client?: MongoClient;
}

export interface SearchHistoryEntryRecord {
  id: number;
  query: string;
  resultsCount: number;
  clickedContentId: number | null;
  createdAt: Date;
}

export interface SearchHistoryResponse {
  personalizationEnabled: boolean;
  history: SearchHistoryEntryRecord[];
}

export interface PendingHistoryRecord {
  contentId: number;
  action: string;
  details: Record<string, unknown> | null;
  createdAt: Date;
}

const MONGO_CATALOG_INDEX_CACHE_KEY = 'catalog:mongo:search_index_v2';
const MONGO_SUGGESTIONS_META_CACHE_KEY = 'search:mongo:suggestions_meta_v2';

const mongoUserSignalsLru = new LruCache<number, UserPersonalizationSignals>(500, 20_000);

export function invalidateMongoUserSignalsCache(userId?: number): void {
  if (userId) {
    mongoUserSignalsLru.delete(userId);
  } else {
    mongoUserSignalsLru.clear();
  }
}

export function isMongoSearchUnavailableError(err: unknown): boolean {
  return isMongoAuthUnavailableError(err);
}

async function resolveDb(deps?: SearchRepoDeps): Promise<Db> {
  if (deps?.db) return deps.db;
  return getMongoDb();
}

function emptySignals(): UserPersonalizationSignals {
  return {
    personalizationEnabled: false,
    preferredLanguage: null,
    recentQueries: [],
    interestTokens: new Set(),
    watchedContentIds: new Set(),
    completedContentIds: new Set(),
  };
}

function mapContentDocToSearchRow(
  doc: ContentDoc,
  creator: { id: number; name: string; avatarUrl: string | null } | undefined,
  category: { name: string; slug: string } | undefined,
  subject: { name: string; slug: string } | undefined
) {
  const trimmedAuthor = doc.authorName ? doc.authorName.trim() : '';
  const creatorName = trimmedAuthor || creator?.name || 'Educator';
  return {
    id: doc.id,
    title: doc.title,
    slug: doc.slug,
    authorName: doc.authorName ?? null,
    publisherName: doc.publisherName ?? null,
    shortDescription: doc.shortDescription || '',
    coverImageUrl: doc.coverImageUrl ?? null,
    contentType: doc.contentType,
    language: doc.language || 'English',
    priceInr: paiseToInrString(doc.pricePaise ?? 0),
    isFree: Boolean(doc.isFree),
    isFeatured: Boolean(doc.isFeatured),
    visibility: doc.visibility || 'public',
    viewsCount: Number(doc.viewsCount ?? 0),
    likesCount: Number(doc.likesCount ?? 0),
    purchasesCount: Number(doc.purchasesCount ?? 0),
    avgRating: hundredthsToRatingString(doc.avgRatingHundredths ?? 0),
    reviewsCount: Number(doc.reviewsCount ?? 0),
    readingTimeMins: Number(doc.readingTimeMins ?? 0),
    publishedAt: doc.publishedAt ?? null,
    createdAt: doc.createdAt,
    categoryId: doc.categoryId ?? null,
    categoryName: category?.name ?? null,
    categorySlug: category?.slug ?? null,
    subjectId: doc.subjectId ?? null,
    subjectName: subject?.name ?? null,
    subjectSlug: subject?.slug ?? null,
    creatorId: creator?.id ?? doc.creatorId,
    creatorName,
    creatorAvatar: creator?.avatarUrl ?? null,
    classLevel: doc.classLevel ?? null,
    chapter: doc.chapter ?? null,
    topic: doc.topic ?? null,
    chapterOrder: doc.chapterOrder ?? null,
    durationSeconds: doc.durationSeconds ?? null,
    studyLabel: doc.studyLabel ?? null,
  };
}

async function batchLoadContentJoinMaps(
  db: Db,
  docs: ContentDoc[],
  options: { includeCtr?: boolean } = {}
): Promise<{
  usersMap: Map<number, { id: number; name: string; avatarUrl: string | null }>;
  catsMap: Map<number, { name: string; slug: string }>;
  subjsMap: Map<number, { name: string; slug: string }>;
  tagsMap: Map<number, string[]>;
  embedMap: Map<number, { embeddingModel: string; vectorJson: unknown; fallbackVectorJson: unknown }>;
  ctrMap: Map<number, number>;
}> {
  const usersMap = new Map<number, { id: number; name: string; avatarUrl: string | null }>();
  const catsMap = new Map<number, { name: string; slug: string }>();
  const subjsMap = new Map<number, { name: string; slug: string }>();
  const tagsMap = new Map<number, string[]>();
  const embedMap = new Map<number, { embeddingModel: string; vectorJson: unknown; fallbackVectorJson: unknown }>();
  const ctrMap = new Map<number, number>();

  if (docs.length === 0) {
    return { usersMap, catsMap, subjsMap, tagsMap, embedMap, ctrMap };
  }

  const contentIds = docs.map((d) => d.id);
  const creatorIds = Array.from(new Set(docs.map((d) => d.creatorId)));
  const categoryIds = Array.from(
    new Set(docs.map((d) => d.categoryId).filter((v): v is number => typeof v === 'number' && v > 0))
  );
  const subjectIds = Array.from(
    new Set(docs.map((d) => d.subjectId).filter((v): v is number => typeof v === 'number' && v > 0))
  );

  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const catsCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);
  const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, db);
  const embedsCol = getMongoCollection<ContentEmbeddingDoc>(MONGO_COLLECTIONS.contentEmbeddings, db);
  const recEventsCol = getMongoCollection<RecommendationEventDoc>(MONGO_COLLECTIONS.recommendationEvents, db);

  const [userDocs, catDocs, subjDocs, tagDocs, embedDocs, ctrDocs] = await Promise.all([
    usersCol
      .find(
        { id: { $in: creatorIds } },
        { projection: { _id: 0, id: 1, name: 1, avatarUrl: 1 } }
      )
      .toArray(),
    categoryIds.length > 0
      ? catsCol
          .find(
            { id: { $in: categoryIds } },
            { projection: { _id: 0, id: 1, name: 1, slug: 1 } }
          )
          .toArray()
      : Promise.resolve([]),
    subjectIds.length > 0
      ? subjsCol
          .find(
            { id: { $in: subjectIds } },
            { projection: { _id: 0, id: 1, name: 1, slug: 1 } }
          )
          .toArray()
      : Promise.resolve([]),
    tagsCol
      .find(
        { contentId: { $in: contentIds } },
        { projection: { _id: 0, contentId: 1, tag: 1 } }
      )
      .toArray(),
    embedsCol
      .find(
        { contentId: { $in: contentIds } },
        { projection: { _id: 0, contentId: 1, embeddingModel: 1, vectorJson: 1, fallbackVectorJson: 1 } }
      )
      .toArray(),
    options.includeCtr
      ? recEventsCol
          .aggregate<{ _id: number; impressions: number; clicks: number }>([
            { $match: { targetContentId: { $in: contentIds } } },
            {
              $group: {
                _id: '$targetContentId',
                impressions: {
                  $sum: { $cond: [{ $eq: ['$eventType', 'impression'] }, 1, 0] },
                },
                clicks: {
                  $sum: { $cond: [{ $eq: ['$eventType', 'click'] }, 1, 0] },
                },
              },
            },
          ])
          .toArray()
      : Promise.resolve([]),
  ]);

  for (const u of userDocs) {
    usersMap.set(u.id, { id: u.id, name: u.name, avatarUrl: u.avatarUrl ?? null });
  }
  for (const c of catDocs) {
    catsMap.set(c.id, { name: c.name, slug: c.slug });
  }
  for (const s of subjDocs) {
    subjsMap.set(s.id, { name: s.name, slug: s.slug });
  }
  for (const t of tagDocs) {
    const list = tagsMap.get(t.contentId) || [];
    list.push(t.tag);
    tagsMap.set(t.contentId, list);
  }
  for (const e of embedDocs) {
    embedMap.set(e.contentId, {
      embeddingModel: e.embeddingModel,
      vectorJson: e.vectorJson,
      fallbackVectorJson: e.fallbackVectorJson,
    });
  }
  for (const c of ctrDocs) {
    const imp = Number(c.impressions || 0);
    const clk = Number(c.clicks || 0);
    if (imp >= 3) {
      ctrMap.set(Number(c._id), Math.min(1, clk / imp));
    }
  }

  return { usersMap, catsMap, subjsMap, tagsMap, embedMap, ctrMap };
}

/**
 * Loads the public smart-search catalog index bundle from MongoDB.
 * Matches PG WHERE: status = 'approved' AND deletedAt IS NULL AND visibility != 'private'
 * AND innerJoin(users) (items whose creator record is missing are excluded).
 */
export async function loadPublicSearchCatalogBundleMongo(
  deps?: SearchRepoDeps
): Promise<CatalogIndexBundle> {
  const db = await resolveDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);

  const docs = await contentsCol
    .find(
      {
        status: 'approved',
        deletedAt: null,
        visibility: { $ne: 'private' },
      },
      {
        projection: {
          _id: 0,
          id: 1,
          creatorId: 1,
          title: 1,
          slug: 1,
          authorName: 1,
          publisherName: 1,
          shortDescription: 1,
          coverImageUrl: 1,
          contentType: 1,
          language: 1,
          pricePaise: 1,
          isFree: 1,
          isFeatured: 1,
          visibility: 1,
          viewsCount: 1,
          likesCount: 1,
          purchasesCount: 1,
          avgRatingHundredths: 1,
          reviewsCount: 1,
          readingTimeMins: 1,
          publishedAt: 1,
          createdAt: 1,
          categoryId: 1,
          subjectId: 1,
          classLevel: 1,
          chapter: 1,
          topic: 1,
          chapterOrder: 1,
          durationSeconds: 1,
          studyLabel: 1,
        },
      }
    )
    .toArray();

  if (docs.length === 0) {
    return buildCatalogIndexBundleFromItems([]);
  }

  const { usersMap, catsMap, subjsMap, tagsMap, embedMap, ctrMap } =
    await batchLoadContentJoinMaps(db, docs, { includeCtr: true });

  const items: IndexedCatalogItem[] = [];
  for (const doc of docs) {
    const creator = usersMap.get(doc.creatorId);
    if (!creator) continue; // Mirrors PG INNER JOIN users
    const row = mapContentDocToSearchRow(
      doc,
      creator,
      doc.categoryId ? catsMap.get(doc.categoryId) : undefined,
      doc.subjectId ? subjsMap.get(doc.subjectId) : undefined
    );
    items.push(
      buildIndexedCatalogItem(
        row,
        tagsMap.get(doc.id) || [],
        embedMap.get(doc.id),
        ctrMap.get(doc.id) || 0
      )
    );
  }

  return buildCatalogIndexBundleFromItems(items);
}

async function getCachedMongoCatalogBundle(deps?: SearchRepoDeps): Promise<CatalogIndexBundle> {
  // When injectable test deps are passed, bypass shared module cache for test isolation.
  if (deps?.db) {
    return loadPublicSearchCatalogBundleMongo(deps);
  }
  return getOrCompute(MONGO_CATALOG_INDEX_CACHE_KEY, 45_000, () =>
    loadPublicSearchCatalogBundleMongo()
  );
}

export async function loadSuggestionsMetaMongo(
  deps?: SearchRepoDeps
): Promise<SearchSuggestionsMeta> {
  const db = await resolveDb(deps);
  const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);
  const catsCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);

  const [popularAgg, catDocs, subjDocs] = await Promise.all([
    historyCol
      .aggregate<{ _id: string; cnt: number }>([
        { $group: { _id: '$query', cnt: { $sum: 1 } } },
        { $sort: { cnt: -1 } },
        { $limit: 8 },
      ])
      .toArray(),
    catsCol
      .find({}, { projection: { _id: 0, id: 1, name: 1, slug: 1 } })
      .toArray(),
    subjsCol
      .find({}, { projection: { _id: 0, name: 1, slug: 1, categoryId: 1 } })
      .toArray(),
  ]);

  const popularHistoryRows = popularAgg
    .filter((r) => typeof r._id === 'string' && r._id.length > 0)
    .map((r) => ({ query: r._id, cnt: Number(r.cnt || 0) }));

  return precomputeSuggestionsMeta(popularHistoryRows, catDocs, subjDocs);
}

async function getCachedMongoSuggestionsMeta(deps?: SearchRepoDeps): Promise<SearchSuggestionsMeta> {
  if (deps?.db) {
    return loadSuggestionsMetaMongo(deps);
  }
  return getOrCompute(MONGO_SUGGESTIONS_META_CACHE_KEY, 45_000, () =>
    loadSuggestionsMetaMongo()
  );
}

/**
 * Loads personalization signals for a specific user from MongoDB.
 * Cached per-user in LRU (20s TTL) only when using the default live DB.
 */
export async function getUserPersonalizationSignalsMongo(
  userId?: number,
  deps?: SearchRepoDeps
): Promise<UserPersonalizationSignals> {
  if (!userId) return emptySignals();
  const safeUserId = assertPositiveIntId(userId, 'userId');

  if (!deps?.db) {
    const cached = mongoUserSignalsLru.get(safeUserId);
    if (cached) return cached;
  }

  const db = await resolveDb(deps);
  const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);
  const progressCol = getMongoCollection<VideoWatchProgressDoc>(MONGO_COLLECTIONS.videoWatchProgress, db);

  const [profileDoc, historyDocs, progressDocs] = await Promise.all([
    profilesCol.findOne(
      { userId: safeUserId },
      { projection: { _id: 0, personalizationEnabled: 1, languagePreference: 1 } }
    ),
    historyCol
      .find(
        { userId: safeUserId },
        { projection: { _id: 0, query: 1, normalizedQuery: 1, createdAt: 1 } }
      )
      .sort({ createdAt: -1 })
      .limit(12)
      .toArray(),
    progressCol
      .find(
        { userId: safeUserId },
        { projection: { _id: 0, contentId: 1, completed: 1, updatedAt: 1 } }
      )
      .sort({ updatedAt: -1 })
      .limit(25)
      .toArray(),
  ]);

  const enabled = profileDoc?.personalizationEnabled !== false;
  const interestTokens = new Set<string>();
  const recentQueries: string[] = [];

  if (enabled) {
    const seenQ = new Set<string>();
    for (const h of historyDocs) {
      if (!seenQ.has(h.query.toLowerCase())) {
        seenQ.add(h.query.toLowerCase());
        recentQueries.push(h.query);
      }
      for (const tok of tokenizeEdu(h.normalizedQuery, true)) {
        interestTokens.add(stemEduToken(tok));
      }
    }
  }

  const result: UserPersonalizationSignals = {
    personalizationEnabled: enabled,
    preferredLanguage: profileDoc?.languagePreference || null,
    recentQueries: recentQueries.slice(0, 6),
    interestTokens,
    watchedContentIds: new Set(progressDocs.map((p) => p.contentId)),
    completedContentIds: new Set(progressDocs.filter((p) => p.completed).map((p) => p.contentId)),
  };

  if (!deps?.db) {
    mongoUserSignalsLru.set(safeUserId, result);
  }
  return result;
}

/**
 * MongoDB Smart Search entry point (mirrors `runSmartSearch` in src/lib/search-engine.ts).
 */
export async function runSmartSearchMongo(
  params: SearchParams,
  userId?: number,
  deps?: SearchRepoDeps
) {
  const [bundle, userSignals] = await Promise.all([
    getCachedMongoCatalogBundle(deps),
    getUserPersonalizationSignalsMongo(userId, deps),
  ]);
  return executeSmartSearchWithBundle(bundle, userSignals, params, userId);
}

/**
 * MongoDB Smart Autocomplete Suggestions entry point (mirrors `getSmartSuggestions`).
 */
export async function getSmartSuggestionsMongo(
  rawQ: string,
  userId?: number,
  deps?: SearchRepoDeps
) {
  const safeQ = assertSafeString(rawQ ?? '', 'q');
  const [bundle, userSignals, suggestionsMeta] = await Promise.all([
    getCachedMongoCatalogBundle(deps),
    getUserPersonalizationSignalsMongo(userId, deps),
    getCachedMongoSuggestionsMeta(deps),
  ]);
  return executeSmartSuggestionsWithBundle(bundle, userSignals, suggestionsMeta, safeQ, userId);
}

/**
 * Retrieves a user's recent search history & personalization flag directly from MongoDB.
 * Never cached across requests/users.
 */
export async function getSearchHistoryMongo(
  userId: number,
  limit = 20,
  deps?: SearchRepoDeps
): Promise<SearchHistoryResponse> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));
  const db = await resolveDb(deps);

  const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);

  const [profileDoc, rows] = await Promise.all([
    profilesCol.findOne(
      { userId: safeUserId },
      { projection: { _id: 0, personalizationEnabled: 1 } }
    ),
    historyCol
      .find(
        { userId: safeUserId },
        {
          projection: {
            _id: 0,
            id: 1,
            query: 1,
            resultsCount: 1,
            clickedContentId: 1,
            createdAt: 1,
          },
        }
      )
      .sort({ createdAt: -1 })
      .limit(safeLimit)
      .toArray(),
  ]);

  return {
    personalizationEnabled: profileDoc?.personalizationEnabled !== false,
    history: rows.map((r) => ({
      id: r.id,
      query: r.query,
      resultsCount: Number(r.resultsCount ?? 0),
      clickedContentId: r.clickedContentId ?? null,
      createdAt: r.createdAt,
    })),
  };
}

/**
 * Logs a search history entry in MongoDB if personalization is enabled for the user.
 */
export async function logSearchHistoryEntryMongo(
  params: {
    userId?: number;
    query: string;
    filters?: Record<string, string>;
    resultsCount: number;
  },
  deps?: SearchRepoDeps
): Promise<number | null> {
  if (!params.userId) return null;
  const safeUserId = assertPositiveIntId(params.userId, 'userId');
  const clean = assertSafeString(params.query ?? '', 'query').trim().slice(0, 160);
  if (clean.length < 2) return null;

  try {
    const db = await resolveDb(deps);
    const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
    const profileDoc = await profilesCol.findOne(
      { userId: safeUserId },
      { projection: { _id: 0, personalizationEnabled: 1 } }
    );

    if (profileDoc && profileDoc.personalizationEnabled === false) {
      return null;
    }

    const id = await getNextSequenceId(MONGO_COLLECTIONS.userSearchHistory, { db });
    const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);
    const normalizedQuery = normalizeEduQuery(clean);
    const safeFilters: Record<string, string> = {};
    if (params.filters && typeof params.filters === 'object') {
      for (const [k, v] of Object.entries(params.filters)) {
        if (typeof v === 'string' && v.length > 0 && v !== 'all') {
          safeFilters[k] = v.slice(0, 120);
        }
      }
    }

    await historyCol.insertOne({
      id,
      userId: safeUserId,
      query: clean,
      normalizedQuery,
      filtersJson: safeFilters,
      resultsCount: Math.max(0, Math.floor(Number(params.resultsCount) || 0)),
      clickedContentId: null,
      createdAt: new Date(),
    });

    if (!deps?.db) {
      mongoUserSignalsLru.delete(safeUserId);
    }
    return id;
  } catch (err) {
    if (isMongoSearchUnavailableError(err)) {
      throw err;
    }
    return null;
  }
}

/**
 * Ownership-scoped click tracking update on a user's search history entry.
 */
export async function recordSearchHistoryClickMongo(
  userId: number,
  historyId: number,
  contentId: number,
  deps?: SearchRepoDeps
): Promise<{ matchedCount: number }> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeHistoryId = assertPositiveIntId(historyId, 'historyId');
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const db = await resolveDb(deps);
  const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);

  const res = await historyCol.updateOne(
    { id: safeHistoryId, userId: safeUserId },
    { $set: { clickedContentId: safeContentId } }
  );
  return { matchedCount: res.matchedCount };
}

/**
 * Ownership-scoped single search history entry deletion.
 */
export async function deleteSearchHistoryEntryMongo(
  userId: number,
  entryId: number,
  deps?: SearchRepoDeps
): Promise<{ deletedCount: number }> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const safeEntryId = assertPositiveIntId(entryId, 'entryId');
  const db = await resolveDb(deps);
  const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);

  const res = await historyCol.deleteOne({ id: safeEntryId, userId: safeUserId });
  if (!deps?.db) {
    mongoUserSignalsLru.delete(safeUserId);
  }
  return { deletedCount: res.deletedCount };
}

/**
 * Clears all search history entries belonging exclusively to `userId`.
 */
export async function clearSearchHistoryMongo(
  userId: number,
  deps?: SearchRepoDeps
): Promise<{ deletedCount: number }> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const db = await resolveDb(deps);
  const historyCol = getMongoCollection<UserSearchHistoryDoc>(MONGO_COLLECTIONS.userSearchHistory, db);

  const res = await historyCol.deleteMany({ userId: safeUserId });
  if (!deps?.db) {
    mongoUserSignalsLru.delete(safeUserId);
  }
  return { deletedCount: res.deletedCount };
}

/**
 * Updates `user_profiles.personalizationEnabled` atomically, creating a default profile
 * document with a sequence ID if one does not yet exist.
 */
export async function updateSearchPreferencesMongo(
  userId: number,
  personalizationEnabled: boolean,
  deps?: SearchRepoDeps
): Promise<{ personalizationEnabled: boolean }> {
  const safeUserId = assertPositiveIntId(userId, 'userId');
  const enabled = Boolean(personalizationEnabled);
  const db = await resolveDb(deps);
  const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const now = new Date();

  const existing = await profilesCol.findOne(
    { userId: safeUserId },
    { projection: { _id: 0, id: 1 } }
  );

  if (existing) {
    await profilesCol.updateOne(
      { userId: safeUserId },
      { $set: { personalizationEnabled: enabled, updatedAt: now } }
    );
  } else {
    const newId = await getNextSequenceId(MONGO_COLLECTIONS.userProfiles, { db });
    await profilesCol.updateOne(
      { userId: safeUserId },
      {
        $set: { personalizationEnabled: enabled, updatedAt: now },
        $setOnInsert: {
          id: newId,
          userId: safeUserId,
          username: null,
          bio: null,
          institution: null,
          phoneNumber: null,
          countryCode: '+91',
          addressLine: null,
          city: null,
          state: null,
          country: null,
          occupationRole: null,
          gender: null,
          dateOfBirth: null,
          profileCompleted: false,
          languagePreference: 'English',
          websiteUrl: null,
          socialLinks: null,
        },
      },
      { upsert: true }
    );
  }

  if (!deps?.db) {
    mongoUserSignalsLru.delete(safeUserId);
  }
  return { personalizationEnabled: enabled };
}

/**
 * Creator-isolated MongoDB Smart Search for Draft Content (mirrors `runCreatorDraftSmartSearch`).
 */
export async function runCreatorDraftSmartSearchMongo(
  params: CreatorDraftSearchParams,
  deps?: SearchRepoDeps
) {
  const safeCreatorId = assertPositiveIntId(params.creatorId, 'creatorId');
  const db = await resolveDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);

  const docs = await contentsCol
    .find(
      {
        creatorId: safeCreatorId,
        status: 'draft',
        deletedAt: null,
      },
      {
        projection: {
          _id: 0,
          id: 1,
          creatorId: 1,
          title: 1,
          slug: 1,
          authorName: 1,
          publisherName: 1,
          shortDescription: 1,
          coverImageUrl: 1,
          contentType: 1,
          language: 1,
          pricePaise: 1,
          isFree: 1,
          isFeatured: 1,
          visibility: 1,
          viewsCount: 1,
          likesCount: 1,
          purchasesCount: 1,
          avgRatingHundredths: 1,
          reviewsCount: 1,
          readingTimeMins: 1,
          publishedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          categoryId: 1,
          subjectId: 1,
          classLevel: 1,
          chapter: 1,
          topic: 1,
          chapterOrder: 1,
          durationSeconds: 1,
          studyLabel: 1,
          wizardStep: 1,
        },
      }
    )
    .toArray();

  const { usersMap, catsMap, subjsMap, tagsMap, embedMap } = await batchLoadContentJoinMaps(
    db,
    docs,
    { includeCtr: false }
  );

  const counts = { all: 0, articles: 0, videos: 0, pdfs: 0 };
  const catMap = new Map<number, string>();
  const subjMap = new Map<number, string>();
  const updatedAtMap = new Map<number, Date>();
  const wizardStepMap = new Map<number, number>();
  const indexedDrafts: IndexedCatalogItem[] = [];

  for (const doc of docs) {
    const creator = usersMap.get(doc.creatorId);
    if (!creator) continue; // Mirrors PG INNER JOIN users
    const category = doc.categoryId ? catsMap.get(doc.categoryId) : undefined;
    const subject = doc.subjectId ? subjsMap.get(doc.subjectId) : undefined;

    counts.all += 1;
    counts[classifyDraftTypeGroup(doc.contentType)] += 1;
    if (doc.categoryId && category) catMap.set(doc.categoryId, category.name);
    if (doc.subjectId && subject) subjMap.set(doc.subjectId, subject.name);
    updatedAtMap.set(doc.id, doc.updatedAt);
    wizardStepMap.set(doc.id, Number(doc.wizardStep || 1));

    const row = mapContentDocToSearchRow(doc, creator, category, subject);
    indexedDrafts.push(
      buildIndexedCatalogItem(row, tagsMap.get(doc.id) || [], embedMap.get(doc.id), 0)
    );
  }

  return executeCreatorDraftSmartSearch(
    indexedDrafts,
    { counts, catMap, subjMap, updatedAtMap, wizardStepMap },
    params
  );
}

/**
 * Creator-isolated MongoDB Smart Search for Pending & Changes-Requested Submissions
 * (mirrors `runCreatorPendingSmartSearch`).
 */
export async function runCreatorPendingSmartSearchMongo(
  params: CreatorPendingSearchParams,
  deps?: SearchRepoDeps
) {
  const safeCreatorId = assertPositiveIntId(params.creatorId, 'creatorId');
  const db = await resolveDb(deps);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);

  const docs = await contentsCol
    .find(
      {
        creatorId: safeCreatorId,
        status: { $in: ['pending', 'changes_requested'] },
        deletedAt: null,
      },
      {
        projection: {
          _id: 0,
          id: 1,
          creatorId: 1,
          title: 1,
          slug: 1,
          authorName: 1,
          publisherName: 1,
          shortDescription: 1,
          coverImageUrl: 1,
          contentType: 1,
          language: 1,
          pricePaise: 1,
          isFree: 1,
          isFeatured: 1,
          visibility: 1,
          viewsCount: 1,
          likesCount: 1,
          purchasesCount: 1,
          avgRatingHundredths: 1,
          reviewsCount: 1,
          readingTimeMins: 1,
          publishedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          status: 1,
          rejectionReason: 1,
          categoryId: 1,
          subjectId: 1,
          classLevel: 1,
          chapter: 1,
          topic: 1,
          chapterOrder: 1,
          durationSeconds: 1,
          studyLabel: 1,
        },
      }
    )
    .toArray();

  const { usersMap, catsMap, subjsMap, tagsMap, embedMap } = await batchLoadContentJoinMaps(
    db,
    docs,
    { includeCtr: false }
  );

  const counts = { all: 0, underReview: 0, changesRequested: 0 };
  const catMap = new Map<number, string>();
  const subjMap = new Map<number, string>();
  const typeSet = new Set<string>();
  const rowMetaMap = new Map<
    number,
    { status: string; rejectionReason: string | null; updatedAt: Date }
  >();
  const indexedItems: IndexedCatalogItem[] = [];

  for (const doc of docs) {
    const creator = usersMap.get(doc.creatorId);
    if (!creator) continue; // Mirrors PG INNER JOIN users
    const category = doc.categoryId ? catsMap.get(doc.categoryId) : undefined;
    const subject = doc.subjectId ? subjsMap.get(doc.subjectId) : undefined;

    counts.all += 1;
    if (doc.status === 'changes_requested') counts.changesRequested += 1;
    else counts.underReview += 1;
    if (doc.categoryId && category) catMap.set(doc.categoryId, category.name);
    if (doc.subjectId && subject) subjMap.set(doc.subjectId, subject.name);
    if (doc.contentType) typeSet.add(doc.contentType);
    rowMetaMap.set(doc.id, {
      status: doc.status,
      rejectionReason: doc.rejectionReason ?? null,
      updatedAt: doc.updatedAt,
    });

    const row = mapContentDocToSearchRow(doc, creator, category, subject);
    indexedItems.push(
      buildIndexedCatalogItem(row, tagsMap.get(doc.id) || [], embedMap.get(doc.id), 0)
    );
  }

  return executeCreatorPendingSmartSearch(
    indexedItems,
    { counts, catMap, subjMap, typeSet, rowMetaMap },
    params
  );
}

/**
 * Loads creator-scoped moderation history rows from MongoDB `creator_content_history`
 * so `GET /api/creator/pending` in MongoDB search mode has zero PostgreSQL reads.
 */
export async function loadCreatorPendingHistoryMongo(
  creatorId: number,
  contentIds: number[],
  deps?: SearchRepoDeps
): Promise<PendingHistoryRecord[]> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const safeIds = contentIds
    .map((v) => Number(v))
    .filter((v) => Number.isSafeInteger(v) && v > 0);
  if (safeIds.length === 0) return [];

  const db = await resolveDb(deps);
  const histCol = getMongoCollection<CreatorContentHistoryDoc>(
    MONGO_COLLECTIONS.creatorContentHistory,
    db
  );

  const docs = await histCol
    .find(
      {
        creatorId: safeCreatorId,
        contentId: { $in: safeIds },
      },
      { projection: { _id: 0, contentId: 1, action: 1, details: 1, createdAt: 1 } }
    )
    .sort({ createdAt: -1 })
    .toArray();

  const out: PendingHistoryRecord[] = [];
  for (const d of docs) {
    if (typeof d.contentId === 'number') {
      out.push({
        contentId: d.contentId,
        action: d.action,
        details: d.details ?? null,
        createdAt: d.createdAt,
      });
    }
  }
  return out;
}
