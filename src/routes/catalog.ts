import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { isTransientDbError } from '../lib/db-errors.ts';
import { hasActivePurchaseMongo } from '../db/mongo/repositories/finance.ts';
import {
  AdminValidationError,
  createContactMessageMongo,
  isMongoAdminUnavailableError,
} from '../db/mongo/repositories/admin.ts';
import { isMongoAuthUnavailableError } from '../db/mongo/repositories/auth.ts';
import {
  getCreatorDetailMongo,
  getHomeCatalogMongo,
  isMongoCatalogUnavailableError,
  listCatalogContentsMongo,
  listCategoriesWithCountsMongo,
  listCreatorsDirectoryMongo,
} from '../db/mongo/repositories/catalog.ts';
import {
  attachUserLikeStateMongo,
  getContentSocialStateMongo,
  getUserContentReactionMongo,
  isMongoCommunityUnavailableError,
  isUserFollowingCreatorMongo,
  listContentCommentsMongo,
  listContentReviewsMongo,
} from '../db/mongo/repositories/community.ts';
import {
  getContentCoverMetaMongo,
  getContentFileWithContentMongo,
  getPublicContentDetailMetaMongo,
  isMongoContentUnavailableError,
  pingContentViewSessionMongo,
  recordContentDownloadMongo,
  startContentViewSessionMongo,
} from '../db/mongo/repositories/content.ts';
import { getWatchProgressMongo } from '../db/mongo/repositories/discovery.ts';
import {
  isMongoSearchUnavailableError,
  logSearchHistoryEntryMongo,
  runSmartSearchMongo,
} from '../db/mongo/repositories/search.ts';
import { getUserAvatarMetaMongo, getUserWithProfilesMongo } from '../db/mongo/repositories/users.ts';
import { getCache, getOrCompute, invalidateCatalogCache, setCache } from '../lib/cache.ts';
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
import { optionalAuth, type AuthRequest } from '../middleware/auth.ts';

const router = Router();
const VIEW_THRESHOLD_SECONDS = 3;
const VISIT_COOKIE_NAME = 'sp_visit';

const viewRateBuckets = new Map<string, number[]>();
const VIEW_RATE_WINDOW_MS = 60_000;
const VIEW_START_MAX_PER_WINDOW = 60;
const VIEW_PING_MAX_PER_WINDOW = 120;

const BOT_UA_RE = /bot|crawler|spider|slurp|headlesschrome|lighthouse|pingdom|uptimerobot|curl\/|wget\/|python-requests/i;

function isLikelyPrefetchOrBot(req: import('express').Request): boolean {
  const purpose = String(req.headers.purpose || req.headers['x-purpose'] || '').toLowerCase();
  const secPurpose = String(req.headers['sec-purpose'] || req.headers['sec-moz'] || '').toLowerCase();
  if (purpose.includes('prefetch') || purpose.includes('preview') || secPurpose.includes('prefetch')) {
    return true;
  }
  const ua = String(req.headers['user-agent'] || '');
  if (ua && BOT_UA_RE.test(ua)) return true;
  return false;
}

function checkViewRateLimit(key: string, maxRequests: number): boolean {
  const now = Date.now();
  const existing = (viewRateBuckets.get(key) || []).filter((ts) => now - ts < VIEW_RATE_WINDOW_MS);
  if (existing.length >= maxRequests) {
    viewRateBuckets.set(key, existing);
    return false;
  }
  existing.push(now);
  viewRateBuckets.set(key, existing);
  if (viewRateBuckets.size > 5000) {
    for (const [k, list] of viewRateBuckets.entries()) {
      if (!list.length || now - list[list.length - 1] >= VIEW_RATE_WINDOW_MS) {
        viewRateBuckets.delete(k);
      }
    }
  }
  return true;
}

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

async function buildHomeCatalogMongoPayload() {
  const payload = await getHomeCatalogMongo();
  return {
    ...payload,
    trending: payload.trending.map((item) => ({
      ...item,
      shortDescription:
        item.shortDescription && item.shortDescription.length > 260
          ? `${item.shortDescription.slice(0, 257)}...`
          : item.shortDescription,
      coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
      creatorAvatar: resolvePublicAvatarUrl(item.creatorId, item.creatorAvatar ?? null),
    })),
  };
}

export async function warmHomeCache(): Promise<void> {
  try {
    const payload = await buildHomeCatalogMongoPayload();
    setCache('catalog:mongo:home', payload, 60_000);
  } catch (err) {
    console.warn('Home cache warmup skipped:', (err as Error).message);
  }
}

