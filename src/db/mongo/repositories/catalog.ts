import type { Db, Document, MongoClient } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { applyCategoryDeleteCascades, applySubjectDeleteCascades } from '../cascades.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import {
  inrToPaise,
  paiseToInrString,
  type CategoryDoc,
  type ContentDoc,
  type CreatorProfileDoc,
  type SubjectDoc,
  type UserDoc,
} from '../types.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import { isMongoAuthUnavailableError } from './auth.ts';

/**
 * MongoDB Catalog Repository (STEP 3 — Sub-Phase C)
 *
 * Scope:
 * - Categories, subjects, and category-subject relationships
 * - Homepage catalog metadata & aggregate statistics
 * - Public catalog content feed (filtering, sorting, keyset cursor pagination)
 * - Public creator directory & creator detail pages
 * - Transactional category/subject deletion cascade helpers
 *
 * Cross-Module Compatibility Boundaries:
 * - `admin_settings` (Admin module): defaults to `default_commission_rate: '10'`
 *   without querying PostgreSQL.
 * - `likes` & `followers` (Community module): route returns `isLiked: false` /
 *   `isFollowing: false` in MongoDB mode without querying PostgreSQL.
 * - Search engine (`runSmartSearch`, `logSearchHistoryEntry`, YouTube discovery)
 *   and `GET /api/catalog/contents/:slugOrId` remain on PostgreSQL until
 *   their respective migration phases.
 */

export interface CatalogRepoDeps {
  db?: Db;
  client?: MongoClient;
}

export interface CategoryRecord {
  id: number;
  name: string;
  slug: string;
  description: string | null;
  displayOrder: number;
  isFeatured: boolean;
  createdAt: Date;
}

export interface SubjectRecord {
  id: number;
  categoryId: number;
  name: string;
  slug: string;
  description: string | null;
  createdAt: Date;
}

export interface CategoryWithSubjectsRecord extends CategoryRecord {
  contentCount: number;
  subjects: SubjectRecord[];
}

export interface CategoryWithCountRecord extends CategoryRecord {
  contentCount: number;
}

export interface CatalogFeedItemRecord {
  id: number;
  title: string;
  slug: string;
  authorName: string | null;
  publisherName: string | null;
  shortDescription: string;
  coverImageUrl: string | null;
  contentType: string;
  language: string;
  priceInr: string;
  isFree: boolean;
  isFeatured: boolean;
  viewsCount: number;
  likesCount: number;
  purchasesCount: number;
  avgRating: string;
  reviewsCount: number;
  readingTimeMins: number;
  classLevel: string | null;
  chapter: string | null;
  topic: string | null;
  chapterOrder: number | null;
  durationSeconds: number | null;
  studyLabel: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  categoryId: number | null;
  categoryName: string | null;
  categorySlug: string | null;
  subjectName: string | null;
  creatorId: number;
  creatorName: string;
  creatorAvatar?: string | null;
}

export interface CatalogHomePayload {
  settings: Record<string, string>;
  categories: CategoryWithCountRecord[];
  trending: CatalogFeedItemRecord[];
  stats: {
    publishedWorks: number;
    activeCreators: number;
    registeredMembers: number;
    defaultCommissionRate: number;
  };
}

export interface CatalogFeedCursor {
  v: string | number | null;
  id: number;
}

export type CatalogSortMode = 'latest' | 'popular' | 'highest_rated' | 'price_asc' | 'price_desc';

export interface ListCatalogContentsParams {
  category?: string;
  subject?: string;
  contentType?: string;
  language?: string;
  pricing?: string;
  sort?: string;
  limit?: number;
  cursor?: CatalogFeedCursor | null;
  includeTotal?: boolean;
  isAuthenticated?: boolean;
}

export interface ListCatalogContentsResult {
  items: CatalogFeedItemRecord[];
  total: number | null;
  limit: number;
  nextCursor: string | null;
  hasMore: boolean;
}

export interface CreatorDirectoryItemRecord {
  id: number;
  name: string;
  bio: string | null;
  avatarUrl: string | null;
  displayName: string;
  tagline: string | null;
  expertise: string | null;
  verified: boolean;
  followerCount: number;
  totalSales: number;
  publishedCount: number;
}

export interface CreatorDetailRecord {
  id: number;
  publicUid: string | null;
  name: string;
  bio: string | null;
  avatarUrl: string | null;
  createdAt: Date;
  displayName: string | null;
  tagline: string | null;
  expertise: string | null;
  verified: boolean | null;
  followerCount: number | null;
  totalSales: number | null;
}

export interface CreatorWorkItemRecord {
  id: number;
  title: string;
  slug: string;
  authorName: string | null;
  publisherName: string | null;
  shortDescription: string;
  coverImageUrl: string | null;
  contentType: string;
  language: string;
  priceInr: string;
  isFree: boolean;
  viewsCount: number;
  likesCount: number;
  avgRating: string;
  reviewsCount: number;
  readingTimeMins: number;
  publishedAt: Date | null;
  createdAt: Date;
  categoryName: string | null;
}

