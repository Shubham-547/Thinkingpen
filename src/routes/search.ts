import { Router } from 'express';
import { isTransientDbError } from '../lib/db-errors.ts';
import { getOrCompute } from '../lib/cache.ts';
import { isGeminiEmbeddingsConfigured } from '../lib/embeddings.ts';
import { attachUserLikeState, getUserLikedContentIds } from '../lib/likes-helper.ts';
import {
  getContinueWatching,
  getHomePersonalizedRecommendations,
  getVideoRecommendations,
} from '../lib/search-engine.ts';
import {
  isYouTubeDiscoveryConfigured,
  searchExternalEducationalVideos,
} from '../lib/youtube-discovery.ts';
import { optionalAuth, requireAuth, type AuthRequest } from '../middleware/auth.ts';
import {
  getApprovedDiscoveryContentMongo,
  isMongoDiscoveryUnavailableError,
  recordRecommendationEventMongo,
  upsertWatchProgressMongo,
} from '../db/mongo/repositories/discovery.ts';
import {
  attachUserLikeStateMongo,
  isMongoCommunityUnavailableError,
} from '../db/mongo/repositories/community.ts';
import {
  clearSearchHistoryMongo,
  deleteSearchHistoryEntryMongo,
  getSearchHistoryMongo,
  getSmartSuggestionsMongo,
  isMongoSearchUnavailableError,
  logSearchHistoryEntryMongo,
  recordSearchHistoryClickMongo,
  runSmartSearchMongo,
  updateSearchPreferencesMongo,
} from '../db/mongo/repositories/search.ts';

export const searchRouter = Router();
export const discoveryRouter = Router();

function parsePosInt(val: unknown): number | null {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// GET /api/search/suggestions?q=...
searchRouter.get('/suggestions', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 140);
    const data = await getSmartSuggestionsMongo(q, req.user?.id);
    res.setHeader('Cache-Control', 'private, max-age=10');
    return res.json(data);
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Search suggestions error:', error);
    return res.status(500).json({ error: 'Unable to load search suggestions.' });
  }
});