// GET /api/catalog/home (Single-flight deduplicated + 60s TTL cache + per-user like hydration)
router.get('/home', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const payload = await getOrCompute('catalog:mongo:home', 60_000, buildHomeCatalogMongoPayload);
    const hydratedTrending = await attachUserLikeStateMongo(payload.trending || [], req.user?.id);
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
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({ error: 'Catalog service temporarily unavailable.', retryable: true });
    }
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Home catalog error:', error);
    return res.status(500).json({ error: 'Unable to load homepage catalog.' });
  }
});

// GET /api/catalog/categories (Publicly browsable — Single-flight deduplicated + 90s TTL cache)
router.get('/categories', optionalAuth, async (_req, res) => {
  try {
    const payload = await getOrCompute('catalog:mongo:categories', 90_000, () =>
      listCategoriesWithCountsMongo()
    );
    res.setHeader('Cache-Control', 'public, max-age=45, stale-while-revalidate=120');
    return res.json(payload);
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({ error: 'Catalog service temporarily unavailable.', retryable: true });
    }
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

      const smartParams = {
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
      };

      let smart: Awaited<ReturnType<typeof runSmartSearchMongo>>;
      let externalRes: { enabled: boolean; items: unknown[] };
      try {
        [smart, externalRes] = await Promise.all([
          runSmartSearchMongo(smartParams, req.user?.id),
          includeExternal
            ? searchExternalEducationalVideos(q, 4)
            : Promise.resolve({ enabled: isYouTubeDiscoveryConfigured(), items: [] }),
        ]);
      } catch (searchErr) {
        if (isMongoSearchUnavailableError(searchErr)) {
          return res.status(503).json({
            error: 'Search service is temporarily unavailable. Please retry.',
            code: 'DB_UNAVAILABLE',
            retryable: true,
          });
        }
        throw searchErr;
      }

      let historyEntryId: number | null = null;
      if (q.length >= 2 && req.user?.id && offset === 0 && req.query.log !== '0') {
        const filters = Object.fromEntries(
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
        );
        try {
          historyEntryId = await logSearchHistoryEntryMongo({
            userId: req.user.id,
            query: q,
            filters,
            resultsCount: smart.total,
          });
        } catch (histErr) {
          if (isMongoSearchUnavailableError(histErr)) {
            return res.status(503).json({
              error: 'Search service is temporarily unavailable. Please retry.',
              code: 'DB_UNAVAILABLE',
              retryable: true,
            });
          }
          throw histErr;
        }
      }

      const hydratedSmartItems = await attachUserLikeStateMongo(smart.items || [], req.user?.id);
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
    const cacheKey = `catalog:mongo:feed:${authTier}:${categorySlug}:${subjectSlug}:${contentType}:${language}:${pricing}:${sort}:${limit}:${cursorRaw || 'first'}:${includeTotal ? '1' : '0'}`;

    const mongoResult = await getOrCompute(cacheKey, 20_000, async () => {
      const resData = await listCatalogContentsMongo({
        category: categorySlug,
        subject: subjectSlug,
        contentType,
        language,
        pricing,
        sort,
        limit,
        cursor,
        includeTotal,
        isAuthenticated: Boolean(req.user),
      });
      return {
        ...resData,
        items: resData.items.map((item) => ({
          ...item,
          shortDescription:
            item.shortDescription && item.shortDescription.length > 280
              ? `${item.shortDescription.slice(0, 277)}...`
              : item.shortDescription,
          coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
        })),
      };
    });

    const hydratedMongoItems = await attachUserLikeStateMongo(mongoResult.items || [], req.user?.id);
    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, no-cache' : 'public, max-age=20, stale-while-revalidate=60'
    );
    return res.json({
      ...mongoResult,
      items: hydratedMongoItems,
    });
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({ error: 'Catalog service temporarily unavailable.', retryable: true });
    }
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Search contents error:', error);
    return res.status(500).json({ error: 'Unable to search content catalog.' });
  }
});