export interface CreatorDetailResult {
  creator: CreatorDetailRecord;
  works: CreatorWorkItemRecord[];
}

export const CATALOG_CONTENT_TYPE_ALIAS_MAP: Readonly<Record<string, readonly string[]>> = {
  Notes: ['Notes', 'Educational Notes', 'Study Material'],
  'Educational Notes': ['Educational Notes', 'Notes'],
  'PDF / Documents': ['PDF / Documents', 'PDF Document'],
  'PDF Document': ['PDF Document', 'PDF / Documents'],
  Articles: ['Articles', 'Article'],
  Article: ['Article', 'Articles'],
  'E-books': ['E-books', 'E-book'],
  'E-book': ['E-book', 'E-books'],
  'Video Lectures': [
    'Video Lectures',
    'Video Lecture',
    'YouTube Video',
    'YouTube Playlist',
    'Recorded Class',
  ],
  'Video Lecture': ['Video Lecture', 'Video Lectures'],
  'Online Tutorials': ['Online Tutorials', 'Online Course', 'Tutorial'],
  'Research Papers': ['Research Papers', 'Research Paper'],
  'Research Paper': ['Research Paper', 'Research Papers'],
  Poems: ['Poems', 'Poem'],
  Poem: ['Poem', 'Poems'],
  Stories: ['Stories', 'Story'],
  Story: ['Story', 'Stories'],
};

const POEMS_AND_STORIES_TYPES = ['Poems', 'Poem', 'Stories', 'Story'] as const;
const STUDY_MATERIALS_TYPES = [
  'Notes',
  'Educational Notes',
  'Study Material',
  'PDF / Documents',
  'PDF Document',
  'E-books',
  'E-book',
  'Online Tutorials',
  'Online Course',
  'Tutorial',
  'Research Papers',
  'Research Paper',
] as const;

export function isMongoCatalogUnavailableError(err: unknown): boolean {
  return isMongoAuthUnavailableError(err);
}

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 11000);
}

function createCatalogHttpError(message: string, httpStatus: number): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

export function hundredthsToRatingString(hundredths: number | null | undefined): string {
  const num = Number(hundredths ?? 0);
  if (!Number.isFinite(num)) return '0.00';
  return (Math.round(num) / 100).toFixed(2);
}