// GET /api/search?q=...&category=...&subject=...&classLevel=...&chapter=...&topic=...&duration=...&teacher=...&language=...&pricing=...&sort=...
searchRouter.get('/', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 160);
    const category = String(req.query.category || '').trim().slice(0, 80);
    const subject = String(req.query.subject || '').trim().slice(0, 80);
    const contentType = String(req.query.contentType || '').trim().slice(0, 60);
    const language = String(req.query.language || '').trim().slice(0, 40);
    const pricing = String(req.query.pricing || 'all').trim();
    const classLevel = String(req.query.classLevel || '').trim().slice(0, 60);
    const chapter = String(req.query.chapter || '').trim().slice(0, 120);
    const topic = String(req.query.topic || '').trim().slice(0, 120);
    const duration = String(req.query.duration || 'all').trim().slice(0, 20);
    const teacher = String(req.query.teacher || '').trim().slice(0, 120);
    const sort = String(req.query.sort || '').trim().slice(0, 30);
    const limit = Math.min(30, Math.max(1, Number(req.query.limit || 12)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const logHistory = req.query.log !== '0';

    const includeExternal =
      req.query.includeExternal === '1' && isYouTubeDiscoveryConfigured() && q.length >= 2;

    const searchParams = {
      q,
      category,
      subject,
      contentType,
      language,
      pricing,
      classLevel,
      chapter,
      topic,
      duration,
      teacher,
      sort: sort || undefined,
      limit,
      offset,
    };

    const [searchRes, externalRes] = await Promise.all([
      runSmartSearchMongo(searchParams, req.user?.id),
      includeExternal
        ? searchExternalEducationalVideos(q, 4)
        : Promise.resolve({ enabled: isYouTubeDiscoveryConfigured(), items: [] }),
    ]);

    let historyEntryId: number | null = null;
    if (logHistory && q.length >= 2 && req.user?.id && offset === 0) {
      const filters = Object.fromEntries(
        Object.entries({
          category,
          subject,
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
      historyEntryId = await logSearchHistoryEntryMongo({
        userId: req.user.id,
        query: q,
        filters,
        resultsCount: searchRes.total,
      });
    }

    const hydratedItems = Array.isArray(searchRes.items)
      ? await attachUserLikeStateMongo(searchRes.items, req.user?.id)
      : [];

    res.setHeader('Vary', 'Authorization');
    res.setHeader('Cache-Control', 'private, max-age=10');
    return res.json({
      ...searchRes,
      items: hydratedItems,
      historyEntryId,
      externalVideos: externalRes.items,
      features: {
        geminiEmbeddings: isGeminiEmbeddingsConfigured(),
        youtubeDiscovery: isYouTubeDiscoveryConfigured(),
      },
    });
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Smart search error:', error);
    return res.status(500).json({ error: 'Unable to perform smart search.' });
  }
});

// GET /api/search/history
searchRouter.get('/history', requireAuth, async (req: AuthRequest, res) => {
  try {
    const payload = await getSearchHistoryMongo(req.user!.id, 20);
    return res.json(payload);
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Load search history error:', error);
    return res.status(500).json({ error: 'Unable to load search history.' });
  }
});

// POST /api/search/history/click
searchRouter.post('/history/click', requireAuth, async (req: AuthRequest, res) => {
  try {
    const historyId = parsePosInt(req.body?.historyId);
    const contentId = parsePosInt(req.body?.contentId);
    if (!contentId) return res.status(400).json({ error: 'Valid contentId is required.' });

    if (historyId) {
      await recordSearchHistoryClickMongo(req.user!.id, historyId, contentId);
    }

    return res.json({ ok: true });
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Record search click error:', error);
    return res.status(500).json({ error: 'Unable to record search selection.' });
  }
});

// DELETE /api/search/history?id=...
searchRouter.delete('/history', requireAuth, async (req: AuthRequest, res) => {
  try {
    const entryId = parsePosInt(req.query.id);
    if (entryId) {
      await deleteSearchHistoryEntryMongo(req.user!.id, entryId);
      return res.json({ ok: true, deletedId: entryId, message: 'Search entry removed.' });
    }
    await clearSearchHistoryMongo(req.user!.id);
    return res.json({ ok: true, clearedAll: true, message: 'Search history cleared.' });
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Delete search history error:', error);
    return res.status(500).json({ error: 'Unable to clear search history.' });
  }
});

// PATCH /api/search/preferences
searchRouter.patch('/preferences', requireAuth, async (req: AuthRequest, res) => {
  try {
    const personalizationEnabled = Boolean(req.body?.personalizationEnabled);
    await updateSearchPreferencesMongo(req.user!.id, personalizationEnabled);
    return res.json({
      ok: true,
      personalizationEnabled,
      message: personalizationEnabled
        ? 'Personalized search and recommendations enabled.'
        : 'Search personalization paused.',
    });
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Update search preferences error:', error);
    return res.status(500).json({ error: 'Unable to update search preferences.' });
  }
});

// ===== DISCOVERY & VIDEO RECOMMENDATION / WATCH PROGRESS ROUTES (Mounted at /api) =====

// GET /api/videos/:id/related
discoveryRouter.get('/videos/:id/related', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePosInt(req.params.id);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });

    const includeExternal =
      req.query.includeExternal === '1' && isYouTubeDiscoveryConfigured();

    const resolveApprovedSource = async () => {
      const row = await getApprovedDiscoveryContentMongo(contentId);
      return row ? { id: row.id, title: row.title } : null;
    };

    const buildPayload = async (userId?: number) => {
      const item = await getOrCompute(`catalog:related_src:${contentId}`, 45_000, resolveApprovedSource);
      if (!item) return null;
      const boundedExternal = includeExternal
        ? Promise.race([
            searchExternalEducationalVideos(item.title, 4).catch(() => ({
              enabled: true,
              items: [],
            })),
            new Promise<{ enabled: boolean; items: [] }>((resolve) =>
              setTimeout(() => resolve({ enabled: true, items: [] }), 1800)
            ),
          ])
        : Promise.resolve({ enabled: isYouTubeDiscoveryConfigured(), items: [] });

      const [recs, externalRes] = await Promise.all([
        getVideoRecommendations(contentId, userId),
        boundedExternal,
      ]);
      return {
        ...recs,
        externalVideos: externalRes.items,
        youtubeDiscoveryEnabled: externalRes.enabled,
      };
    };

    const payload = !req.user
      ? await getOrCompute(
          `catalog:related_public:${contentId}:${includeExternal ? '1' : '0'}`,
          45_000,
          () => buildPayload(undefined)
        )
      : await buildPayload(req.user.id);

    if (!payload) {
      return res.status(404).json({ error: 'Content not found.' });
    }

    const allRecIds: number[] = [];
    for (const arr of [
      payload.continueLearning,
      payload.moreOnChapter,
      payload.nextLearningStep,
      payload.otherTeachers,
      payload.relatedVideos,
      payload.recommendedForYou,
    ]) {
      if (Array.isArray(arr)) {
        for (const it of arr) allRecIds.push(it.id);
      }
    }
    const likedRecIds = await getUserLikedContentIds(req.user?.id, allRecIds);
    const mapLiked = <T extends { id: number }>(arr?: T[]) =>
      Array.isArray(arr) ? arr.map((it) => ({ ...it, isLiked: likedRecIds.has(it.id) })) : [];

    res.setHeader('Vary', 'Authorization');
    res.setHeader(
      'Cache-Control',
      req.user ? 'private, no-cache' : 'public, max-age=30, stale-while-revalidate=60'
    );
    return res.json({
      ...payload,
      continueLearning: mapLiked(payload.continueLearning),
      moreOnChapter: mapLiked(payload.moreOnChapter),
      nextLearningStep: mapLiked(payload.nextLearningStep),
      otherTeachers: mapLiked(payload.otherTeachers),
      relatedVideos: mapLiked(payload.relatedVideos),
      recommendedForYou: mapLiked(payload.recommendedForYou),
    });
  } catch (error) {
    const requestId = req.requestId || '';
    const isTransient = isTransientDbError(error) || isMongoDiscoveryUnavailableError(error) || isMongoSearchUnavailableError(error);
    console.error(
      `[search:related-error] reqId=${requestId} transient=${isTransient}:`,
      error instanceof Error ? error.message : error
    );
    if (isTransient) {
      return res.status(503).json({
        error: 'Recommendations are temporarily busy. Please retry.',
        code: isMongoDiscoveryUnavailableError(error) ? 'DB_BACKEND_UNAVAILABLE' : 'DB_UNAVAILABLE',
        retryable: true,
        requestId,
      });
    }
    return res.status(500).json({ error: 'Unable to load related educational videos.', requestId });
  }
});

