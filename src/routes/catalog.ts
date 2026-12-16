import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { and, asc, count, desc, eq, ilike, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { db, isTransientDbError } from '../db/index.ts';
import { getCachedAdminSettingsMap } from '../db/bootstrap.ts';
import {
  categories,
  comments,
  contactMessages,
  contentDownloads,
  contentFiles,
  contents,
  contentTags,
  contentViewEvents,
  contentViewSessions,
  creatorProfiles,
  followers,
  purchases,
  reviews,
  subjects,
  users,
  videoWatchProgress,
} from '../db/schema.ts';
import { getCache, getOrCompute, invalidateCatalogCache, setCache } from '../lib/cache.ts';
import { attachUserLikeState } from '../lib/likes-helper.ts';
import {
  getAvatarContentTypeFromKey,
  isOwnedSafeAvatarKey,
  createPresignedObjectUrl,
  extractCustomS3AvatarKey,
  findCachedDataUriVariant,
  getDataUriSourceExt,
  getOrCreateDataUriVariant,
  getOrCreateOptimizedImageVariant,
  negotiateImageFormat,
  normalizeRequestedWidth,
  resolvePublicAvatarUrl,
  resolvePublicCoverUrl,
} from '../lib/media.ts';
import { logSearchHistoryEntry, runSmartSearch } from '../lib/search-engine.ts';
import {
  createSignedFileToken,
  createSignedVisitToken,
  generateViewSessionToken,
  getStorageRoot,
  hashViewSessionToken,
  normalizeExternalVideoUrl,
  verifySignedVisitToken,
} from '../lib/security.ts';
import {
  isYouTubeDiscoveryConfigured,
  searchExternalEducationalVideos,
} from '../lib/youtube-discovery.ts';
import { optionalAuth, requireAuth, type AuthRequest } from '../middleware/auth.ts';

const router = Router();
const VIEW_THRESHOLD_SECONDS = 300;
const VISIT_COOKIE_NAME = 'sp_visit';

function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function setVisitCookieHeader(req: import('express').Request, res: import('express').Response, visitToken: string) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = req.secure || forwardedProto === 'https';
  const attrs = isHttps
    ? `${VISIT_COOKIE_NAME}=${encodeURIComponent(visitToken)}; Path=/; HttpOnly; SameSite=None; Secure; Partitioned`
    : `${VISIT_COOKIE_NAME}=${encodeURIComponent(visitToken)}; Path=/; HttpOnly; SameSite=Lax`;
  res.setHeader('Set-Cookie', attrs);
}

function resolveReferrerTelemetry(req: import('express').Request, rawSrcInput: unknown) {
  const rawSrc = String(rawSrcInput || '').trim().slice(0, 160);
  const normSrc = rawSrc.startsWith('#/') ? rawSrc.slice(1) : rawSrc === '#' ? '/' : rawSrc;
  const rawReferer = String(req.get('referer') || '').trim().slice(0, 300);
  const reqHost = String(req.get('host') || '').toLowerCase();

  let referrerSource = 'direct';
  let referrerLabel = 'Direct';

  if (normSrc.startsWith('/')) {
    if (normSrc.includes('q=')) {
      referrerSource = 'search';
      referrerLabel = 'ScholarPress Search';
    } else if (
      normSrc.startsWith('/explore') ||
      normSrc.startsWith('/notes') ||
      normSrc.startsWith('/study-materials') ||
      normSrc.startsWith('/pdf-library') ||
      normSrc.startsWith('/articles') ||
      normSrc.startsWith('/videos') ||
      normSrc.startsWith('/poems-stories') ||
      normSrc.startsWith('/categories')
    ) {
      referrerSource = 'explore';
      referrerLabel = 'Explore Catalog';
    } else if (normSrc.startsWith('/creator-profile') || normSrc.startsWith('/creators')) {
      referrerSource = 'profile';
      referrerLabel = 'Creator Profile';
    } else if (normSrc.startsWith('/dashboard')) {
      referrerSource = 'internal';
      referrerLabel = 'Reader Library';
    } else if (normSrc === '/') {
      referrerSource = 'internal';
      referrerLabel = 'ScholarPress Home';
    }
  } else if (rawReferer) {
    try {
      const refUrl = new URL(rawReferer);
      const refHost = refUrl.hostname.toLowerCase().replace(/^www\./, '');
      const cleanReqHost = reqHost.split(':')[0].replace(/^www\./, '');
      if (refHost && refHost !== cleanReqHost) {
        if (refHost.includes('google.')) {
          referrerSource = 'search';
          referrerLabel = 'Google Search';
        } else if (refHost.includes('bing.') || refHost.includes('duckduckgo.') || refHost.includes('yahoo.')) {
          referrerSource = 'search';
          referrerLabel = 'Web Search';
        } else if (refHost.includes('youtube.') || refHost === 'youtu.be') {
          referrerSource = 'social';
          referrerLabel = 'YouTube';
        } else if (refHost.includes('whatsapp.') || refHost === 'wa.me' || refHost === 't.me' || refHost.includes('telegram.')) {
          referrerSource = 'social';
          referrerLabel = 'Messaging / Share';
        } else if (
          refHost.includes('instagram.') ||
          refHost.includes('facebook.') ||
          refHost === 'fb.com' ||
          refHost.includes('linkedin.') ||
          refHost === 'x.com' ||
          refHost.includes('twitter.') ||
          refHost.includes('reddit.')
        ) {
          referrerSource = 'social';
          referrerLabel = 'Social Media';
        } else {
          referrerSource = 'external';
          referrerLabel = refHost.slice(0, 60);
        }
      }
    } catch {
      // Ignore malformed referer
    }
  }
  return { referrerSource, referrerLabel };
}

// ===== CURSOR ENCODING / DECODING FOR KEYSET INFINITE SCROLL =====
interface FeedCursor {
  v: string | number | null;
  id: number;
}

function encodeFeedCursor(v: string | number | Date | null | undefined, id: number): string {
  const norm = v instanceof Date ? v.toISOString() : v ?? null;
  return Buffer.from(JSON.stringify({ v: norm, id })).toString('base64url');
}