export function ratingValueToHundredths(raw: string | number): number | null {
  const num = typeof raw === 'string' ? Number(raw.trim()) : raw;
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

function encodeCatalogCursor(v: string | number | Date | null | undefined, id: number): string {
  const norm = v instanceof Date ? v.toISOString() : v ?? null;
  return Buffer.from(JSON.stringify({ v: norm, id })).toString('base64url');
}

export function mapCategoryDoc(doc: CategoryDoc): CategoryRecord {
  return {
    id: doc.id,
    name: doc.name,
    slug: doc.slug,
    description: doc.description ?? null,
    displayOrder: Number(doc.displayOrder ?? 0),
    isFeatured: Boolean(doc.isFeatured),
    createdAt: doc.createdAt,
  };
}

export function mapSubjectDoc(doc: SubjectDoc): SubjectRecord {
  return {
    id: doc.id,
    categoryId: doc.categoryId,
    name: doc.name,
    slug: doc.slug,
    description: doc.description ?? null,
    createdAt: doc.createdAt,
  };
}

function resolveContentTypesFilter(contentType: string): string[] {
  if (contentType === 'PoemsAndStories') return [...POEMS_AND_STORIES_TYPES];
  if (contentType === 'StudyMaterials') return [...STUDY_MATERIALS_TYPES];
  const mapped = CATALOG_CONTENT_TYPE_ALIAS_MAP[contentType];
  return mapped ? [...mapped] : [contentType];
}

function sortSubjectsOtherLast(subjectsList: SubjectRecord[]): SubjectRecord[] {
  return [...subjectsList].sort((a, b) => {
    const aOther = a.name.toLowerCase() === 'other' ? 1 : 0;
    const bOther = b.name.toLowerCase() === 'other' ? 1 : 0;
    if (aOther !== bOther) return aOther - bOther;
    return a.id - b.id;
  });
}

function resolveCatalogSort(rawSort?: string): CatalogSortMode {
  switch (rawSort) {
    case 'popular':
      return 'popular';
    case 'highest_rated':
      return 'highest_rated';
    case 'price_asc':
      return 'price_asc';
    case 'price_desc':
      return 'price_desc';
    default:
      return 'latest';
  }
}

function buildSlugOrIdFilter(slugOrId: string | number): Document {
  if (typeof slugOrId === 'number') {
    return { id: assertPositiveIntId(slugOrId, 'id') };
  }
  const trimmed = assertSafeString(slugOrId, 'slugOrId').trim();
  if (!trimmed) {
    throw createCatalogHttpError('Identifier is required.', 400);
  }
  if (/^\d+$/.test(trimmed)) {
    return { id: assertPositiveIntId(trimmed, 'id') };
  }
  return { slug: trimmed };
}

function mapAggregatedContentItem(row: Document, includeCreatorAvatar = false): CatalogFeedItemRecord {
  const pricePaise = Number(row.pricePaise ?? 0);
  const avgRatingHundredths = Number(row.avgRatingHundredths ?? 0);
  const authorName = typeof row.authorName === 'string' ? row.authorName : null;
  const userName = typeof row.creatorUserName === 'string' ? row.creatorUserName : '';
  const creatorName = (authorName || '').trim() || userName;

  const mapped: CatalogFeedItemRecord = {
    id: Number(row.id),
    title: String(row.title ?? ''),
    slug: String(row.slug ?? ''),
    authorName,
    publisherName: row.publisherName ?? null,
    shortDescription: String(row.shortDescription ?? ''),
    coverImageUrl: row.coverImageUrl ?? null,
    contentType: String(row.contentType ?? ''),
    language: String(row.language ?? 'English'),
    priceInr: paiseToInrString(pricePaise),
    isFree: Boolean(row.isFree),
    isFeatured: Boolean(row.isFeatured),
    viewsCount: Number(row.viewsCount ?? 0),
    likesCount: Number(row.likesCount ?? 0),
    purchasesCount: Number(row.purchasesCount ?? 0),
    avgRating: hundredthsToRatingString(avgRatingHundredths),
    reviewsCount: Number(row.reviewsCount ?? 0),
    readingTimeMins: Number(row.readingTimeMins ?? 0),
    classLevel: row.classLevel ?? null,
    chapter: row.chapter ?? null,
    topic: row.topic ?? null,
    chapterOrder: row.chapterOrder ?? null,
    durationSeconds: row.durationSeconds ?? null,
    studyLabel: row.studyLabel ?? null,
    publishedAt: row.publishedAt instanceof Date ? row.publishedAt : row.publishedAt ?? null,
    createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    categoryId: row.categoryId ?? null,
    categoryName: row.categoryName ?? null,
    categorySlug: row.categorySlug ?? null,
    subjectName: row.subjectName ?? null,
    creatorId: Number(row.creatorId),
    creatorName,
  };

  if (includeCreatorAvatar) {
    mapped.creatorAvatar = row.creatorAvatar ?? null;
  }

  return mapped;
}

/**
 * Lists all categories (displayOrder ASC, name ASC), nested subjects ('other' last, id ASC),
 * and published public content counts per category.
 */
export async function listCategoriesWithCountsMongo(
  deps: CatalogRepoDeps = {}
): Promise<{ categories: CategoryWithSubjectsRecord[]; subjects: SubjectRecord[] }> {
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, deps.db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, deps.db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);

  const [catDocs, subjDocs, countRows] = await Promise.all([
    categoriesCol.find({}).sort({ displayOrder: 1, name: 1 }).toArray(),
    subjectsCol.find({}).toArray(),
    contentsCol
      .aggregate<{ _id: number | null; total: number }>([
        {
          $match: {
            status: 'approved',
            deletedAt: null,
            visibility: 'public',
          },
        },
        {
          $group: {
            _id: '$categoryId',
            total: { $sum: 1 },
          },
        },
      ])
      .toArray(),
  ]);

  const countMap = new Map<number, number>();
  for (const row of countRows) {
    if (typeof row._id === 'number' && Number.isFinite(row._id)) {
      countMap.set(row._id, Number(row.total ?? 0));
    }
  }

  const orderedSubjects = sortSubjectsOtherLast(subjDocs.map(mapSubjectDoc));
  const subjectsByCategory = new Map<number, SubjectRecord[]>();
  for (const subj of orderedSubjects) {
    const bucket = subjectsByCategory.get(subj.categoryId);
    if (bucket) bucket.push(subj);
    else subjectsByCategory.set(subj.categoryId, [subj]);
  }

  const grouped: CategoryWithSubjectsRecord[] = catDocs.map((doc) => {
    const mapped = mapCategoryDoc(doc);
    return {
      ...mapped,
      contentCount: countMap.get(mapped.id) || 0,
      subjects: subjectsByCategory.get(mapped.id) || [],
    };
  });

  return { categories: grouped, subjects: orderedSubjects };
}

export async function getCategoryBySlugOrIdMongo(
  slugOrId: string | number,
  deps: CatalogRepoDeps = {}
): Promise<CategoryRecord | null> {
  const filter = buildSlugOrIdFilter(slugOrId);
  const col = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, deps.db);
  const doc = await col.findOne(filter);
  return doc ? mapCategoryDoc(doc) : null;
}