// GET /api/recommendations
discoveryRouter.get('/recommendations', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const limit = Math.min(12, Math.max(1, Number(req.query.limit || 4)));
    const [homeRecs, continueWatching] = await Promise.all([
      getHomePersonalizedRecommendations(req.user?.id, limit),
      req.user?.id ? getContinueWatching(req.user.id, 4) : Promise.resolve([]),
    ]);

    const likedSet = await getUserLikedContentIds(req.user?.id, [
      ...homeRecs.items.map((i) => i.id),
      ...continueWatching.map((i) => i.id),
    ]);

    res.setHeader('Vary', 'Authorization');
    res.setHeader('Cache-Control', req.user ? 'private, no-cache' : 'private, max-age=15');
    return res.json({
      personalized: homeRecs.personalized,
      items: homeRecs.items.map((i) => ({ ...i, isLiked: likedSet.has(i.id) })),
      continueWatching: continueWatching.map((i) => ({ ...i, isLiked: likedSet.has(i.id) })),
    });
  } catch (error) {
    if (isMongoDiscoveryUnavailableError(error) || isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Discovery backend is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Home recommendations error:', error);
    return res.status(500).json({ error: 'Unable to load recommendations.' });
  }
});

// GET /api/continue-watching
discoveryRouter.get('/continue-watching', requireAuth, async (req: AuthRequest, res) => {
  try {
    const limit = Math.min(12, Math.max(1, Number(req.query.limit || 6)));
    const items = await getContinueWatching(req.user!.id, limit);
    const hydrated = await attachUserLikeState(items, req.user!.id);
    return res.json({ items: hydrated });
  } catch (error) {
    if (isMongoDiscoveryUnavailableError(error) || isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Discovery backend is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Continue watching error:', error);
    return res.status(500).json({ error: 'Unable to load continue watching list.' });
  }
});

async function handleUpsertWatchProgress(req: AuthRequest, res: import('express').Response, contentIdParam?: unknown) {
  try {
    const contentId = parsePosInt(contentIdParam ?? req.body?.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });

    const contentDoc = await getApprovedDiscoveryContentMongo(contentId);
    if (!contentDoc) {
      return res.status(404).json({ error: 'Publication not found.' });
    }
    const rawWatched = Math.max(0, Math.round(Number(req.body?.watchedSeconds || 0)));
    const rawDuration = Math.max(0, Math.round(Number(req.body?.durationSeconds || 0)));
    const rawPosition = Math.max(
      0,
      Math.round(Number(req.body?.lastPositionSeconds ?? rawWatched))
    );
    const saved = await upsertWatchProgressMongo({
      userId: req.user!.id,
      contentId,
      watchedSeconds: rawWatched,
      durationSeconds: rawDuration,
      lastPositionSeconds: rawPosition,
      completedEvent: Boolean(req.body?.completedEvent),
      contentDurationSeconds: contentDoc.durationSeconds,
    });
    return res.json({ ok: true, progress: saved });
  } catch (error) {
    if (isMongoDiscoveryUnavailableError(error)) {
      return res.status(503).json({
        error: 'Discovery backend is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Save watch progress error:', error);
    return res.status(500).json({ error: 'Unable to save playback progress.' });
  }
}

// POST /api/videos/:id/progress
discoveryRouter.post('/videos/:id/progress', requireAuth, async (req: AuthRequest, res) => {
  return handleUpsertWatchProgress(req, res, req.params.id);
});

// POST /api/watch-history
discoveryRouter.post('/watch-history', requireAuth, async (req: AuthRequest, res) => {
  return handleUpsertWatchProgress(req, res, req.body?.contentId);
});

// POST /api/recommendations/event
discoveryRouter.post('/recommendations/event', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const targetContentId = parsePosInt(req.body?.targetContentId);
    if (!targetContentId) return res.status(400).json({ error: 'Invalid targetContentId.' });

    const sourceContentId = parsePosInt(req.body?.sourceContentId);
    const eventType = req.body?.eventType === 'click' ? 'click' : 'impression';
    const section = String(req.body?.section || 'relatedVideos').trim().slice(0, 60);

    await recordRecommendationEventMongo({
      userId: req.user?.id || null,
      sourceContentId: sourceContentId || null,
      targetContentId,
      section,
      eventType,
    });
    return res.json({ ok: true });
  } catch (error) {
    if (isMongoDiscoveryUnavailableError(error)) {
      return res.status(503).json({
        error: 'Discovery backend is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    return res.status(200).json({ ok: false });
  }
});