// GET /api/catalog/contents/:slugOrId (Single-trip metadata + consolidated user state + stage timing)
router.get('/contents/:slugOrId', optionalAuth, async (req: AuthRequest, res) => {
  const reqStart = performance.now();
  let baseDbMs = 0;
  let userStateDbMs = 0;
  const requestId = req.requestId || crypto.randomUUID().slice(0, 12);

  try {
    const param = String(req.params.slugOrId).trim().slice(0, 140);
    const isNumeric = /^\d+$/.test(param);

    const baseStart = performance.now();
    const detail = await getOrCompute(`catalog:mongo:detail_meta:${param}`, 30_000, () =>
      getPublicContentDetailMetaMongo(param)
    );
    baseDbMs = performance.now() - baseStart;

    if (!detail) {
      return res.status(404).json({ error: 'Publication not found.', requestId });
    }
    const item = detail.content;
    if (isNumeric && item.slug) {
      setCache(`catalog:mongo:detail_meta:${item.slug}`, detail, 30_000);
    } else if (!isNumeric) {
      setCache(`catalog:mongo:detail_meta:${item.id}`, detail, 30_000);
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

    const isAuthenticated = Boolean(req.user);
    const baseRelated = isAuthenticated
      ? detail.related.map((r) => ({
          ...r,
          coverImageUrl: resolvePublicCoverUrl(r.id, r.coverImageUrl),
        }))
      : [];

    const creatorHandlePromise = getOrCompute(
      `catalog:mongo:creator_handle:${item.creatorId}`,
      60_000,
      async () => {
        try {
          const resMeta = await getUserWithProfilesMongo(item.creatorId);
          const raw = String(resMeta?.user?.username || '').trim().replace(/^@+/, '');
          return raw || null;
        } catch {
          return null;
        }
      }
    );

    const userStart = performance.now();
    const [creatorUsername, hasPurchased, commentRows, reviewRows, socialState, userReaction, watchProgressDoc, relatedMapped] =
      isAuthenticated
        ? await Promise.all([
            creatorHandlePromise,
            !item.isFree && !isOwner && !isAdmin
              ? hasActivePurchaseMongo(req.user!.id, item.id)
              : Promise.resolve(false),
            listContentCommentsMongo(item.id, { limit: 200 }),
            listContentReviewsMongo(item.id, { limit: 100 }),
            getContentSocialStateMongo(req.user!.id, item.id, item.creatorId),
            getUserContentReactionMongo(req.user!.id, item.id),
            getWatchProgressMongo(req.user!.id, item.id),
            attachUserLikeStateMongo(baseRelated, req.user!.id),
          ])
        : await Promise.all([
            creatorHandlePromise,
            Promise.resolve(false),
            Promise.resolve([] as Awaited<ReturnType<typeof listContentCommentsMongo>>),
            Promise.resolve([] as Awaited<ReturnType<typeof listContentReviewsMongo>>),
            Promise.resolve({ isBookmarked: false, isLiked: false, isFollowingCreator: false }),
            Promise.resolve(null as 'like' | 'dislike' | null),
            Promise.resolve(null),
            Promise.resolve(baseRelated.map((r) => ({ ...r, isLiked: false }))),
          ]);
    userStateDbMs = performance.now() - userStart;

    const watchProgress = watchProgressDoc
      ? {
          watchedSeconds: watchProgressDoc.watchedSeconds,
          durationSeconds: watchProgressDoc.durationSeconds,
          lastPositionSeconds: watchProgressDoc.lastPositionSeconds,
          progressPercent: watchProgressDoc.progressPercent,
          completed: watchProgressDoc.completed,
        }
      : null;

    const hasAccess = isAuthenticated && (item.isFree || isOwner || isAdmin || hasPurchased);
    const safeFiles = detail.fileRows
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
    const effectiveAuthorName =
      customAuthor || detail.creatorProfile.displayName || detail.creatorName;
    const totalMs = performance.now() - reqStart;

    res.setHeader(
      'Server-Timing',
      `base;dur=${baseDbMs.toFixed(1)},user;dur=${userStateDbMs.toFixed(1)},total;dur=${totalMs.toFixed(1)}`
    );
    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      isAuthenticated ? 'private, no-cache' : 'public, max-age=15, stale-while-revalidate=60'
    );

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
        detailedDescriptionHtml: hasAccess ? item.detailedDescriptionHtml ?? null : null,
        bodyHtml: hasAccess ? item.bodyHtml ?? null : null,
        previewHtml: null,
        coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
        categoryId: item.categoryId,
        categoryName: detail.categoryName,
        categorySlug: detail.categorySlug,
        subjectId: item.subjectId,
        subjectName: detail.subjectName,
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
        tags: detail.tags.map((t) => t.tag),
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
        username: creatorUsername,
        profileName: detail.creatorProfile.displayName || detail.creatorName,
        bio: isAuthenticated ? detail.creatorBio : null,
        avatarUrl: resolvePublicAvatarUrl(item.creatorId, detail.creatorAvatar),
        tagline: detail.creatorProfile.tagline || null,
        expertise: detail.creatorProfile.expertise || null,
        verified: detail.creatorProfile.verified,
        followerCount: detail.creatorProfile.followerCount,
        totalSales: detail.creatorProfile.totalSales,
      },
      files: safeFiles,
      comments: commentRows,
      reviews: reviewRows,
      related: relatedMapped,
      userState: {
        isBookmarked: socialState.isBookmarked,
        isLiked: userReaction === 'like' || (!userReaction && socialState.isLiked),
        isDisliked: userReaction === 'dislike',
        reaction: userReaction,
        isFollowingCreator: socialState.isFollowingCreator,
        watchProgress,
      },
    });
  } catch (error) {
    if (isMongoContentUnavailableError(error)) {
      return res.status(503).json({ error: 'Publication service temporarily unavailable.', retryable: true });
    }
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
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

// POST /api/catalog/views/start (Begin a server-tracked qualified viewing session; ~3s active engagement required)
router.post('/views/start', optionalAuth, async (req: AuthRequest, res) => {
  try {
    if (isLikelyPrefetchOrBot(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        sessionId: null,
        sessionToken: null,
        activeSeconds: 0,
        alreadyCountedInVisit: true,
        skipped: true,
        thresholdSeconds: VIEW_THRESHOLD_SECONDS,
      });
    }

    const contentId = Number(req.body?.contentId);
    if (!Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ error: 'Valid contentId is required.' });
    }

    const rateKey = `start:${req.user?.id ? `u:${req.user.id}` : req.ip || 'anon'}`;
    if (!checkViewRateLimit(rateKey, VIEW_START_MAX_PER_WINDOW)) {
      return res.status(429).json({ error: 'Too many view session requests.' });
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
    const sessionToken = generateViewSessionToken();
    const sessionTokenHash = hashViewSessionToken(sessionToken);
    const visitorIdentity = req.user?.id
      ? `u:${req.user.id}`
      : `anon:${req.ip || '0.0.0.0'}:${String(req.headers['user-agent'] || '').slice(0, 120)}`;
    const visitorHash = crypto.createHash('sha256').update(visitorIdentity).digest('hex').slice(0, 24);
    const { referrerSource, referrerLabel } = resolveReferrerTelemetry(req, req.body?.src);
    const result = await startContentViewSessionMongo({
      contentId,
      visitKey,
      sessionTokenHash,
      userId: req.user?.id ?? null,
      visitorHash,
      referrerSource,
      referrerLabel,
      actorUserId: req.user?.id ?? null,
      actorRole: req.user?.role ?? null,
    });
    if (result.kind === 'not_found') {
      return res.status(404).json({ error: 'Publication not found.' });
    }
    if (result.kind === 'auth_required') {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    if (result.kind === 'already_counted') {
      return res.json({
        sessionId: null,
        sessionToken: null,
        visitToken,
        activeSeconds: result.activeSeconds,
        alreadyCountedInVisit: true,
        thresholdSeconds: VIEW_THRESHOLD_SECONDS,
        viewsCount: result.viewsCount,
      });
    }
    return res.json({
      sessionId: result.sessionId,
      sessionToken,
      visitToken,
      activeSeconds: 0,
      alreadyCountedInVisit: false,
      thresholdSeconds: VIEW_THRESHOLD_SECONDS,
      viewsCount: result.viewsCount,
    });
  } catch (error) {
    if (isMongoContentUnavailableError(error)) {
      return res.status(503).json({ error: 'View tracking temporarily unavailable.', retryable: true });
    }
    console.error('View start error:', error);
    return res.status(500).json({ error: 'Unable to initialize viewing session.' });
  }
});