export async function listSubjectsMongo(
  categoryId?: number,
  deps: CatalogRepoDeps = {}
): Promise<SubjectRecord[]> {
  const filter: Document = {};
  if (categoryId !== undefined) {
    filter.categoryId = assertPositiveIntId(categoryId, 'categoryId');
  }
  const col = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, deps.db);
  const docs = await col.find(filter).toArray();
  return sortSubjectsOtherLast(docs.map(mapSubjectDoc));
}

export async function getSubjectBySlugOrIdMongo(
  slugOrId: string | number,
  deps: CatalogRepoDeps = {}
): Promise<SubjectRecord | null> {
  const filter = buildSlugOrIdFilter(slugOrId);
  const col = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, deps.db);
  const doc = await col.findOne(filter);
  return doc ? mapSubjectDoc(doc) : null;
}

export async function getTaxonomySlugMapMongo(deps: CatalogRepoDeps = {}): Promise<{
  categoryIdBySlug: Map<string, number>;
  subjectIdBySlug: Map<string, number>;
}> {
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, deps.db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, deps.db);

  const [catList, subjList] = await Promise.all([
    categoriesCol.find({}, { projection: { _id: 0, id: 1, slug: 1 } }).toArray(),
    subjectsCol.find({}, { projection: { _id: 0, id: 1, slug: 1 } }).toArray(),
  ]);

  return {
    categoryIdBySlug: new Map(catList.map((c) => [c.slug, c.id])),
    subjectIdBySlug: new Map(subjList.map((s) => [s.slug, s.id])),
  };
}

/**
 * Builds the public homepage catalog payload without reading PostgreSQL.
 * Unmigrated `admin_settings` uses the safe compatibility default (`default_commission_rate: '10'`).
 */
export async function getHomeCatalogMongo(deps: CatalogRepoDeps = {}): Promise<CatalogHomePayload> {
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, deps.db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);

  const activeApprovedMatch: Document = {
    status: 'approved',
    deletedAt: null,
    visibility: 'public',
  };

  const [catDocs, countRows, trendingRows, publishedWorks, activeCreators, registeredMembers] =
    await Promise.all([
      categoriesCol.find({}).sort({ displayOrder: 1, name: 1 }).toArray(),
      contentsCol
        .aggregate<{ _id: number | null; total: number }>([
          { $match: activeApprovedMatch },
          { $group: { _id: '$categoryId', total: { $sum: 1 } } },
        ])
        .toArray(),
      contentsCol
        .aggregate<Document>([
          { $match: activeApprovedMatch },
          { $sort: { isFeatured: -1, viewsCount: -1, likesCount: -1, id: -1 } },
          { $limit: 4 },
          {
            $lookup: {
              from: MONGO_COLLECTIONS.users,
              localField: 'creatorId',
              foreignField: 'id',
              as: '_creator',
            },
          },
          { $unwind: '$_creator' },
          {
            $lookup: {
              from: MONGO_COLLECTIONS.categories,
              localField: 'categoryId',
              foreignField: 'id',
              as: '_category',
            },
          },
          {
            $lookup: {
              from: MONGO_COLLECTIONS.subjects,
              localField: 'subjectId',
              foreignField: 'id',
              as: '_subject',
            },
          },
          {
            $project: {
              _id: 0,
              id: 1,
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
              viewsCount: 1,
              likesCount: 1,
              purchasesCount: 1,
              avgRatingHundredths: 1,
              reviewsCount: 1,
              readingTimeMins: 1,
              publishedAt: 1,
              createdAt: 1,
              categoryId: 1,
              categoryName: { $arrayElemAt: ['$_category.name', 0] },
              categorySlug: { $arrayElemAt: ['$_category.slug', 0] },
              subjectName: { $arrayElemAt: ['$_subject.name', 0] },
              creatorId: '$_creator.id',
              creatorUserName: '$_creator.name',
              creatorAvatar: '$_creator.avatarUrl',
            },
          },
        ])
        .toArray(),
      contentsCol.countDocuments(activeApprovedMatch),
      creatorProfilesCol.countDocuments({}),
      usersCol.countDocuments({}),
    ]);

  const countByCat = new Map<number, number>();
  for (const r of countRows) {
    if (typeof r._id === 'number' && Number.isFinite(r._id)) {
      countByCat.set(r._id, Number(r.total ?? 0));
    }
  }

  const featuredCategories: CategoryWithCountRecord[] = catDocs.map((doc) => {
    const mapped = mapCategoryDoc(doc);
    return {
      ...mapped,
      contentCount: countByCat.get(mapped.id) || 0,
    };
  });

  const trending = trendingRows.map((row) => mapAggregatedContentItem(row, true));

  const settings: Record<string, string> = {
    default_commission_rate: '10',
  };

  return {
    settings,
    categories: featuredCategories,
    trending,
    stats: {
      publishedWorks,
      activeCreators,
      registeredMembers,
      defaultCommissionRate: Number(settings.default_commission_rate),
    },
  };
}