function decodeFeedCursor(raw: string): FeedCursor | null {
  if (!raw || raw.length > 256) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as FeedCursor;
    if (!parsed || !Number.isInteger(parsed.id) || parsed.id <= 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function buildHomeCatalogPayload() {
  const baseSelect = {
    id: contents.id,
    title: contents.title,
    slug: contents.slug,
    authorName: contents.authorName,
    publisherName: contents.publisherName,
    shortDescription: contents.shortDescription,
    coverImageUrl: contents.coverImageUrl,
    contentType: contents.contentType,
    language: contents.language,
    priceInr: contents.priceInr,
    isFree: contents.isFree,
    isFeatured: contents.isFeatured,
    viewsCount: contents.viewsCount,
    likesCount: contents.likesCount,
    purchasesCount: contents.purchasesCount,
    avgRating: contents.avgRating,
    reviewsCount: contents.reviewsCount,
    readingTimeMins: contents.readingTimeMins,
    publishedAt: contents.publishedAt,
    createdAt: contents.createdAt,
    categoryId: contents.categoryId,
    categoryName: categories.name,
    categorySlug: categories.slug,
    subjectName: subjects.name,
    creatorId: users.id,
    creatorName: sql<string>`COALESCE(NULLIF(TRIM(${contents.authorName}), ''), ${users.name})`,
    creatorAvatar: users.avatarUrl,
  };

  const activeApproved = and(
    eq(contents.status, 'approved'),
    isNull(contents.deletedAt),
    eq(contents.visibility, 'public')
  );

  const [settings, categoryRows, approvedCounts, trending, countsRow] = await Promise.all([
    getCachedAdminSettingsMap(),
    db.select().from(categories).orderBy(asc(categories.displayOrder), asc(categories.name)),
    db
      .select({ categoryId: contents.categoryId, total: count() })
      .from(contents)
      .where(activeApproved)
      .groupBy(contents.categoryId),
    db
      .select(baseSelect)
      .from(contents)
      .innerJoin(users, eq(contents.creatorId, users.id))
      .leftJoin(categories, eq(contents.categoryId, categories.id))
      .leftJoin(subjects, eq(contents.subjectId, subjects.id))
      .where(activeApproved)
      .orderBy(desc(contents.isFeatured), desc(contents.viewsCount), desc(contents.likesCount))
      .limit(4),
    db.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM contents WHERE status = 'approved' AND deleted_at IS NULL AND visibility = 'public') AS published_works,
        (SELECT COUNT(*)::int FROM creator_profiles) AS active_creators,
        (SELECT COUNT(*)::int FROM users) AS registered_members
    `),
  ]);

  const countByCat = new Map<number, number>();
  for (const r of approvedCounts) {
    if (r.categoryId) countByCat.set(r.categoryId, Number(r.total));
  }

  const featuredCategories = categoryRows.map((c) => ({
    ...c,
    contentCount: countByCat.get(c.id) || 0,
  }));

  const lightTrending = trending.map((item) => ({
    ...item,
    shortDescription:
      item.shortDescription && item.shortDescription.length > 260
        ? `${item.shortDescription.slice(0, 257)}...`
        : item.shortDescription,
    coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
    creatorAvatar: resolvePublicAvatarUrl(item.creatorId, item.creatorAvatar),
  }));

  const statsRaw = (countsRow.rows?.[0] || {}) as Record<string, unknown>;

  return {
    settings,
    categories: featuredCategories,
    trending: lightTrending,
    stats: {
      publishedWorks: Number(statsRaw.published_works || 0),
      activeCreators: Number(statsRaw.active_creators || 0),
      registeredMembers: Number(statsRaw.registered_members || 0),
      defaultCommissionRate: Number(settings.default_commission_rate || 10),
    },
  };
}

export async function warmHomeCache(): Promise<void> {
  try {
    const payload = await buildHomeCatalogPayload();
    setCache('catalog:home', payload, 60_000);
  } catch (err) {
    console.warn('Home cache warmup skipped:', (err as Error).message);
  }
}

// GET /api/catalog/home (Single-flight deduplicated + 60s TTL cache + per-user like hydration)
router.get('/home', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const payload = await getOrCompute('catalog:home', 60_000, buildHomeCatalogPayload);
    const hydratedTrending = await attachUserLikeState(payload.trending || [], req.user?.id);
    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, no-cache' : 'public, max-age=30, stale-while-revalidate=120'
    );
    return res.json({
      ...payload,
      trending: hydratedTrending,
    });
  } catch (error) {
    console.error('Home catalog error:', error);
    return res.status(500).json({ error: 'Unable to load homepage catalog.' });
  }
});

// GET /api/catalog/categories (Publicly browsable — Single-flight deduplicated + 90s TTL cache)
router.get('/categories', optionalAuth, async (_req, res) => {
  try {
    const payload = await getOrCompute('catalog:categories', 90_000, async () => {
      const [cats, subjs, counts] = await Promise.all([
        db.select().from(categories).orderBy(asc(categories.displayOrder), asc(categories.name)),
        db
          .select()
          .from(subjects)
          .orderBy(
            sql`CASE WHEN LOWER(${subjects.name}) = 'other' THEN 1 ELSE 0 END`,
            asc(subjects.id)
          ),
        db
          .select({ categoryId: contents.categoryId, total: count() })
          .from(contents)
          .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
          .groupBy(contents.categoryId),
      ]);

      const countMap = new Map<number, number>();
      for (const row of counts) {
        if (row.categoryId) countMap.set(row.categoryId, Number(row.total));
      }

      const grouped = cats.map((c) => ({
        ...c,
        contentCount: countMap.get(c.id) || 0,
        subjects: subjs.filter((s) => s.categoryId === c.id),
      }));

      return { categories: grouped, subjects: subjs };
    });

    res.setHeader('Cache-Control', 'public, max-age=45, stale-while-revalidate=120');
    return res.json(payload);
  } catch (error) {
    console.error('Categories error:', error);
    return res.status(500).json({ error: 'Unable to fetch categories.' });
  }
});

// GET /api/catalog/contents (Publicly browsable Explore + Smart AI Search feed)
router.get('/contents', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 160);
    const categorySlug = String(req.query.category || '').trim().slice(0, 80);
    const subjectSlug = String(req.query.subject || '').trim().slice(0, 80);
    const contentType = String(req.query.contentType || '').trim().slice(0, 60);
    const language = String(req.query.language || '').trim().slice(0, 40);
    const pricing = String(req.query.pricing || 'all').trim(); // 'all' | 'free' | 'paid'
    const classLevel = String(req.query.classLevel || '').trim().slice(0, 60);
    const chapter = String(req.query.chapter || '').trim().slice(0, 120);
    const topic = String(req.query.topic || '').trim().slice(0, 120);
    const duration = String(req.query.duration || 'all').trim().slice(0, 20);
    const teacher = String(req.query.teacher || '').trim().slice(0, 120);
    const sort = String(req.query.sort || (q ? 'relevant' : 'latest')).trim();
    const limit = Math.min(30, Math.max(1, Number(req.query.limit || 10)));
    const cursorRaw = String(req.query.cursor || '').trim();

    const useSmartEngine =
      Boolean(q) ||
      sort === 'relevant' ||
      Boolean(classLevel && classLevel !== 'all') ||
      Boolean(chapter) ||
      Boolean(topic) ||
      Boolean(duration && duration !== 'all') ||
      Boolean(teacher);

    if (useSmartEngine) {
      const offset = cursorRaw.startsWith('off:')
        ? Math.max(0, Number(cursorRaw.slice(4)) || 0)
        : Math.max(0, Number(req.query.offset || 0));

      const includeExternal =
        req.query.includeExternal !== '0' &&
        isYouTubeDiscoveryConfigured() &&
        q.length >= 2 &&
        offset === 0;

      const [smart, externalRes] = await Promise.all([
        runSmartSearch(
          {
            q,
            category: categorySlug,
            subject: subjectSlug,
            contentType,
            language,
            pricing,
            classLevel,
            chapter,
            topic,
            duration,
            teacher,
            sort,
            limit,
            offset,
          },
          req.user?.id
        ),
        includeExternal
          ? searchExternalEducationalVideos(q, 4)
          : Promise.resolve({ enabled: isYouTubeDiscoveryConfigured(), items: [] }),
      ]);

      let historyEntryId: number | null = null;
      if (q.length >= 2 && req.user?.id && offset === 0 && req.query.log !== '0') {
        historyEntryId = await logSearchHistoryEntry({
          userId: req.user.id,
          query: q,
          filters: Object.fromEntries(
            Object.entries({
              category: categorySlug,
              subject: subjectSlug,
              contentType,
              language,
              pricing,
              classLevel,
              chapter,
              topic,
              duration,
              teacher,
            }).filter(([, v]) => Boolean(v && v !== 'all'))
          ),
          resultsCount: smart.total,
        });
      }

      const hydratedSmartItems = await attachUserLikeState(smart.items || [], req.user?.id);
      res.setHeader('Vary', 'Authorization');
      res.setHeader(
        'Cache-Control',
        req.user ? 'private, no-cache' : 'public, max-age=15, stale-while-revalidate=30'
      );
      return res.json({
        ...smart,
        items: hydratedSmartItems,
        nextCursor: smart.hasMore ? `off:${offset + smart.items.length}` : null,
        historyEntryId,
        externalVideos: externalRes.items,
        features: {
          youtubeDiscovery: isYouTubeDiscoveryConfigured(),
        },
      });
    }

    const cursor = cursorRaw ? decodeFeedCursor(cursorRaw) : null;
    const includeTotal = !cursor || req.query.includeTotal === '1';

    // Cache non-search feed pages briefly with single-flight deduplication (segmented by auth visibility tier)
    const authTier = req.user ? 'auth' : 'guest';
    const cacheKey = `catalog:feed:${authTier}:${categorySlug}:${subjectSlug}:${contentType}:${language}:${pricing}:${sort}:${limit}:${cursorRaw || 'first'}:${includeTotal ? '1' : '0'}`;

    const computeFeed = async () => {
      const conditions = [
        eq(contents.status, 'approved'),
        isNull(contents.deletedAt),
        req.user ? ne(contents.visibility, 'private') : eq(contents.visibility, 'public'),
      ];

      if (categorySlug || subjectSlug) {
        const taxonomyMap = await getOrCompute('catalog:taxonomy_slug_map_v1', 300_000, async () => {
          const [catList, subjList] = await Promise.all([
            db.select({ id: categories.id, slug: categories.slug }).from(categories),
            db.select({ id: subjects.id, slug: subjects.slug }).from(subjects),
          ]);
          return {
            categoryIdBySlug: new Map(catList.map((c) => [c.slug, c.id])),
            subjectIdBySlug: new Map(subjList.map((s) => [s.slug, s.id])),
          };
        });

        if (categorySlug) {
          const catId = taxonomyMap.categoryIdBySlug.get(categorySlug);
          if (catId) conditions.push(eq(contents.categoryId, catId));
          else {
            return {
              items: [],
              total: 0,
              limit,
              nextCursor: null,
              hasMore: false,
            };
          }
        }

        if (subjectSlug) {
          const subjId = taxonomyMap.subjectIdBySlug.get(subjectSlug);
          if (subjId) conditions.push(eq(contents.subjectId, subjId));
        }
      }

      if (contentType) {
        const typeAliasMap: Record<string, string[]> = {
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
        if (contentType === 'PoemsAndStories') {
          conditions.push(inArray(contents.contentType, ['Poems', 'Poem', 'Stories', 'Story']));
        } else if (contentType === 'StudyMaterials') {
          conditions.push(
            inArray(contents.contentType, [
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
            ])
          );
        } else {
          const mapped = typeAliasMap[contentType];
          if (mapped) {
            conditions.push(inArray(contents.contentType, mapped));
          } else {
            conditions.push(eq(contents.contentType, contentType));
          }
        }
      }

      if (language && language !== 'all') {
        conditions.push(eq(contents.language, language));
      }

      if (pricing === 'free') {
        conditions.push(eq(contents.isFree, true));
      } else if (pricing === 'paid') {
        conditions.push(eq(contents.isFree, false));
      }

      if (q) {
        const pattern = `%${q}%`;
        const searchOr = [
          ilike(contents.title, pattern),
          ilike(contents.authorName, pattern),
          ilike(contents.publisherName, pattern),
          ilike(contents.shortDescription, pattern),
          ilike(contents.contentType, pattern),
          ilike(users.name, pattern),
          ilike(categories.name, pattern),
          ilike(subjects.name, pattern),
          sql`EXISTS (SELECT 1 FROM content_tags ct WHERE ct.content_id = ${contents.id} AND ct.tag ILIKE ${pattern})`,
        ];
        conditions.push(or(...searchOr)!);
      }

      const baseWhere = and(...conditions);
      const cursorConditions = [...conditions];

      // Keyset cursor predicate aligned with composite indexes (O(log N) seeks instead of O(N) OFFSET scans)
      let orderByClause;
      const sortTimestampExpr = sql`COALESCE(${contents.publishedAt}, ${contents.createdAt})`;

      switch (sort) {
        case 'popular':
          orderByClause = [desc(contents.viewsCount), desc(contents.id)];
          if (cursor && typeof cursor.v === 'number') {
            cursorConditions.push(
              sql`(${contents.viewsCount} < ${cursor.v} OR (${contents.viewsCount} = ${cursor.v} AND ${contents.id} < ${cursor.id}))`
            );
          }
          break;
        case 'highest_rated':
          orderByClause = [desc(contents.avgRating), desc(contents.id)];
          if (cursor && cursor.v !== null) {
            cursorConditions.push(
              sql`(${contents.avgRating} < ${String(cursor.v)}::numeric OR (${contents.avgRating} = ${String(cursor.v)}::numeric AND ${contents.id} < ${cursor.id}))`
            );
          }
          break;
        case 'price_asc':
          orderByClause = [asc(contents.priceInr), desc(contents.id)];
          if (cursor && cursor.v !== null) {
            cursorConditions.push(
              sql`(${contents.priceInr} > ${String(cursor.v)}::numeric OR (${contents.priceInr} = ${String(cursor.v)}::numeric AND ${contents.id} < ${cursor.id}))`
            );
          }
          break;
        case 'price_desc':
          orderByClause = [desc(contents.priceInr), desc(contents.id)];
          if (cursor && cursor.v !== null) {
            cursorConditions.push(
              sql`(${contents.priceInr} < ${String(cursor.v)}::numeric OR (${contents.priceInr} = ${String(cursor.v)}::numeric AND ${contents.id} < ${cursor.id}))`
            );
          }
          break;
        default:
          orderByClause = [desc(sortTimestampExpr), desc(contents.id)];
          if (cursor && typeof cursor.v === 'string') {
            cursorConditions.push(
              sql`(${sortTimestampExpr} < ${cursor.v}::timestamp OR (${sortTimestampExpr} = ${cursor.v}::timestamp AND ${contents.id} < ${cursor.id}))`
            );
          }
          break;
      }

      const fetchQuery = db
        .select({
          id: contents.id,
          title: contents.title,
          slug: contents.slug,
          authorName: contents.authorName,
          publisherName: contents.publisherName,
          shortDescription: contents.shortDescription,
          coverImageUrl: contents.coverImageUrl,
          contentType: contents.contentType,
          language: contents.language,
          priceInr: contents.priceInr,
          isFree: contents.isFree,
          isFeatured: contents.isFeatured,
          viewsCount: contents.viewsCount,
          likesCount: contents.likesCount,
          purchasesCount: contents.purchasesCount,
          avgRating: contents.avgRating,
          reviewsCount: contents.reviewsCount,
          readingTimeMins: contents.readingTimeMins,
          classLevel: contents.classLevel,
          chapter: contents.chapter,
          topic: contents.topic,
          chapterOrder: contents.chapterOrder,
          durationSeconds: contents.durationSeconds,
          studyLabel: contents.studyLabel,
          publishedAt: contents.publishedAt,
          createdAt: contents.createdAt,
          categoryName: categories.name,
          categorySlug: categories.slug,
          subjectName: subjects.name,
          creatorId: users.id,
          creatorName: sql<string>`COALESCE(NULLIF(TRIM(${contents.authorName}), ''), ${users.name})`,
        })
        .from(contents)
        .innerJoin(users, eq(contents.creatorId, users.id))
        .leftJoin(categories, eq(contents.categoryId, categories.id))
        .leftJoin(subjects, eq(contents.subjectId, subjects.id))
        .where(and(...cursorConditions))
        .orderBy(...orderByClause)
        .limit(limit + 1);

      const totalQuery = includeTotal
        ? db
            .select({ value: count() })
            .from(contents)
            .innerJoin(users, eq(contents.creatorId, users.id))
            .leftJoin(categories, eq(contents.categoryId, categories.id))
            .leftJoin(subjects, eq(contents.subjectId, subjects.id))
            .where(baseWhere)
        : Promise.resolve(null);

      const [rawRows, totalRows] = await Promise.all([fetchQuery, totalQuery]);

      const hasMore = rawRows.length > limit;
      const items = hasMore ? rawRows.slice(0, limit) : rawRows;

      let nextCursor: string | null = null;
      if (hasMore && items.length > 0) {
        const last = items[items.length - 1];
        switch (sort) {
          case 'popular':
            nextCursor = encodeFeedCursor(last.viewsCount, last.id);
            break;
          case 'highest_rated':
            nextCursor = encodeFeedCursor(last.avgRating, last.id);
            break;
          case 'price_asc':
          case 'price_desc':
            nextCursor = encodeFeedCursor(last.priceInr, last.id);
            break;
          default:
            nextCursor = encodeFeedCursor(last.publishedAt || last.createdAt, last.id);
            break;
        }
      }

      const total = totalRows ? Number(totalRows[0]?.value || 0) : null;
      const sanitizedItems = items.map((item) => ({
        ...item,
        shortDescription:
          item.shortDescription && item.shortDescription.length > 280
            ? `${item.shortDescription.slice(0, 277)}...`
            : item.shortDescription,
        coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
      }));

      return {
        items: sanitizedItems,
        total,
        limit,
        nextCursor,
        hasMore,
      };
    };

    const result = cacheKey
      ? await getOrCompute(cacheKey, 20_000, computeFeed)
      : await computeFeed();

    const hydratedItems = await attachUserLikeState(result.items || [], req.user?.id);
    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, no-cache' : 'public, max-age=20, stale-while-revalidate=60'
    );
    return res.json({
      ...result,
      items: hydratedItems,
    });
  } catch (error) {
    console.error('Search contents error:', error);
    return res.status(500).json({ error: 'Unable to search content catalog.' });
  }
});

// GET /api/catalog/contents/:slugOrId (Single-trip metadata + single-trip consolidated user state + stage timing)
router.get('/contents/:slugOrId', optionalAuth, async (req: AuthRequest, res) => {
  const reqStart = performance.now();
  let baseDbMs = 0;
  let userStateDbMs = 0;
  const requestId = req.requestId || crypto.randomUUID().slice(0, 12);

  try {
    const param = String(req.params.slugOrId).trim().slice(0, 140);
    const isNumeric = /^\d+$/.test(param);

    type BaseFileRow = {
      id: number;
      fileType: string;
      originalName: string;
      mimeType: string;
      sizeBytes: number;
      isPreview: boolean;
      externalVideoUrl: string | null;
    };

    const loadBaseDetail = async () => {
      const t0 = performance.now();
      const [row] = await db
        .select({
          content: {
            id: contents.id,
            creatorId: contents.creatorId,
            title: contents.title,
            slug: contents.slug,
            authorName: contents.authorName,
            publisherName: contents.publisherName,
            shortDescription: contents.shortDescription,
            coverImageUrl: contents.coverImageUrl,
            categoryId: contents.categoryId,
            subjectId: contents.subjectId,
            language: contents.language,
            contentType: contents.contentType,
            classLevel: contents.classLevel,
            chapter: contents.chapter,
            topic: contents.topic,
            chapterOrder: contents.chapterOrder,
            durationSeconds: contents.durationSeconds,
            studyLabel: contents.studyLabel,
            priceInr: contents.priceInr,
            isFree: contents.isFree,
            status: contents.status,
            deletedAt: contents.deletedAt,
            visibility: contents.visibility,
            viewsCount: contents.viewsCount,
            likesCount: contents.likesCount,
            purchasesCount: contents.purchasesCount,
            avgRating: contents.avgRating,
            reviewsCount: contents.reviewsCount,
            readingTimeMins: contents.readingTimeMins,
            publishedAt: contents.publishedAt,
            createdAt: contents.createdAt,
            allowDownload: contents.allowDownload,
            allowComments: contents.allowComments,
            allowReviews: contents.allowReviews,
          },
          categoryName: categories.name,
          categorySlug: categories.slug,
          subjectName: subjects.name,
          creatorName: users.name,
          creatorBio: users.bio,
          creatorAvatar: users.avatarUrl,
          creatorDisplayName: creatorProfiles.displayName,
          creatorTagline: creatorProfiles.tagline,
          creatorExpertise: creatorProfiles.expertise,
          creatorVerified: creatorProfiles.verified,
          creatorFollowerCount: creatorProfiles.followerCount,
          creatorTotalSales: creatorProfiles.totalSales,
          tagsJson: sql<string[]>`COALESCE((SELECT json_agg(t.tag) FROM content_tags t WHERE t.content_id = ${contents.id}), '[]'::json)`,
          filesJson: sql<BaseFileRow[]>`COALESCE((
            SELECT json_agg(
              json_build_object(
                'id', f.id,
                'fileType', f.file_type,
                'originalName', f.original_name,
                'mimeType', f.mime_type,
                'sizeBytes', f.size_bytes,
                'isPreview', f.is_preview,
                'externalVideoUrl', f.external_video_url
              )
              ORDER BY f.id ASC
            )
            FROM content_files f
            WHERE f.content_id = ${contents.id}
          ), '[]'::json)`,
        })
        .from(contents)
        .innerJoin(users, eq(contents.creatorId, users.id))
        .leftJoin(categories, eq(contents.categoryId, categories.id))
        .leftJoin(subjects, eq(contents.subjectId, subjects.id))
        .leftJoin(creatorProfiles, eq(creatorProfiles.userId, contents.creatorId))
        .where(isNumeric ? eq(contents.id, Number(param)) : eq(contents.slug, param))
        .limit(1);

      baseDbMs = performance.now() - t0;
      if (!row) return null;

      const parsedTags = Array.isArray(row.tagsJson) ? row.tagsJson : [];
      const parsedFiles = Array.isArray(row.filesJson) ? row.filesJson : [];

      return {
        row,
        creatorProfile: {
          displayName: row.creatorDisplayName,
          tagline: row.creatorTagline,
          expertise: row.creatorExpertise,
          verified: Boolean(row.creatorVerified),
          followerCount: Number(row.creatorFollowerCount || 0),
          totalSales: Number(row.creatorTotalSales || 0),
        },
        tags: parsedTags.map((tag) => ({ tag })),
        fileRows: parsedFiles,
      };
    };

    const detail = await getOrCompute(`catalog:detail_meta:${param}`, 30_000, loadBaseDetail);
    if (!detail) {
      return res.status(404).json({ error: 'Publication not found.', requestId });
    }

    const { row, creatorProfile, tags: tagsRows, fileRows } = detail;
    const item = row.content;

    // Warm sibling key (slug <-> id) so cross-links reuse the same metadata cache
    if (isNumeric && item.slug) {
      setCache(`catalog:detail_meta:${item.slug}`, detail, 30_000);
    } else if (!isNumeric) {
      setCache(`catalog:detail_meta:${item.id}`, detail, 30_000);
    }

    const isOwner = req.user?.id === item.creatorId;
    const isAdmin = req.user?.role === 'admin';

    if ((item.status !== 'approved' || item.deletedAt) && !isOwner && !isAdmin) {
      return res.status(404).json({ error: 'Publication is not currently available.', requestId });
    }
    if (item.visibility === 'private' && !isOwner && !isAdmin) {
      return res.status(404).json({ error: 'Publication not found.', requestId });
    }
    if (item.visibility === 'members' && !req.user && !isOwner && !isAdmin) {
      return res.status(401).json({
        error: 'This publication is exclusive to registered ScholarPress members. Please sign in to view.',
        membersOnly: true,
        requestId,
      });
    }

    // Views are ONLY counted via POST /api/catalog/views/start + /views/ping after >= 5 minutes of genuine active viewing.
    let hasPurchased = false;
    let isBookmarked = false;
    let isLiked = false;
    let isFollowingCreator = false;
    let commentRows: Array<{
      id: number;
      parentId: number | null;
      body: string;
      createdAt: Date;
      userId: number;
      userName: string;
      userRole: string;
    }> = [];
    let reviewRows: Array<{
      id: number;
      rating: number;
      title: string | null;
      body: string;
      isVerifiedPurchase: boolean;
      createdAt: Date;
      userId: number;
      userName: string;
    }> = [];
    let related: Array<{
      id: number;
      title: string;
      slug: string;
      authorName: string | null;
      publisherName: string | null;
      coverImageUrl: string | null;
      contentType: string;
      priceInr: string;
      isFree: boolean;
      viewsCount: number;
      likesCount: number;
      avgRating: string;
      publishedAt: Date | null;
      createdAt: Date;
      creatorName: string;
    }> = [];
    let bodyContent: { bodyHtml: string | null; detailedDescriptionHtml: string | null } | null = null;
    let relatedWithLikes: Array<Record<string, unknown>> = [];

    let watchProgress: {
      watchedSeconds: number;
      durationSeconds: number;
      lastPositionSeconds: number;
      progressPercent: number;
      completed: boolean;
    } | null = null;

    const loadUnlockedBody = () =>
      getOrCompute(`catalog:detail_body:${item.id}`, 30_000, async () => {
        const [b] = await db
          .select({
            bodyHtml: contents.bodyHtml,
            detailedDescriptionHtml: contents.detailedDescriptionHtml,
          })
          .from(contents)
          .where(eq(contents.id, item.id))
          .limit(1);
        return b || { bodyHtml: null, detailedDescriptionHtml: null };
      });

    const loadDiscussionAndRelated = () =>
      getOrCompute(`catalog:detail_disc:${item.id}`, 30_000, async () => {
        const [cRows, rRows, relRows] = await Promise.all([
          db
            .select({
              id: comments.id,
              parentId: comments.parentId,
              body: comments.body,
              createdAt: comments.createdAt,
              userId: users.id,
              userName: users.name,
              userRole: users.role,
            })
            .from(comments)
            .innerJoin(users, eq(comments.userId, users.id))
            .where(and(eq(comments.contentId, item.id), eq(comments.isHidden, false)))
            .orderBy(asc(comments.createdAt))
            .limit(200),
          db
            .select({
              id: reviews.id,
              rating: reviews.rating,
              title: reviews.title,
              body: reviews.body,
              isVerifiedPurchase: reviews.isVerifiedPurchase,
              createdAt: reviews.createdAt,
              userId: users.id,
              userName: users.name,
            })
            .from(reviews)
            .innerJoin(users, eq(reviews.userId, users.id))
            .where(and(eq(reviews.contentId, item.id), eq(reviews.isHidden, false)))
            .orderBy(desc(reviews.createdAt))
            .limit(100),
          db
            .select({
              id: contents.id,
              title: contents.title,
              slug: contents.slug,
              authorName: contents.authorName,
              publisherName: contents.publisherName,
              coverImageUrl: contents.coverImageUrl,
              contentType: contents.contentType,
              priceInr: contents.priceInr,
              isFree: contents.isFree,
              viewsCount: contents.viewsCount,
              likesCount: contents.likesCount,
              avgRating: contents.avgRating,
              publishedAt: contents.publishedAt,
              createdAt: contents.createdAt,
              creatorName: sql<string>`COALESCE(NULLIF(TRIM(${contents.authorName}), ''), ${users.name})`,
            })
            .from(contents)
            .innerJoin(users, eq(contents.creatorId, users.id))
            .where(
              and(
                eq(contents.status, 'approved'),
                isNull(contents.deletedAt),
                eq(contents.visibility, 'public'),
                item.categoryId ? eq(contents.categoryId, item.categoryId) : sql`true`,
                sql`${contents.id} != ${item.id}`
              )
            )
            .orderBy(desc(contents.viewsCount))
            .limit(4),
        ]);
        return { commentRows: cRows, reviewRows: rRows, related: relRows };
      });

    if (req.user) {
      const userT0 = performance.now();
      const guaranteedAccess = Boolean(item.isFree || isOwner || isAdmin);
      const cachedDisc = getCache<{
        commentRows: typeof commentRows;
        reviewRows: typeof reviewRows;
        related: typeof related;
      }>(`catalog:detail_disc:${item.id}`);
      const knownRelatedIds = cachedDisc ? cachedDisc.related.map((r) => r.id) : null;

      // Single consolidated round-trip for purchase/bookmark/like/follow/watchProgress (+ liked related IDs when disc cache is warm)
      const [stateResult, discRes, preloadedBody] = await Promise.all([
        db.execute(sql`
          SELECT
            EXISTS (
              SELECT 1 FROM purchases
              WHERE user_id = ${req.user.id} AND content_id = ${item.id} AND status = 'active'
            ) AS has_purchased,
            EXISTS (
              SELECT 1 FROM bookmarks
              WHERE user_id = ${req.user.id} AND content_id = ${item.id}
            ) AS is_bookmarked,
            EXISTS (
              SELECT 1 FROM likes
              WHERE user_id = ${req.user.id} AND content_id = ${item.id}
            ) AS is_liked,
            EXISTS (
              SELECT 1 FROM followers
              WHERE follower_id = ${req.user.id} AND creator_id = ${item.creatorId}
            ) AS is_following,
            (
              SELECT row_to_json(w)
              FROM (
                SELECT
                  watched_seconds AS "watchedSeconds",
                  duration_seconds AS "durationSeconds",
                  last_position_seconds AS "lastPositionSeconds",
                  progress_percent AS "progressPercent",
                  completed
                FROM video_watch_progress
                WHERE user_id = ${req.user.id} AND content_id = ${item.id}
                LIMIT 1
              ) w
            ) AS watch_progress,
            ${
              knownRelatedIds && knownRelatedIds.length > 0
                ? sql`COALESCE(ARRAY(SELECT l.content_id FROM likes l WHERE l.user_id = ${req.user.id} AND l.content_id = ANY(${sql.raw(`ARRAY[${knownRelatedIds.filter((id) => Number.isInteger(id) && id > 0).join(',')}]::int[]`)})), ARRAY[]::int[])`
                : sql`NULL::int[]`
            } AS liked_related_ids
        `),
        cachedDisc ? Promise.resolve(cachedDisc) : loadDiscussionAndRelated(),
        guaranteedAccess ? loadUnlockedBody() : Promise.resolve(null),
      ]);

      const st = (stateResult.rows?.[0] || {}) as Record<string, unknown>;
      hasPurchased = Boolean(st.has_purchased);
      isBookmarked = Boolean(st.is_bookmarked);
      isLiked = Boolean(st.is_liked);
      isFollowingCreator = Boolean(st.is_following);
      watchProgress = (st.watch_progress as typeof watchProgress) || null;
      commentRows = discRes.commentRows;
      reviewRows = discRes.reviewRows;
      related = discRes.related;
      bodyContent = preloadedBody;

      const mappedRelated = related.map((r) => ({
        ...r,
        coverImageUrl: resolvePublicCoverUrl(r.id, r.coverImageUrl),
      }));

      if (!guaranteedAccess && hasPurchased) {
        if (Array.isArray(st.liked_related_ids)) {
          const likedSet = new Set((st.liked_related_ids as number[]).map(Number));
          relatedWithLikes = mappedRelated.map((r) => ({ ...r, isLiked: likedSet.has(r.id) }));
          bodyContent = await loadUnlockedBody();
        } else {
          const [unlocked, hydratedRelated] = await Promise.all([
            loadUnlockedBody(),
            attachUserLikeState(mappedRelated, req.user.id),
          ]);
          bodyContent = unlocked;
          relatedWithLikes = hydratedRelated;
        }
      } else if (Array.isArray(st.liked_related_ids)) {
        const likedSet = new Set((st.liked_related_ids as number[]).map(Number));
        relatedWithLikes = mappedRelated.map((r) => ({ ...r, isLiked: likedSet.has(r.id) }));
      } else if (mappedRelated.length > 0) {
        relatedWithLikes = await attachUserLikeState(mappedRelated, req.user.id);
      }

      userStateDbMs = performance.now() - userT0;
    }

    const isAuthenticated = Boolean(req.user);
    const hasAccess = isAuthenticated && (item.isFree || isOwner || isAdmin || hasPurchased);

    const safeFiles = fileRows
      .filter((f) => f.fileType !== 'cover')
      .map((f) => {
        const allowFile = isAuthenticated && (hasAccess || f.isPreview);
        const signedToken =
          allowFile && req.user ? createSignedFileToken(f.id, req.user.id, 900) : null;
        return {
          id: f.id,
          fileType: f.fileType,
          originalName: f.originalName,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          isPreview: f.isPreview,
          locked: !allowFile,
          externalVideoUrl: allowFile
            ? normalizeExternalVideoUrl(f.externalVideoUrl) || f.externalVideoUrl
            : null,
          accessUrl: allowFile
            ? signedToken
              ? `/api/catalog/files/${f.id}?ft=${encodeURIComponent(signedToken)}`
              : `/api/catalog/files/${f.id}`
            : null,
        };
      });

    const customAuthor = (item.authorName || '').trim();
    const effectiveAuthorName = customAuthor || creatorProfile?.displayName || row.creatorName;
    const totalMs = performance.now() - reqStart;

    res.setHeader(
      'Server-Timing',
      `base;dur=${baseDbMs.toFixed(1)},user;dur=${userStateDbMs.toFixed(1)},total;dur=${totalMs.toFixed(1)}`
    );
    res.setHeader('Vary', 'Authorization');
    if (!isAuthenticated) {
      res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
    } else {
      res.setHeader('Cache-Control', 'private, no-cache');
    }

    if (totalMs > 1200) {
      console.warn(
        `[catalog:slow-detail] reqId=${requestId} slug=${item.slug} auth=${isAuthenticated} baseMs=${baseDbMs.toFixed(1)} userMs=${userStateDbMs.toFixed(1)} totalMs=${totalMs.toFixed(1)}`
      );
    }

    return res.json({
      content: {
        id: item.id,
        title: item.title,
        slug: item.slug,
        authorName: customAuthor || null,
        publisherName: (item.publisherName || '').trim() || null,
        shortDescription: item.shortDescription,
        detailedDescriptionHtml: hasAccess ? (bodyContent?.detailedDescriptionHtml ?? null) : null,
        bodyHtml: hasAccess ? (bodyContent?.bodyHtml ?? null) : null,
        previewHtml: null,
        coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
        categoryId: item.categoryId,
        categoryName: row.categoryName,
        categorySlug: row.categorySlug,
        subjectId: item.subjectId,
        subjectName: row.subjectName,
        language: item.language,
        contentType: item.contentType,
        classLevel: item.classLevel,
        chapter: item.chapter,
        topic: item.topic,
        chapterOrder: item.chapterOrder,
        durationSeconds: item.durationSeconds,
        studyLabel: item.studyLabel,
        priceInr: item.priceInr,
        isFree: item.isFree,
        status: item.status,
        viewsCount: item.viewsCount,
        likesCount: item.likesCount,
        purchasesCount: item.purchasesCount,
        avgRating: item.avgRating,
        reviewsCount: item.reviewsCount,
        readingTimeMins: item.readingTimeMins,
        publishedAt: item.publishedAt,
        createdAt: item.createdAt,
        tags: tagsRows.map((t) => t.tag),
        visibility: item.visibility,
        allowDownload: item.allowDownload,
        allowComments: item.allowComments,
        allowReviews: item.allowReviews,
        hasAccess,
        hasPurchased,
        canReview: isAuthenticated && item.allowReviews !== false && (item.isFree || hasPurchased),
      },
      creator: {
        id: item.creatorId,
        name: effectiveAuthorName,
        profileName: creatorProfile?.displayName || row.creatorName,
        bio: isAuthenticated ? row.creatorBio : null,
        avatarUrl: resolvePublicAvatarUrl(item.creatorId, row.creatorAvatar),
        tagline: creatorProfile?.tagline || null,
        expertise: creatorProfile?.expertise || null,
        verified: creatorProfile?.verified || false,
        followerCount: creatorProfile?.followerCount || 0,
        totalSales: creatorProfile?.totalSales || 0,
      },
      files: safeFiles,
      comments: isAuthenticated ? commentRows : [],
      reviews: isAuthenticated ? reviewRows : [],
      related: isAuthenticated ? relatedWithLikes : [],
      userState: {
        isBookmarked,
        isLiked,
        isFollowingCreator,
        watchProgress,
      },
    });
  } catch (error) {
    const isTransient = isTransientDbError(error);
    console.error(
      `[catalog:detail-error] reqId=${requestId} transient=${isTransient}:`,
      error instanceof Error ? error.message : error
    );
    if (isTransient) {
      return res.status(503).json({
        error: 'ScholarPress database is momentarily busy. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
        requestId,
      });
    }
    return res.status(500).json({
      error: 'Unable to load publication details.',
      code: 'DETAIL_LOAD_FAILED',
      requestId,
    });
  }
});

// POST /api/catalog/views/start (Begin a server-tracked active viewing session; 5 minutes required to count)
router.post('/views/start', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = Number(req.body?.contentId);
    if (!Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ error: 'Valid contentId is required.' });
    }

    const [contentRow] = await db
      .select({
        id: contents.id,
        creatorId: contents.creatorId,
        status: contents.status,
        deletedAt: contents.deletedAt,
        visibility: contents.visibility,
        viewsCount: contents.viewsCount,
      })
      .from(contents)
      .where(eq(contents.id, contentId))
      .limit(1);

    if (!contentRow || contentRow.status !== 'approved' || contentRow.deletedAt) {
      return res.status(404).json({ error: 'Publication not found.' });
    }

    const isOwner = req.user?.id === contentRow.creatorId;
    const isAdmin = req.user?.role === 'admin';
    if (contentRow.visibility === 'private' && !isOwner && !isAdmin) {
      return res.status(404).json({ error: 'Publication not found.' });
    }
    if (contentRow.visibility === 'members' && !req.user && !isOwner && !isAdmin) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const forceNewVisit = req.headers['x-sp-new-visit'] === '1';
    const existingCookieVisitId = !forceNewVisit ? verifySignedVisitToken(cookies[VISIT_COOKIE_NAME]) : null;
    const headerVisitRaw = typeof req.headers['x-sp-visit'] === 'string' ? req.headers['x-sp-visit'] : '';
    const existingHeaderVisitId = !forceNewVisit ? verifySignedVisitToken(headerVisitRaw) : null;

    const visitId = existingCookieVisitId || existingHeaderVisitId || crypto.randomBytes(16).toString('hex');
    const visitToken = createSignedVisitToken(visitId);
    setVisitCookieHeader(req, res, visitToken);

    const visitKey = req.user?.id ? `u:${req.user.id}:${visitId}` : `g:${visitId}`;

    const [existingCounted] = await db
      .select({ id: contentViewSessions.id, activeSeconds: contentViewSessions.activeSeconds })
      .from(contentViewSessions)
      .where(
        and(
          eq(contentViewSessions.visitKey, visitKey),
          eq(contentViewSessions.contentId, contentId),
          eq(contentViewSessions.counted, true)
        )
      )
      .limit(1);

    if (existingCounted) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        sessionId: null,
        sessionToken: null,
        visitToken,
        activeSeconds: existingCounted.activeSeconds,
        alreadyCountedInVisit: true,
        thresholdSeconds: VIEW_THRESHOLD_SECONDS,
        viewsCount: contentRow.viewsCount,
      });
    }

    const sessionToken = generateViewSessionToken();
    const sessionTokenHash = hashViewSessionToken(sessionToken);
    const visitorIdentity = req.user?.id
      ? `u:${req.user.id}`
      : `anon:${req.ip || '0.0.0.0'}:${String(req.headers['user-agent'] || '').slice(0, 120)}`;
    const visitorHash = crypto.createHash('sha256').update(visitorIdentity).digest('hex').slice(0, 24);
    const { referrerSource, referrerLabel } = resolveReferrerTelemetry(req, req.body?.src);

    const [inserted] = await db
      .insert(contentViewSessions)
      .values({
        sessionTokenHash,
        contentId,
        visitKey,
        userId: req.user?.id ?? null,
        visitorHash,
        referrerSource,
        referrerLabel,
        activeSeconds: 0,
        counted: false,
      })
      .returning({ id: contentViewSessions.id });

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      sessionId: inserted.id,
      sessionToken,
      visitToken,
      activeSeconds: 0,
      alreadyCountedInVisit: false,
      thresholdSeconds: VIEW_THRESHOLD_SECONDS,
      viewsCount: contentRow.viewsCount,
    });
  } catch (error) {
    console.error('View start error:', error);
    return res.status(500).json({ error: 'Unable to initialize viewing session.' });
  }
});

// POST /api/catalog/views/ping (Server-validated active engagement ping; counts view ONLY once >= 300s active & wall-clock)
router.post('/views/ping', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.body?.sessionId);
    const rawSessionToken = typeof req.body?.sessionToken === 'string' ? req.body.sessionToken.trim() : '';
    if (!Number.isInteger(sessionId) || sessionId <= 0 || rawSessionToken.length < 16) {
      return res.status(400).json({ error: 'Invalid view session parameters.' });
    }

    const isVisible = req.body?.isVisible === true;
    const isActive = req.body?.isActive === true;
    const rawDelta = Math.max(0, Math.min(35, Math.floor(Number(req.body?.activeDeltaSec || 0))));

    const [sessionRow] = await db
      .select()
      .from(contentViewSessions)
      .where(eq(contentViewSessions.id, sessionId))
      .limit(1);

    if (!sessionRow) {
      return res.status(404).json({ error: 'View session not found.' });
    }

    const expectedHashBuf = Buffer.from(sessionRow.sessionTokenHash, 'hex');
    const providedHashBuf = Buffer.from(hashViewSessionToken(rawSessionToken), 'hex');
    if (
      expectedHashBuf.length !== providedHashBuf.length ||
      !crypto.timingSafeEqual(expectedHashBuf, providedHashBuf)
    ) {
      return res.status(403).json({ error: 'Invalid view session token.' });
    }

    if (sessionRow.userId !== null && req.user && sessionRow.userId !== req.user.id) {
      return res.status(403).json({ error: 'Session user mismatch.' });
    }

    if (sessionRow.counted) {
      const [cRow] = await db
        .select({ viewsCount: contents.viewsCount })
        .from(contents)
        .where(eq(contents.id, sessionRow.contentId))
        .limit(1);
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        activeSeconds: sessionRow.activeSeconds,
        counted: true,
        justCounted: false,
        alreadyCountedInVisit: true,
        thresholdSeconds: VIEW_THRESHOLD_SECONDS,
        viewsCount: cRow?.viewsCount ?? 0,
      });
    }

    const now = new Date();
    const lastPingMs = new Date(sessionRow.lastPingAt).getTime();
    const startedMs = new Date(sessionRow.startedAt).getTime();
    const wallSinceLastSec = Math.max(0, (now.getTime() - lastPingMs) / 1000);
    const totalWallSinceStartSec = Math.max(0, (now.getTime() - startedMs) / 1000);

    let acceptedDelta = 0;
    if (isVisible && isActive && rawDelta > 0) {
      const serverAllowedSinceLast = Math.min(35, Math.floor(wallSinceLastSec) + 1);
      acceptedDelta = Math.min(rawDelta, serverAllowedSinceLast);
    }

    // Mathematical anti-spoof cap: cumulative activeSeconds can never exceed real wall-clock time since startedAt
    const maxPossibleActive = Math.floor(totalWallSinceStartSec);
    const newActiveSeconds = Math.max(
      sessionRow.activeSeconds,
      Math.min(maxPossibleActive, sessionRow.activeSeconds + acceptedDelta)
    );

    const qualifiesForView =
      newActiveSeconds >= VIEW_THRESHOLD_SECONDS &&
      totalWallSinceStartSec >= VIEW_THRESHOLD_SECONDS - 2;

    if (!qualifiesForView) {
      await db
        .update(contentViewSessions)
        .set({
          activeSeconds: newActiveSeconds,
          lastPingAt: now,
        })
        .where(and(eq(contentViewSessions.id, sessionId), eq(contentViewSessions.counted, false)));

      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        activeSeconds: newActiveSeconds,
        counted: false,
        justCounted: false,
        alreadyCountedInVisit: false,
        thresholdSeconds: VIEW_THRESHOLD_SECONDS,
      });
    }

    const txOutcome = await db.transaction(async (tx) => {
      const [alreadyInVisit] = await tx
        .select({ id: contentViewSessions.id })
        .from(contentViewSessions)
        .where(
          and(
            eq(contentViewSessions.visitKey, sessionRow.visitKey),
            eq(contentViewSessions.contentId, sessionRow.contentId),
            eq(contentViewSessions.counted, true)
          )
        )
        .limit(1);

      if (alreadyInVisit) {
        await tx
          .update(contentViewSessions)
          .set({ activeSeconds: newActiveSeconds, lastPingAt: now })
          .where(eq(contentViewSessions.id, sessionId));
        const [cRow] = await tx
          .select({ viewsCount: contents.viewsCount })
          .from(contents)
          .where(eq(contents.id, sessionRow.contentId))
          .limit(1);
        return {
          counted: true,
          justCounted: false,
          alreadyCountedInVisit: true,
          viewsCount: cRow?.viewsCount ?? 0,
        };
      }

      try {
        const marked = await tx
          .update(contentViewSessions)
          .set({
            activeSeconds: newActiveSeconds,
            lastPingAt: now,
            counted: true,
            countedAt: now,
          })
          .where(and(eq(contentViewSessions.id, sessionId), eq(contentViewSessions.counted, false)))
          .returning({ id: contentViewSessions.id });

        if (marked.length === 0) {
          const [cRow] = await tx
            .select({ viewsCount: contents.viewsCount })
            .from(contents)
            .where(eq(contents.id, sessionRow.contentId))
            .limit(1);
          return {
            counted: true,
            justCounted: false,
            alreadyCountedInVisit: true,
            viewsCount: cRow?.viewsCount ?? 0,
          };
        }

        const [updatedContent] = await tx
          .update(contents)
          .set({ viewsCount: sql`${contents.viewsCount} + 1` })
          .where(eq(contents.id, sessionRow.contentId))
          .returning({ viewsCount: contents.viewsCount });

        await tx.insert(contentViewEvents).values({
          contentId: sessionRow.contentId,
          userId: sessionRow.userId,
          visitorHash: sessionRow.visitorHash,
          referrerSource: sessionRow.referrerSource,
          referrerLabel: sessionRow.referrerLabel,
        });

        return {
          counted: true,
          justCounted: true,
          alreadyCountedInVisit: false,
          viewsCount: updatedContent?.viewsCount ?? 0,
        };
      } catch (err: unknown) {
        const pgCode = (err as { code?: string })?.code;
        if (pgCode === '23505') {
          const [cRow] = await tx
            .select({ viewsCount: contents.viewsCount })
            .from(contents)
            .where(eq(contents.id, sessionRow.contentId))
            .limit(1);
          return {
            counted: true,
            justCounted: false,
            alreadyCountedInVisit: true,
            viewsCount: cRow?.viewsCount ?? 0,
          };
        }
        throw err;
      }
    });

    if (txOutcome.justCounted) {
      invalidateCatalogCache();
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      activeSeconds: newActiveSeconds,
      counted: txOutcome.counted,
      justCounted: txOutcome.justCounted,
      alreadyCountedInVisit: txOutcome.alreadyCountedInVisit,
      thresholdSeconds: VIEW_THRESHOLD_SECONDS,
      viewsCount: txOutcome.viewsCount,
    });
  } catch (error) {
    console.error('View ping error:', error);
    return res.status(500).json({ error: 'Unable to update viewing session.' });
  }
});

// GET /api/catalog/files/:fileId (Protected file delivery + responsive WebP/AVIF resizing + CDN ETag caching)
router.get('/files/:fileId', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const fileId = Number(req.params.fileId);
    if (!Number.isInteger(fileId) || fileId <= 0) {
      return res.status(400).json({ error: 'Invalid file ID.' });
    }

    // Single JOIN query instead of 2 sequential queries
    const [row] = await db
      .select({
        file: contentFiles,
        content: contents,
      })
      .from(contentFiles)
      .innerJoin(contents, eq(contentFiles.contentId, contents.id))
      .where(eq(contentFiles.id, fileId))
      .limit(1);

    if (!row) {
      return res.status(404).json({ error: 'File not found.' });
    }

    const { file, content } = row;
    const isOwner = req.user?.id === content.creatorId;
    const isAdmin = req.user?.role === 'admin';
    const isCoverFile = file.fileType === 'cover';

    // SECURITY FIX: Prevent non-owners/non-admins from enumerating files of unpublished/deleted/private content
    if ((content.status !== 'approved' || Boolean(content.deletedAt)) && !isOwner && !isAdmin) {
      return res.status(404).json({ error: 'File not found.' });
    }
    if (content.visibility === 'private' && !isOwner && !isAdmin) {
      return res.status(404).json({ error: 'File not found.' });
    }

    // Strict server-side auth gate: guests may ONLY fetch approved public cover thumbnails, never study files/media
    if (!isCoverFile && !req.user) {
      return res.status(401).json({
        error: 'Authentication required. Please sign up or log in to access files and media.',
      });
    }
    if (content.visibility === 'members' && !req.user && !isOwner && !isAdmin) {
      return res.status(401).json({
        error: 'Members-only content. Please sign in to access this file.',
      });
    }

    let hasAccess =
      isCoverFile ||
      (content.isFree && Boolean(req.user)) ||
      (file.isPreview && Boolean(req.user)) ||
      isOwner ||
      isAdmin;

    if (!hasAccess && req.user) {
      const [purchase] = await db
        .select({ id: purchases.id })
        .from(purchases)
        .where(
          and(
            eq(purchases.userId, req.user.id),
            eq(purchases.contentId, content.id),
            eq(purchases.status, 'active')
          )
        )
        .limit(1);
      hasAccess = Boolean(purchase);
    }

    if (!hasAccess) {
      return res.status(403).json({
        error: 'Access denied. Purchase this publication to view or download protected files.',
      });
    }

    const isDownload = req.query.download === '1';
    if (isDownload && !isCoverFile && content.allowDownload === false && !isOwner && !isAdmin) {
      return res.status(403).json({
        error: 'Downloads have been disabled by the creator for this publication.',
      });
    }
    const shouldTrackDownload =
      isDownload &&
      !isCoverFile &&
      content.status === 'approved' &&
      !content.deletedAt &&
      !isOwner;

    const trackDownload = () => {
      if (!shouldTrackDownload) return;
      Promise.all([
        db.insert(contentDownloads).values({
          contentId: content.id,
          fileId: file.id,
          userId: req.user?.id ?? null,
        }),
        db
          .update(contents)
          .set({ downloadsCount: sql`${contents.downloadsCount} + 1` })
          .where(eq(contents.id, content.id)),
      ]).catch((err) => {
        console.warn('Download metric update skipped:', (err as Error).message);
      });
    };

    // Direct object storage redirect (Tigris / S3) with short-lived presigned GET URL
    if (file.storageProvider === 's3' && file.storageKey) {
      const safeName = file.originalName.replace(/[^a-zA-Z0-9._-]/g, '_') || 'download';
      const signed = createPresignedObjectUrl({
        method: 'GET',
        objectKey: file.storageKey,
        responseContentDisposition: `${isDownload ? 'attachment' : 'inline'}; filename="${safeName}"`,
        responseContentType: file.mimeType,
        expiresInSeconds: isDownload ? 120 : 300,
      });
      if (!signed) {
        return res.status(503).json({ error: 'Object storage is temporarily unavailable.' });
      }
      trackDownload();
      res.setHeader('Cache-Control', isCoverFile ? 'private, max-age=120' : 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      return res.redirect(302, signed.url);
    }

    const storageRoot = getStorageRoot();
    const resolvedPath = path.resolve(storageRoot, path.basename(file.storagePath));
    if (!resolvedPath.startsWith(storageRoot + path.sep)) {
      return res.status(404).json({ error: 'Stored file asset is unavailable.' });
    }
    try {
      await fs.promises.access(resolvedPath, fs.constants.R_OK);
    } catch {
      return res.status(404).json({ error: 'Stored file asset is unavailable.' });
    }

    trackDownload();

    const isOptimizableImage =
      !isDownload &&
      file.mimeType.startsWith('image/') &&
      file.mimeType !== 'image/gif';

    let deliverPath = resolvedPath;
    let deliverMime = file.mimeType;

    if (isOptimizableImage) {
      const reqWidth = normalizeRequestedWidth(req.query.w);
      const reqFmt = negotiateImageFormat(req.headers.accept, req.query.fmt as string | undefined);
      if (reqWidth || reqFmt) {
        try {
          const variant = await getOrCreateOptimizedImageVariant({
            sourcePath: resolvedPath,
            cacheStem: file.storagePath,
            width: reqWidth,
            format: reqFmt || 'webp',
          });
          deliverPath = variant.filePath;
          deliverMime = variant.contentType;
        } catch (optErr) {
          console.warn('Image optimization fallback to original:', (optErr as Error).message);
        }
      }
    }

    const stat = await fs.promises.stat(deliverPath);
    const etag = `"${crypto
      .createHash('md5')
      .update(`${file.id}:${path.basename(deliverPath)}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')}"`;

    res.setHeader('ETag', etag);
    res.setHeader('Vary', 'Accept');
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', deliverMime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Cache-Control',
      isCoverFile || content.isFree
        ? 'public, max-age=2592000, stale-while-revalidate=86400'
        : 'private, max-age=300'
    );
    const disposition = isDownload ? 'attachment' : 'inline';
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${file.originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`
    );

    return res.sendFile(deliverPath);
  } catch (error) {
    const requestId = req.requestId || '';
    const isTransient = isTransientDbError(error);
    console.error(
      `[catalog:file-error] reqId=${requestId} transient=${isTransient}:`,
      error instanceof Error ? error.message : error
    );
    if (isTransient) {
      return res.status(503).json({
        error: 'Storage or database service is temporarily busy. Please retry.',
        code: 'STORAGE_OR_DB_UNAVAILABLE',
        retryable: true,
        requestId,
      });
    }
    return res.status(500).json({ error: 'Unable to deliver requested file.', requestId });
  }
});

interface CoverMetaCacheEntry {
  creatorId: number;
  isPublicApproved: boolean;
  isDataUri: boolean;
  hash8?: string;
  sourceExt?: string;
  redirectUrl?: string;
}

interface AvatarMetaCacheEntry {
  isDataUri: boolean;
  hash8?: string;
  sourceExt?: string;
  redirectUrl?: string;
  s3ObjectKey?: string;
}

// GET /api/catalog/covers/:id (Optimized WebP/AVIF cover delivery for data:image covers + safe URL redirect)
router.get('/covers/:id', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = Number(req.params.id);
    if (!Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ error: 'Invalid content ID.' });
    }

    const reqWidth = normalizeRequestedWidth(req.query.w);
    const reqFmt = negotiateImageFormat(req.headers.accept, req.query.fmt as string | undefined);

    const metaKey = `catalog:cover_meta:${contentId}`;
    const cachedMeta = getCache<CoverMetaCacheEntry>(metaKey);

    let variant: { filePath: string; contentType: string } | null = null;
    let isPublicApproved = false;

    if (cachedMeta) {
      const isOwner = req.user?.id === cachedMeta.creatorId;
      const isAdmin = req.user?.role === 'admin';
      isPublicApproved = cachedMeta.isPublicApproved;

      if (!isPublicApproved && !isOwner && !isAdmin) {
        return res.status(404).json({ error: 'Cover image not found.' });
      }

      if (!cachedMeta.isDataUri && cachedMeta.redirectUrl) {
        res.setHeader(
          'Cache-Control',
          isPublicApproved ? 'public, max-age=3600, stale-while-revalidate=86400' : 'private, max-age=300'
        );
        return res.redirect(302, cachedMeta.redirectUrl);
      }

      if (cachedMeta.isDataUri && cachedMeta.hash8 && cachedMeta.sourceExt) {
        variant = findCachedDataUriVariant({
          cacheStem: `cover-${contentId}-${cachedMeta.hash8}`,
          width: reqWidth,
          format: reqFmt,
          sourceExt: cachedMeta.sourceExt,
        });
      }
    }

    if (!variant) {
      const [row] = await db
        .select({
          id: contents.id,
          creatorId: contents.creatorId,
          status: contents.status,
          visibility: contents.visibility,
          deletedAt: contents.deletedAt,
          coverImageUrl: contents.coverImageUrl,
        })
        .from(contents)
        .where(eq(contents.id, contentId))
        .limit(1);

      if (!row || !row.coverImageUrl) {
        return res.status(404).json({ error: 'Cover image not found.' });
      }

      const isOwner = req.user?.id === row.creatorId;
      const isAdmin = req.user?.role === 'admin';
      isPublicApproved = row.status === 'approved' && !row.deletedAt && row.visibility !== 'private';

      if (!isPublicApproved && !isOwner && !isAdmin) {
        return res.status(404).json({ error: 'Cover image not found.' });
      }

      const rawCover = row.coverImageUrl.trim();
      if (!rawCover.startsWith('data:image/')) {
        if (rawCover.startsWith(`/api/catalog/covers/${row.id}`)) {
          return res.status(404).json({ error: 'Cover image not found.' });
        }
        setCache<CoverMetaCacheEntry>(
          metaKey,
          { creatorId: row.creatorId, isPublicApproved, isDataUri: false, redirectUrl: rawCover },
          120_000
        );
        res.setHeader(
          'Cache-Control',
          isPublicApproved ? 'public, max-age=3600, stale-while-revalidate=86400' : 'private, max-age=300'
        );
        return res.redirect(302, rawCover);
      }

      const hash8 = crypto.createHash('sha1').update(rawCover).digest('hex').slice(0, 8);
      const sourceInfo = getDataUriSourceExt(rawCover);
      variant = await getOrCreateDataUriVariant({
        dataUri: rawCover,
        cacheStem: `cover-${row.id}-${hash8}`,
        width: reqWidth,
        format: reqFmt,
      });

      if (sourceInfo) {
        setCache<CoverMetaCacheEntry>(
          metaKey,
          {
            creatorId: row.creatorId,
            isPublicApproved,
            isDataUri: true,
            hash8,
            sourceExt: sourceInfo.ext,
          },
          120_000
        );
      }
    }

    const stat = await fs.promises.stat(variant.filePath);
    const etag = `"${crypto
      .createHash('md5')
      .update(`cover:${contentId}:${path.basename(variant.filePath)}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')}"`;

    res.setHeader('ETag', etag);
    res.setHeader('Vary', 'Accept');
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', variant.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const hasVersionHash = typeof req.query.v === 'string' && /^[a-f0-9]{6,16}$/i.test(req.query.v);
    res.setHeader(
      'Cache-Control',
      isPublicApproved
        ? hasVersionHash
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=604800, stale-while-revalidate=86400'
        : 'private, max-age=300'
    );
    return res.sendFile(variant.filePath);
  } catch (error) {
    const isTransient = isTransientDbError(error);
    console.error(
      `[catalog:cover-error] reqId=${req.requestId || ''} transient=${isTransient}:`,
      error instanceof Error ? error.message : error
    );
    if (isTransient) {
      return res.status(503).json({ error: 'Cover service temporarily busy.', retryable: true });
    }
    return res.status(404).json({ error: 'Cover image unavailable.' });
  }
});

// GET /api/catalog/avatars/:id (Optimized WebP/AVIF avatar delivery)
router.get('/avatars/:id', async (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Invalid user ID.' });
    }

    const wantFull = String(req.query.full || '') === '1';
    const reqWidth = wantFull ? null : normalizeRequestedWidth(req.query.w || 320);
    const reqFmt = wantFull ? null : negotiateImageFormat(req.headers.accept, req.query.fmt as string | undefined);

    const metaKey = `catalog:avatar_meta:${userId}`;
    const cachedMeta = getCache<AvatarMetaCacheEntry>(metaKey);
    let variant: { filePath: string; contentType: string } | null = null;

    if (cachedMeta) {
      if (cachedMeta.s3ObjectKey && isOwnedSafeAvatarKey(userId, cachedMeta.s3ObjectKey)) {
        const signed = createPresignedObjectUrl({
          method: 'GET',
          objectKey: cachedMeta.s3ObjectKey,
          responseContentType: getAvatarContentTypeFromKey(cachedMeta.s3ObjectKey),
          expiresInSeconds: 120,
        });
        if (!signed) {
          return res.status(503).json({ error: 'Object storage is temporarily unavailable.' });
        }
        res.setHeader('Cache-Control', 'private, max-age=60');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        return res.redirect(302, signed.url);
      }
      if (!cachedMeta.isDataUri && cachedMeta.redirectUrl) {
        res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
        return res.redirect(302, cachedMeta.redirectUrl);
      }
      if (cachedMeta.isDataUri && cachedMeta.hash8 && cachedMeta.sourceExt) {
        variant = findCachedDataUriVariant({
          cacheStem: `avatar-${userId}-${cachedMeta.hash8}`,
          width: reqWidth,
          format: reqFmt,
          sourceExt: cachedMeta.sourceExt,
        });
      }
    }

    if (!variant) {
      const [userRow] = await db
        .select({
          id: users.id,
          status: users.status,
          avatarUrl: users.avatarUrl,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!userRow || userRow.status !== 'active' || !userRow.avatarUrl) {
        return res.status(404).json({ error: 'Avatar not found.' });
      }

      const rawAvatar = userRow.avatarUrl.trim();
      const s3Key = extractCustomS3AvatarKey(rawAvatar);
      if (s3Key) {
        if (!isOwnedSafeAvatarKey(userRow.id, s3Key)) {
          return res.status(404).json({ error: 'Avatar not found.' });
        }
        const signed = createPresignedObjectUrl({
          method: 'GET',
          objectKey: s3Key,
          responseContentType: getAvatarContentTypeFromKey(s3Key),
          expiresInSeconds: 120,
        });
        if (!signed) {
          return res.status(503).json({ error: 'Object storage is temporarily unavailable.' });
        }
        setCache<AvatarMetaCacheEntry>(
          metaKey,
          { isDataUri: false, s3ObjectKey: s3Key },
          120_000
        );
        res.setHeader('Cache-Control', 'private, max-age=60');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        return res.redirect(302, signed.url);
      }

      if (!rawAvatar.startsWith('data:image/')) {
        if (rawAvatar.startsWith(`/api/catalog/avatars/${userRow.id}`)) {
          return res.status(404).json({ error: 'Avatar not found.' });
        }
        setCache<AvatarMetaCacheEntry>(
          metaKey,
          { isDataUri: false, redirectUrl: rawAvatar },
          120_000
        );
        res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
        return res.redirect(302, rawAvatar);
      }

      const hash8 = crypto.createHash('sha1').update(rawAvatar).digest('hex').slice(0, 8);
      const sourceInfo = getDataUriSourceExt(rawAvatar);
      variant = await getOrCreateDataUriVariant({
        dataUri: rawAvatar,
        cacheStem: `avatar-${userRow.id}-${hash8}`,
        width: reqWidth,
        format: reqFmt,
      });

      if (sourceInfo) {
        setCache<AvatarMetaCacheEntry>(
          metaKey,
          { isDataUri: true, hash8, sourceExt: sourceInfo.ext },
          120_000
        );
      }
    }

    const stat = await fs.promises.stat(variant.filePath);
    const etag = `"${crypto
      .createHash('md5')
      .update(`avatar:${userId}:${path.basename(variant.filePath)}:${stat.size}:${stat.mtimeMs}`)
      .digest('hex')}"`;

    res.setHeader('ETag', etag);
    res.setHeader('Vary', 'Accept');
    if (req.headers['if-none-match'] === etag) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', variant.contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const hasAvatarVersion = typeof req.query.v === 'string' && /^[a-f0-9]{6,16}$/i.test(req.query.v);
    res.setHeader(
      'Cache-Control',
      hasAvatarVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=604800, stale-while-revalidate=86400'
    );
    return res.sendFile(variant.filePath);
  } catch (error) {
    const isTransient = isTransientDbError(error);
    console.error(
      `[catalog:avatar-error] transient=${isTransient}:`,
      error instanceof Error ? error.message : error
    );
    if (isTransient) {
      return res.status(503).json({ error: 'Avatar service temporarily busy.', retryable: true });
    }
    return res.status(404).json({ error: 'Avatar unavailable.' });
  }
});

// GET /api/catalog/creators (Public directory — cached 45s)
router.get('/creators', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const payload = await getOrCompute('catalog:creators', 45_000, async () => {
      const [rows, counts] = await Promise.all([
        db
          .select({
            id: users.id,
            name: users.name,
            bio: users.bio,
            avatarUrl: users.avatarUrl,
            displayName: creatorProfiles.displayName,
            tagline: creatorProfiles.tagline,
            expertise: creatorProfiles.expertise,
            verified: creatorProfiles.verified,
            followerCount: creatorProfiles.followerCount,
            totalSales: creatorProfiles.totalSales,
          })
          .from(creatorProfiles)
          .innerJoin(users, eq(creatorProfiles.userId, users.id))
          .where(eq(users.status, 'active'))
          .orderBy(desc(creatorProfiles.followerCount), desc(creatorProfiles.totalSales))
          .limit(100),
        db
          .select({ creatorId: contents.creatorId, total: count() })
          .from(contents)
          .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
          .groupBy(contents.creatorId),
      ]);
      const countMap = new Map(counts.map((c) => [c.creatorId, Number(c.total)]));
      return {
        creators: rows.map((r) => ({
          ...r,
          avatarUrl: resolvePublicAvatarUrl(r.id, r.avatarUrl),
          publishedCount: countMap.get(r.id) || 0,
        })),
      };
    });

    res.setHeader(
      'Cache-Control',
      req.user ? 'private, max-age=30' : 'public, max-age=30, stale-while-revalidate=120'
    );
    return res.json(payload);
  } catch (error) {
    console.error('Creators directory error:', error);
    return res.status(500).json({ error: 'Unable to load creators directory.' });
  }
});