// POST /api/catalog/views/ping (Server-validated active engagement ping; counts view ONLY once >= threshold active & wall-clock)
router.post('/views/ping', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.body?.sessionId);
    const rawSessionToken = typeof req.body?.sessionToken === 'string' ? req.body.sessionToken.trim() : '';
    if (!Number.isInteger(sessionId) || sessionId <= 0 || rawSessionToken.length < 16) {
      return res.status(400).json({ error: 'Invalid view session parameters.' });
    }

    const rateKey = `ping:${req.user?.id ? `u:${req.user.id}` : req.ip || 'anon'}`;
    if (!checkViewRateLimit(rateKey, VIEW_PING_MAX_PER_WINDOW)) {
      return res.status(429).json({ error: 'Too many view ping requests.' });
    }

    const isVisible = req.body?.isVisible === true;
    const isActive = req.body?.isActive === true;
    const rawDelta = Math.max(0, Math.min(35, Math.floor(Number(req.body?.activeDeltaSec || 0))));

    const outcome = await pingContentViewSessionMongo({
      sessionId,
      providedTokenHash: hashViewSessionToken(rawSessionToken),
      actorUserId: req.user?.id ?? null,
      isVisible,
      isActive,
      rawDelta,
      thresholdSeconds: VIEW_THRESHOLD_SECONDS,
    });
    if (outcome.kind === 'not_found') {
      return res.status(404).json({ error: 'View session not found.' });
    }
    if (outcome.kind === 'invalid_token') {
      return res.status(403).json({ error: 'Invalid view session token.' });
    }
    if (outcome.kind === 'user_mismatch') {
      return res.status(403).json({ error: 'Session user mismatch.' });
    }
    if (outcome.justCounted) {
      invalidateCatalogCache();
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      activeSeconds: outcome.activeSeconds,
      counted: outcome.counted,
      justCounted: outcome.justCounted,
      alreadyCountedInVisit: outcome.alreadyCountedInVisit,
      thresholdSeconds: VIEW_THRESHOLD_SECONDS,
      ...(outcome.viewsCount !== undefined ? { viewsCount: outcome.viewsCount } : {}),
    });
  } catch (error) {
    if (isMongoContentUnavailableError(error)) {
      return res.status(503).json({ error: 'View tracking temporarily unavailable.', retryable: true });
    }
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

    const row = await getContentFileWithContentMongo(fileId);
    if (!row) {
      return res.status(404).json({ error: 'File not found.' });
    }

    const { file, content } = row;
    const isOwner = req.user?.id === content.creatorId;
    const isAdmin = req.user?.role === 'admin';
    const isCoverFile = file.fileType === 'cover';

    // Prevent non-owners/non-admins from enumerating files of unpublished/deleted/private content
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
      hasAccess = await hasActivePurchaseMongo(req.user.id, content.id);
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
      recordContentDownloadMongo({
        contentId: content.id,
        fileId: file.id,
        userId: req.user?.id ?? null,
      }).catch((err) => {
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

    const metaKey = `catalog:mongo:cover_meta:${contentId}`;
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
      const row = await getContentCoverMetaMongo(contentId);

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
    const isTransient = isTransientDbError(error) || isMongoContentUnavailableError(error);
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
      const userRow = await getUserAvatarMetaMongo(userId);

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
    const isTransient = isTransientDbError(error) || isMongoAuthUnavailableError(error);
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
    const payload = await getOrCompute('catalog:mongo:creators', 45_000, async () => {
      const creators = await listCreatorsDirectoryMongo();
      return {
        creators: creators.map((r) => ({
          ...r,
          avatarUrl: resolvePublicAvatarUrl(r.id, r.avatarUrl),
        })),
      };
    });
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, max-age=30' : 'public, max-age=30, stale-while-revalidate=120'
    );
    return res.json(payload);
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({ error: 'Creators directory temporarily unavailable.', retryable: true });
    }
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

    const detail = await getCreatorDetailMongo(creatorId, Boolean(req.user));
    if (!detail) {
      return res.status(404).json({ error: 'Creator profile not found.' });
    }
    const fallbackName = detail.creator.displayName || detail.creator.name;
    const baseWorks = detail.works.map((w) => ({
      ...w,
      shortDescription:
        w.shortDescription && w.shortDescription.length > 280
          ? `${w.shortDescription.slice(0, 277)}...`
          : w.shortDescription,
      coverImageUrl: resolvePublicCoverUrl(w.id, w.coverImageUrl),
      creatorName: (w.authorName || '').trim() || fallbackName,
    }));
    const [enrichedWorks, isFollowing] = await Promise.all([
      attachUserLikeStateMongo(baseWorks, req.user?.id),
      isUserFollowingCreatorMongo(req.user?.id, creatorId),
    ]);

    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, no-cache' : 'public, max-age=20, stale-while-revalidate=60'
    );
    return res.json({
      creator: {
        ...detail.creator,
        avatarUrl: resolvePublicAvatarUrl(detail.creator.id, detail.creator.avatarUrl),
      },
      contents: enrichedWorks,
      isFollowing,
    });
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({ error: 'Creator profile temporarily unavailable.', retryable: true });
    }
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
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

    await createContactMessageMongo({ name, email, subject, message });
    return res.status(201).json({ message: 'Thank you. Your inquiry has been received by our editorial team.' });
  } catch (error) {
    if (error instanceof AdminValidationError) {
      return res.status(400).json({ error: error.message });
    }
    if (isMongoAdminUnavailableError(error)) {
      return res.status(503).json({
        error: 'Contact inquiry service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Contact form error:', error);
    return res.status(500).json({ error: 'Unable to submit inquiry right now.' });
  }
});

export default router;