/**
 * Public non-search catalog feed listing with filtering, 5 sort modes, and keyset cursor pagination.
 */
export async function listCatalogContentsMongo(
  params: ListCatalogContentsParams,
  deps: CatalogRepoDeps = {}
): Promise<ListCatalogContentsResult> {
  const limit = Math.min(30, Math.max(1, Number(params.limit || 10)));
  const categorySlug = params.category ? assertSafeString(params.category, 'category').trim() : '';
  const subjectSlug = params.subject ? assertSafeString(params.subject, 'subject').trim() : '';
  const contentType = params.contentType ? assertSafeString(params.contentType, 'contentType').trim() : '';
  const language = params.language ? assertSafeString(params.language, 'language').trim() : '';
  const pricing = params.pricing ? assertSafeString(params.pricing, 'pricing').trim() : 'all';
  const sort = resolveCatalogSort(
    params.sort !== undefined ? assertSafeString(params.sort, 'sort').trim() : 'latest'
  );
  const cursor = params.cursor ?? null;
  const includeTotal = params.includeTotal ?? !cursor;
  const isAuthenticated = Boolean(params.isAuthenticated);

  const baseFilter: Document = {
    status: 'approved',
    deletedAt: null,
    visibility: isAuthenticated ? { $ne: 'private' } : 'public',
  };

  if (categorySlug || subjectSlug) {
    const taxonomyMap = await getTaxonomySlugMapMongo(deps);

    if (categorySlug) {
      const catId = taxonomyMap.categoryIdBySlug.get(categorySlug);
      if (!catId) {
        return {
          items: [],
          total: 0,
          limit,
          nextCursor: null,
          hasMore: false,
        };
      }
      baseFilter.categoryId = catId;
    }

    if (subjectSlug) {
      const subjId = taxonomyMap.subjectIdBySlug.get(subjectSlug);
      if (subjId) {
        baseFilter.subjectId = subjId;
      }
    }
  }

  if (contentType) {
    const types = resolveContentTypesFilter(contentType);
    baseFilter.contentType = types.length === 1 ? types[0] : { $in: types };
  }

  if (language && language !== 'all') {
    baseFilter.language = language;
  }

  if (pricing === 'free') {
    baseFilter.isFree = true;
  } else if (pricing === 'paid') {
    baseFilter.isFree = false;
  }

  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);

  const pipeline: Document[] = [{ $match: baseFilter }];
  let sortStage: Document;

  switch (sort) {
    case 'popular': {
      sortStage = { viewsCount: -1, id: -1 };
      if (cursor && typeof cursor.v === 'number' && Number.isFinite(cursor.v)) {
        const cursorId = assertPositiveIntId(cursor.id, 'cursor.id');
        pipeline.push({
          $match: {
            $or: [
              { viewsCount: { $lt: cursor.v } },
              { viewsCount: cursor.v, id: { $lt: cursorId } },
            ],
          },
        });
      }
      break;
    }
    case 'highest_rated': {
      sortStage = { avgRatingHundredths: -1, id: -1 };
      if (cursor && cursor.v !== null && (typeof cursor.v === 'string' || typeof cursor.v === 'number')) {
        const hundredths = ratingValueToHundredths(cursor.v);
        if (hundredths !== null) {
          const cursorId = assertPositiveIntId(cursor.id, 'cursor.id');
          pipeline.push({
            $match: {
              $or: [
                { avgRatingHundredths: { $lt: hundredths } },
                { avgRatingHundredths: hundredths, id: { $lt: cursorId } },
              ],
            },
          });
        }
      }
      break;
    }
    case 'price_asc': {
      sortStage = { pricePaise: 1, id: -1 };
      if (cursor && cursor.v !== null && (typeof cursor.v === 'string' || typeof cursor.v === 'number')) {
        let cursorPaise: number | null = null;
        try {
          cursorPaise = inrToPaise(cursor.v);
        } catch {
          cursorPaise = null;
        }
        if (cursorPaise !== null) {
          const cursorId = assertPositiveIntId(cursor.id, 'cursor.id');
          pipeline.push({
            $match: {
              $or: [
                { pricePaise: { $gt: cursorPaise } },
                { pricePaise: cursorPaise, id: { $lt: cursorId } },
              ],
            },
          });
        }
      }
      break;
    }
    case 'price_desc': {
      sortStage = { pricePaise: -1, id: -1 };
      if (cursor && cursor.v !== null && (typeof cursor.v === 'string' || typeof cursor.v === 'number')) {
        let cursorPaise: number | null = null;
        try {
          cursorPaise = inrToPaise(cursor.v);
        } catch {
          cursorPaise = null;
        }
        if (cursorPaise !== null) {
          const cursorId = assertPositiveIntId(cursor.id, 'cursor.id');
          pipeline.push({
            $match: {
              $or: [
                { pricePaise: { $lt: cursorPaise } },
                { pricePaise: cursorPaise, id: { $lt: cursorId } },
              ],
            },
          });
        }
      }
      break;
    }
    default: {
      pipeline.push({
        $addFields: {
          sortTimestamp: { $ifNull: ['$publishedAt', '$createdAt'] },
        },
      });
      sortStage = { sortTimestamp: -1, id: -1 };
      if (cursor && typeof cursor.v === 'string') {
        const cursorDate = new Date(cursor.v);
        if (!Number.isNaN(cursorDate.getTime())) {
          const cursorId = assertPositiveIntId(cursor.id, 'cursor.id');
          pipeline.push({
            $match: {
              $or: [
                { sortTimestamp: { $lt: cursorDate } },
                { sortTimestamp: cursorDate, id: { $lt: cursorId } },
              ],
            },
          });
        }
      }
      break;
    }
  }

  pipeline.push(
    { $sort: sortStage },
    { $limit: limit + 1 },
    {
      $lookup: {
        from: MONGO_COLLECTIONS.users,
        localField: 'creatorId',
        foreignField: 'id',
        as: '_creator',
      },
    },
    { $unwind: '$_creator' },
    {
      $lookup: {
        from: MONGO_COLLECTIONS.categories,
        localField: 'categoryId',
        foreignField: 'id',
        as: '_category',
      },
    },
    {
      $lookup: {
        from: MONGO_COLLECTIONS.subjects,
        localField: 'subjectId',
        foreignField: 'id',
        as: '_subject',
      },
    },
    {
      $project: {
        _id: 0,
        id: 1,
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
        viewsCount: 1,
        likesCount: 1,
        purchasesCount: 1,
        avgRatingHundredths: 1,
        reviewsCount: 1,
        readingTimeMins: 1,
        classLevel: 1,
        chapter: 1,
        topic: 1,
        chapterOrder: 1,
        durationSeconds: 1,
        studyLabel: 1,
        publishedAt: 1,
        createdAt: 1,
        categoryId: 1,
        categoryName: { $arrayElemAt: ['$_category.name', 0] },
        categorySlug: { $arrayElemAt: ['$_category.slug', 0] },
        subjectName: { $arrayElemAt: ['$_subject.name', 0] },
        creatorId: '$_creator.id',
        creatorUserName: '$_creator.name',
      },
    }
  );

  const [rawRows, totalCount] = await Promise.all([
    contentsCol.aggregate<Document>(pipeline).toArray(),
    includeTotal ? contentsCol.countDocuments(baseFilter) : Promise.resolve(null),
  ]);

  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const items = pageRows.map((row) => mapAggregatedContentItem(row, false));

  let nextCursor: string | null = null;
  if (hasMore && items.length > 0) {
    const last = items[items.length - 1];
    switch (sort) {
      case 'popular':
        nextCursor = encodeCatalogCursor(last.viewsCount, last.id);
        break;
      case 'highest_rated':
        nextCursor = encodeCatalogCursor(last.avgRating, last.id);
        break;
      case 'price_asc':
      case 'price_desc':
        nextCursor = encodeCatalogCursor(last.priceInr, last.id);
        break;
      default:
        nextCursor = encodeCatalogCursor(last.publishedAt || last.createdAt, last.id);
        break;
    }
  }

  return {
    items,
    total: totalCount,
    limit,
    nextCursor,
    hasMore,
  };
}