// GET /api/catalog/creators/:id (Public creator profile — parallelized)
router.get('/creators/:id', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const creatorId = Number(req.params.id);
    if (!Number.isInteger(creatorId) || creatorId <= 0) {
      return res.status(400).json({ error: 'Invalid creator ID.' });
    }

    const [creatorRows, works, followRows] = await Promise.all([
      db
        .select({
          id: users.id,
          name: users.name,
          bio: users.bio,
          avatarUrl: users.avatarUrl,
          createdAt: users.createdAt,
          displayName: creatorProfiles.displayName,
          tagline: creatorProfiles.tagline,
          expertise: creatorProfiles.expertise,
          verified: creatorProfiles.verified,
          followerCount: creatorProfiles.followerCount,
          totalSales: creatorProfiles.totalSales,
        })
        .from(users)
        .leftJoin(creatorProfiles, eq(creatorProfiles.userId, users.id))
        .where(eq(users.id, creatorId))
        .limit(1),
      db
        .select({
          id: contents.id,
          title: contents.title,
          slug: contents.slug,
          authorName: contents.authorName,
          publisherName: contents.publisherName,
          shortDescription: contents.shortDescription,
          coverImageUrl: contents.coverImageUrl,
          contentType: contents.contentType,
          language: contents.language,
          priceInr: contents.priceInr,
          isFree: contents.isFree,
          viewsCount: contents.viewsCount,
          likesCount: contents.likesCount,
          avgRating: contents.avgRating,
          reviewsCount: contents.reviewsCount,
          readingTimeMins: contents.readingTimeMins,
          publishedAt: contents.publishedAt,
          createdAt: contents.createdAt,
          categoryName: categories.name,
        })
        .from(contents)
        .leftJoin(categories, eq(contents.categoryId, categories.id))
        .where(
          and(
            eq(contents.creatorId, creatorId),
            eq(contents.status, 'approved'),
            isNull(contents.deletedAt),
            req.user ? ne(contents.visibility, 'private') : eq(contents.visibility, 'public')
          )
        )
        .orderBy(desc(contents.publishedAt))
        .limit(60),
      req.user
        ? db
            .select({ id: followers.id })
            .from(followers)
            .where(and(eq(followers.followerId, req.user.id), eq(followers.creatorId, creatorId)))
            .limit(1)
        : Promise.resolve([]),
    ]);

    const creator = creatorRows[0];
    if (!creator) {
      return res.status(404).json({ error: 'Creator profile not found.' });
    }

    const fallbackName = creator.displayName || creator.name;
    const enrichedWorks = await attachUserLikeState(
      works.map((w) => ({
        ...w,
        shortDescription:
          w.shortDescription && w.shortDescription.length > 280
            ? `${w.shortDescription.slice(0, 277)}...`
            : w.shortDescription,
        coverImageUrl: resolvePublicCoverUrl(w.id, w.coverImageUrl),
        creatorName: (w.authorName || '').trim() || fallbackName,
      })),
      req.user?.id
    );

    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, no-cache' : 'public, max-age=20, stale-while-revalidate=60'
    );
    return res.json({
      creator: {
        ...creator,
        avatarUrl: resolvePublicAvatarUrl(creator.id, creator.avatarUrl),
      },
      contents: enrichedWorks,
      isFollowing: followRows.length > 0,
    });
  } catch (error) {
    console.error('Creator profile error:', error);
    return res.status(500).json({ error: 'Unable to load creator profile.' });
  }
});

// POST /api/catalog/contact
router.post('/contact', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 100);
    const email = String(req.body?.email || '').trim().slice(0, 150);
    const subject = String(req.body?.subject || '').trim().slice(0, 180);
    const message = String(req.body?.message || '').trim().slice(0, 4000);

    if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || subject.length < 3 || message.length < 10) {
      return res.status(400).json({ error: 'Please complete all fields with a detailed message.' });
    }

    await db.insert(contactMessages).values({ name, email, subject, message });
    return res.status(201).json({ message: 'Thank you. Your inquiry has been received by our editorial team.' });
  } catch (error) {
    console.error('Contact form error:', error);
    return res.status(500).json({ error: 'Unable to submit inquiry right now.' });
  }
});

export default router;