/**
 * Public creators directory: active users with creator profiles, sorted by followers & sales.
 */
export async function listCreatorsDirectoryMongo(
  deps: CatalogRepoDeps = {}
): Promise<CreatorDirectoryItemRecord[]> {
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);

  const [rows, countRows] = await Promise.all([
    creatorProfilesCol
      .aggregate<Document>([
        {
          $lookup: {
            from: MONGO_COLLECTIONS.users,
            localField: 'userId',
            foreignField: 'id',
            as: '_user',
          },
        },
        { $unwind: '$_user' },
        { $match: { '_user.status': 'active' } },
        { $sort: { followerCount: -1, totalSales: -1 } },
        { $limit: 100 },
        {
          $project: {
            _id: 0,
            id: '$_user.id',
            name: '$_user.name',
            bio: '$_user.bio',
            avatarUrl: '$_user.avatarUrl',
            displayName: 1,
            tagline: 1,
            expertise: 1,
            verified: 1,
            followerCount: 1,
            totalSales: 1,
          },
        },
      ])
      .toArray(),
    contentsCol
      .aggregate<{ _id: number; total: number }>([
        {
          $match: {
            status: 'approved',
            deletedAt: null,
            visibility: 'public',
          },
        },
        {
          $group: {
            _id: '$creatorId',
            total: { $sum: 1 },
          },
        },
      ])
      .toArray(),
  ]);

  const countMap = new Map<number, number>();
  for (const c of countRows) {
    if (typeof c._id === 'number' && Number.isFinite(c._id)) {
      countMap.set(c._id, Number(c.total ?? 0));
    }
  }

  return rows.map((r) => ({
    id: Number(r.id),
    name: String(r.name ?? ''),
    bio: r.bio ?? null,
    avatarUrl: r.avatarUrl ?? null,
    displayName: String(r.displayName ?? ''),
    tagline: r.tagline ?? null,
    expertise: r.expertise ?? null,
    verified: Boolean(r.verified),
    followerCount: Number(r.followerCount ?? 0),
    totalSales: Number(r.totalSales ?? 0),
    publishedCount: countMap.get(Number(r.id)) || 0,
  }));
}

/**
 * Public creator detail lookup preserving `publicUid` compatibility and visibility rules.
 */
export async function getCreatorDetailMongo(
  creatorId: number,
  isAuthenticated = false,
  deps: CatalogRepoDeps = {}
): Promise<CreatorDetailResult | null> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);

  const [userDoc, profileDoc, workRows] = await Promise.all([
    usersCol.findOne(
      { id: safeCreatorId },
      {
        projection: {
          _id: 0,
          id: 1,
          publicUid: 1,
          name: 1,
          bio: 1,
          avatarUrl: 1,
          createdAt: 1,
        },
      }
    ),
    creatorProfilesCol.findOne(
      { userId: safeCreatorId },
      {
        projection: {
          _id: 0,
          displayName: 1,
          tagline: 1,
          expertise: 1,
          verified: 1,
          followerCount: 1,
          totalSales: 1,
        },
      }
    ),
    contentsCol
      .aggregate<Document>([
        {
          $match: {
            creatorId: safeCreatorId,
            status: 'approved',
            deletedAt: null,
            visibility: isAuthenticated ? { $ne: 'private' } : 'public',
          },
        },
        { $sort: { publishedAt: -1, id: -1 } },
        { $limit: 60 },
        {
          $lookup: {
            from: MONGO_COLLECTIONS.categories,
            localField: 'categoryId',
            foreignField: 'id',
            as: '_category',
          },
        },
        {
          $project: {
            _id: 0,
            id: 1,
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
            viewsCount: 1,
            likesCount: 1,
            avgRatingHundredths: 1,
            reviewsCount: 1,
            readingTimeMins: 1,
            publishedAt: 1,
            createdAt: 1,
            categoryName: { $arrayElemAt: ['$_category.name', 0] },
          },
        },
      ])
      .toArray(),
  ]);

  if (!userDoc) return null;

  const creator: CreatorDetailRecord = {
    id: userDoc.id,
    publicUid: userDoc.publicUid ?? null,
    name: userDoc.name,
    bio: userDoc.bio ?? null,
    avatarUrl: userDoc.avatarUrl ?? null,
    createdAt: userDoc.createdAt,
    displayName: profileDoc?.displayName ?? null,
    tagline: profileDoc?.tagline ?? null,
    expertise: profileDoc?.expertise ?? null,
    verified: profileDoc ? Boolean(profileDoc.verified) : null,
    followerCount: profileDoc ? Number(profileDoc.followerCount ?? 0) : null,
    totalSales: profileDoc ? Number(profileDoc.totalSales ?? 0) : null,
  };

  const works: CreatorWorkItemRecord[] = workRows.map((w) => ({
    id: Number(w.id),
    title: String(w.title ?? ''),
    slug: String(w.slug ?? ''),
    authorName: w.authorName ?? null,
    publisherName: w.publisherName ?? null,
    shortDescription: String(w.shortDescription ?? ''),
    coverImageUrl: w.coverImageUrl ?? null,
    contentType: String(w.contentType ?? ''),
    language: String(w.language ?? 'English'),
    priceInr: paiseToInrString(Number(w.pricePaise ?? 0)),
    isFree: Boolean(w.isFree),
    viewsCount: Number(w.viewsCount ?? 0),
    likesCount: Number(w.likesCount ?? 0),
    avgRating: hundredthsToRatingString(Number(w.avgRatingHundredths ?? 0)),
    reviewsCount: Number(w.reviewsCount ?? 0),
    readingTimeMins: Number(w.readingTimeMins ?? 0),
    publishedAt: w.publishedAt instanceof Date ? w.publishedAt : w.publishedAt ?? null,
    createdAt: w.createdAt instanceof Date ? w.createdAt : new Date(w.createdAt),
    categoryName: w.categoryName ?? null,
  }));

  return { creator, works };
}

/**
 * Reusable category creation helper enforcing unique name/slug.
 * Not wired into admin routes yet (admin module remains on PostgreSQL).
 */
export async function createCategoryMongo(
  input: {
    name: string;
    slug: string;
    description?: string | null;
    displayOrder?: number;
    isFeatured?: boolean;
  },
  deps: CatalogRepoDeps = {}
): Promise<CategoryRecord> {
  const name = assertSafeString(input.name, 'name').trim();
  const slug = assertSafeString(input.slug, 'slug').trim().toLowerCase();
  if (!name || !slug) {
    throw createCatalogHttpError('Category name and slug are required.', 400);
  }
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);

  const existing = await col.findOne({ $or: [{ slug }, { name }] }, { projection: { id: 1 } });
  if (existing) {
    throw createCatalogHttpError('Category with this name or slug already exists.', 409);
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.categories, { db });
  const doc: CategoryDoc = {
    id,
    name,
    slug,
    description: input.description ? assertSafeString(input.description, 'description').trim() : null,
    displayOrder: Number.isInteger(input.displayOrder) ? Number(input.displayOrder) : 0,
    isFeatured: input.isFeatured !== undefined ? Boolean(input.isFeatured) : true,
    createdAt: new Date(),
  };

  try {
    await col.insertOne(doc);
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw createCatalogHttpError('Category with this name or slug already exists.', 409);
    }
    throw err;
  }

  return mapCategoryDoc(doc);
}

/**
 * Reusable subject creation helper enforcing valid parent category and unique slug.
 * Not wired into admin routes yet (admin module remains on PostgreSQL).
 */
export async function createSubjectMongo(
  input: {
    categoryId: number;
    name: string;
    slug: string;
    description?: string | null;
  },
  deps: CatalogRepoDeps = {}
): Promise<SubjectRecord> {
  const categoryId = assertPositiveIntId(input.categoryId, 'categoryId');
  const name = assertSafeString(input.name, 'name').trim();
  const slug = assertSafeString(input.slug, 'slug').trim().toLowerCase();
  if (!name || !slug) {
    throw createCatalogHttpError('Subject name and slug are required.', 400);
  }
  const db = deps.db ?? (await getMongoDb());
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);

  const parent = await categoriesCol.findOne({ id: categoryId }, { projection: { id: 1 } });
  if (!parent) {
    throw createCatalogHttpError('Parent category not found.', 404);
  }

  const existing = await subjectsCol.findOne({ slug }, { projection: { id: 1 } });
  if (existing) {
    throw createCatalogHttpError('Subject with this slug already exists.', 409);
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.subjects, { db });
  const doc: SubjectDoc = {
    id,
    categoryId,
    name,
    slug,
    description: input.description ? assertSafeString(input.description, 'description').trim() : null,
    createdAt: new Date(),
  };

  try {
    await subjectsCol.insertOne(doc);
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      throw createCatalogHttpError('Subject with this slug already exists.', 409);
    }
    throw err;
  }

  return mapSubjectDoc(doc);
}

/**
 * Transactionally deletes a category and enforces its verified FK cascade rules:
 * - subjects.categoryId -> categories.id (cascade delete)
 * - contents.categoryId -> categories.id (set null)
 *
 * Not wired into admin routes yet (admin module remains on PostgreSQL).
 */
export async function deleteCategoryWithCascadesMongo(
  categoryId: number,
  deps: CatalogRepoDeps = {}
): Promise<{ deleted: true; categoryId: number }> {
  const safeId = assertPositiveIntId(categoryId, 'categoryId');
  const db = deps.db ?? (await getMongoDb());
  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
      const existing = await col.findOne({ id: safeId }, { session, projection: { id: 1 } });
      if (!existing) {
        throw createCatalogHttpError('Category not found.', 404);
      }
      await applyCategoryDeleteCascades(safeId, { db, session });
      await col.deleteOne({ id: safeId }, { session });
      return { deleted: true as const, categoryId: safeId };
    },
    { client: deps.client }
  );
}

/**
 * Transactionally deletes a subject and enforces its verified FK cascade rule:
 * - contents.subjectId -> subjects.id (set null)
 *
 * Not wired into admin routes yet (admin module remains on PostgreSQL).
 */
export async function deleteSubjectWithCascadesMongo(
  subjectId: number,
  deps: CatalogRepoDeps = {}
): Promise<{ deleted: true; subjectId: number }> {
  const safeId = assertPositiveIntId(subjectId, 'subjectId');
  const db = deps.db ?? (await getMongoDb());
  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);
      const existing = await col.findOne({ id: safeId }, { session, projection: { id: 1 } });
      if (!existing) {
        throw createCatalogHttpError('Subject not found.', 404);
      }
      await applySubjectDeleteCascades(safeId, { db, session });
      await col.deleteOne({ id: safeId }, { session });
      return { deleted: true as const, subjectId: safeId };
    },
    { client: deps.client }
  );
}
