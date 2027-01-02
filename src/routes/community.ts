import { Router } from 'express';
import { invalidateCatalogCache } from '../lib/cache.ts';
import { resolvePublicCoverUrl } from '../lib/media.ts';
import { optionalAuth, requireAuth, type AuthRequest } from '../middleware/auth.ts';
import {
  hasActivePurchaseMongo,
  listUserPurchasesAndPaymentsMongo,
} from '../db/mongo/repositories/finance.ts';
import { paiseToInrString } from '../db/mongo/types.ts';
import { getMongoCollection } from '../db/mongo/client.ts';
import { MONGO_COLLECTIONS } from '../db/mongo/collections.ts';
import {
  countVisibleCommentsMongo,
  createCommentMongo,
  createReportMongo,
  deleteCommentMongo,
  getContentMetaForReviewEligibilityMongo,
  isMongoCommunityUnavailableError,
  listContentCommentsMongo,
  listFollowingCreatorsMongo,
  listUserBookmarksMongo,
  listUserNotificationsMongo,
  markNotificationsReadMongo,
  setContentReactionMongo,
  toggleBookmarkMongo,
  toggleFollowMongo,
  toggleLikeMongo,
  updateCommentMongo,
  upsertReviewMongo,
} from '../db/mongo/repositories/community.ts';

const router = Router();

function parsePositiveInt(val: unknown): number | null {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function handleMongoCommunityError(res: import('express').Response, error: unknown): boolean {
  if (isMongoCommunityUnavailableError(error)) {
    res.status(503).json({
      error: 'Community service is temporarily unavailable. Please retry.',
      code: 'DB_UNAVAILABLE',
      retryable: true,
    });
    return true;
  }
  const httpStatus = (error as { httpStatus?: unknown })?.httpStatus;
  if (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500) {
    res.status(httpStatus).json({ error: (error as Error).message });
    return true;
  }
  return false;
}

// Toggle bookmark (race-safe atomic transaction)
router.post('/bookmarks/:contentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const userId = req.user!.id;

    const result = await toggleBookmarkMongo(userId, contentId);
    if (!result.found) return res.status(404).json({ error: 'Publication not found.' });
    return res.json({ bookmarked: result.bookmarked });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Bookmark toggle error:', error);
    return res.status(500).json({ error: 'Unable to update bookmark.' });
  }
});

// Toggle like (race-safe atomic transaction)
router.post('/likes/:contentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const userId = req.user!.id;

    const result = await toggleLikeMongo(userId, contentId);
    if (!result.found) return res.status(404).json({ error: 'Publication not found.' });
    invalidateCatalogCache();
    return res.json({ liked: result.liked, likesCount: result.likesCount });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Like toggle error:', error);
    return res.status(500).json({ error: 'Unable to update like.' });
  }
});

// Set mutually-exclusive Like / Dislike reaction (dislike count is never exposed publicly)
router.post('/reactions/:contentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const rawReaction = String(req.body?.reaction || '').trim().toLowerCase();
    if (rawReaction !== 'like' && rawReaction !== 'dislike') {
      return res.status(400).json({ error: 'Reaction must be either "like" or "dislike".' });
    }
    const userId = req.user!.id;

    const result = await setContentReactionMongo(
      userId,
      contentId,
      rawReaction as 'like' | 'dislike'
    );
    if (!result.found) return res.status(404).json({ error: 'Publication not found.' });
    invalidateCatalogCache();
    return res.json({
      reaction: result.reaction,
      liked: result.liked,
      disliked: result.disliked,
      likesCount: result.likesCount,
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Reaction update error:', error);
    return res.status(500).json({ error: 'Unable to update reaction.' });
  }
});

// Toggle follow creator (race-safe atomic transaction)
router.post('/follow/:creatorId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const creatorId = parsePositiveInt(req.params.creatorId);
    if (!creatorId) return res.status(400).json({ error: 'Invalid creator ID.' });
    const followerId = req.user!.id;

    if (creatorId === followerId) {
      return res.status(400).json({ error: 'You cannot follow your own profile.' });
    }

    const result = await toggleFollowMongo(followerId, creatorId, req.user!.name);
    if (!result.found) return res.status(404).json({ error: 'Creator not found.' });
    invalidateCatalogCache();
    return res.json({ following: result.following, followerCount: result.followerCount });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Follow toggle error:', error);
    return res.status(500).json({ error: 'Unable to update follow status.' });
  }
});

// List visible comments with server-side pagination
router.get('/comments/:contentId', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const rawLimit = Number(req.query.limit ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 20;
    const rawOffset = Number(req.query.offset ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;

    const meta = await getContentMetaForReviewEligibilityMongo(contentId);
    if (!meta || meta.deletedAt) {
      return res.status(404).json({ error: 'Publication not found.' });
    }
    if (
      meta.visibility === 'private' &&
      (!req.user || (meta.creatorId !== req.user.id && req.user.role !== 'admin'))
    ) {
      return res.status(404).json({ error: 'Publication not found.' });
    }

    const [comments, totalCount] = await Promise.all([
      listContentCommentsMongo(contentId, { limit, offset }),
      countVisibleCommentsMongo(contentId),
    ]);
    const nextOffset = offset + comments.length;
    return res.json({
      comments,
      totalCount,
      hasMore: nextOffset < totalCount,
      nextOffset,
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('List comments error:', error);
    return res.status(500).json({ error: 'Unable to load comments.' });
  }
});

// Post comment or reply
router.post('/comments/:contentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const body = String(req.body?.body || '').trim();
    const parentId = req.body?.parentId ? parsePositiveInt(req.body.parentId) : null;

    if (body.length < 2 || body.length > 2000) {
      return res.status(400).json({ error: 'Comment must be between 2 and 2000 characters.' });
    }

    const created = await createCommentMongo({
      contentId,
      userId: req.user!.id,
      userName: req.user!.name,
      userRole: req.user!.role,
      body,
      parentId,
    });
    invalidateCatalogCache();
    return res.status(201).json({
      comment: {
        ...created,
        userName: req.user!.name,
        userRole: req.user!.role,
      },
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Create comment error:', error);
    return res.status(500).json({ error: 'Unable to post comment.' });
  }
});

// Edit comment (owner or admin)
router.patch('/comments/:commentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const commentId = parsePositiveInt(req.params.commentId);
    if (!commentId) return res.status(400).json({ error: 'Invalid comment ID.' });
    const body = String(req.body?.body || '').trim();
    if (body.length < 2 || body.length > 2000) {
      return res.status(400).json({ error: 'Comment must be between 2 and 2000 characters.' });
    }

    const updated = await updateCommentMongo({
      commentId,
      userId: req.user!.id,
      userRole: req.user!.role,
      body,
    });
    invalidateCatalogCache();
    return res.json({
      comment: {
        ...updated,
        userName: req.user!.name,
        userRole: req.user!.role,
      },
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Update comment error:', error);
    return res.status(500).json({ error: 'Unable to update comment.' });
  }
});

// Delete comment (owner or admin)
router.delete('/comments/:commentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const commentId = parsePositiveInt(req.params.commentId);
    if (!commentId) return res.status(400).json({ error: 'Invalid comment ID.' });

    const result = await deleteCommentMongo({
      commentId,
      userId: req.user!.id,
      userRole: req.user!.role,
    });
    invalidateCatalogCache();
    return res.json(result);
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Delete comment error:', error);
    return res.status(500).json({ error: 'Unable to delete comment.' });
  }
});

// Submit rating & review (verified purchasers only for paid content)
router.post('/reviews/:contentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const rating = Number(req.body?.rating);
    const title = String(req.body?.title || '').trim().slice(0, 120);
    const rawBody = String(req.body?.body || '').trim();

    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'Rating must be between 1 and 5 stars.' });
    }
    if (rawBody.length > 0 && rawBody.length < 6) {
      return res.status(400).json({
        error: 'Written review must be at least 6 characters, or leave it blank for a star-only rating.',
      });
    }
    if (rawBody.length > 2000) {
      return res.status(400).json({ error: 'Review text must not exceed 2000 characters.' });
    }
    // Satisfy existing strict MongoDB reviews.body minLength: 6 validator without altering live schema
    const body = rawBody || `Rated ${rating} out of 5 stars.`;

    const content = await getContentMetaForReviewEligibilityMongo(contentId);
    if (!content || content.deletedAt) {
      return res.status(404).json({ error: 'Publication not found.' });
    }
    if (content.visibility === 'private' && content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(404).json({ error: 'Publication not found.' });
    }
    if (content.allowReviews === false) {
      return res.status(403).json({ error: 'Reviews are disabled by the creator for this publication.' });
    }

    const isVerifiedPurchase = await hasActivePurchaseMongo(req.user!.id, contentId);

    if (!content.isFree && !isVerifiedPurchase) {
      return res.status(403).json({
        error: 'Only verified purchasers can submit a review for paid content.',
      });
    }

    const saved = await upsertReviewMongo({
      contentId,
      userId: req.user!.id,
      userName: req.user!.name,
      rating,
      title: title || null,
      body,
      isVerifiedPurchase,
    });
    invalidateCatalogCache();

    return res.status(201).json({
      review: { ...saved.review, userName: req.user!.name },
      avgRating: saved.avgRating,
      reviewsCount: saved.reviewsCount,
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Review submission error:', error);
    return res.status(500).json({ error: 'Unable to submit review.' });
  }
});

const reportRateBuckets = new Map<number, number[]>();
const REPORT_WINDOW_MS = 15 * 60_000;
const REPORT_MAX_PER_WINDOW = 5;

const REPORT_CATEGORY_MAP = new Map<
  string,
  { dbType: 'inappropriate' | 'copyright' | 'spam' | 'other'; label: string }
>([
  ['inappropriate', { dbType: 'inappropriate', label: 'Inappropriate content' }],
  ['misleading', { dbType: 'inappropriate', label: 'Misleading information' }],
  ['copyright', { dbType: 'copyright', label: 'Copyright concern' }],
  ['spam', { dbType: 'spam', label: 'Spam' }],
  ['harassment', { dbType: 'inappropriate', label: 'Harassment or abusive content' }],
  ['other', { dbType: 'other', label: 'Other' }],
]);

// Report inappropriate or copyrighted content
router.post('/reports/:contentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.contentId);
    if (!contentId) return res.status(400).json({ error: 'Invalid content ID.' });
    const userId = req.user!.id;

    // Lightweight per-user sliding-window rate limit (5 reports / 15 min)
    const nowMs = Date.now();
    const recent = (reportRateBuckets.get(userId) || []).filter((ts) => nowMs - ts < REPORT_WINDOW_MS);
    if (recent.length >= REPORT_MAX_PER_WINDOW) {
      reportRateBuckets.set(userId, recent);
      return res.status(429).json({
        error: 'You have submitted several reports recently. Please wait a few minutes before reporting again.',
      });
    }

    const rawType = String(req.body?.reportType || '').trim().toLowerCase();
    const mapped = REPORT_CATEGORY_MAP.get(rawType);
    if (!mapped) {
      return res.status(400).json({ error: 'Please select a valid report reason.' });
    }

    const rawReason = String(req.body?.reason || '').trim().slice(0, 300);
    const details = String(req.body?.details || '').trim().slice(0, 2000);
    const copyrightProof = String(req.body?.copyrightProof || '').trim().slice(0, 500);

    // Keep DB reportType strictly inside existing live MongoDB validator enum
    const reason =
      rawType === 'misleading' || rawType === 'harassment'
        ? `[${mapped.label}] ${rawReason || mapped.label}`
        : rawReason || mapped.label;

    const created = await createReportMongo({
      reporterId: userId,
      contentId,
      reportType: mapped.dbType,
      reason,
      details: details || null,
      copyrightProof: copyrightProof || null,
    });
    recent.push(nowMs);
    reportRateBuckets.set(userId, recent);

    return res.status(201).json({
      report: {
        id: created.id,
        contentId: created.contentId,
        reportType: created.reportType,
        status: created.status,
        createdAt: created.createdAt,
      },
      message: 'Your report has been logged for editorial review.',
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Report content error:', error);
    return res.status(500).json({ error: 'Unable to submit content report.' });
  }
});

// GET /api/community/user-dashboard (Parallelized + bounded limits)
router.get('/user-dashboard', requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.id;

    const loadMongoDashboardFinance = async () => {
      const { purchases: pDocs, payments: payDocs } = await listUserPurchasesAndPaymentsMongo(userId);
      const payById = new Map(payDocs.map((p) => [p.id, p]));
      const cIds = [...new Set([...pDocs.map((p) => p.contentId), ...payDocs.map((p) => p.contentId)])];
      const contentMetaMap = new Map<
        number,
        {
          title: string;
          slug: string;
          coverImageUrl: string | null;
          contentType: string;
          language: string;
          creatorId: number;
          categoryName: string | null;
          creatorName: string;
        }
      >();
      if (cIds.length > 0) {
        const docs = await getMongoCollection<{
          id: number;
          title: string;
          slug: string;
          coverImageUrl: string | null;
          contentType: string;
          language: string;
          creatorId: number;
          authorName: string | null;
        }>(MONGO_COLLECTIONS.contents)
          .find({ id: { $in: cIds } })
          .toArray();
        for (const d of docs) {
          contentMetaMap.set(d.id, {
            title: d.title,
            slug: d.slug,
            coverImageUrl: d.coverImageUrl,
            contentType: d.contentType,
            language: d.language,
            creatorId: d.creatorId,
            categoryName: null,
            creatorName: d.authorName || `Creator #${d.creatorId}`,
          });
        }
      }

      const purchasedItems = pDocs.map((p) => {
        const pay = p.paymentId ? payById.get(p.paymentId) : undefined;
        const c = contentMetaMap.get(p.contentId);
        return {
          purchaseId: p.id,
          pricePaidInr: paiseToInrString(p.pricePaidPaise),
          status: p.status,
          purchasedAt: p.purchasedAt,
          paymentId: p.paymentId,
          receiptNumber: pay?.receiptNumber ?? null,
          providerOrderId: pay?.providerOrderId ?? null,
          paymentStatus: pay?.status ?? null,
          contentId: p.contentId,
          title: c?.title || `Content #${p.contentId}`,
          slug: c?.slug || String(p.contentId),
          coverImageUrl: c?.coverImageUrl ?? null,
          contentType: c?.contentType || 'Publication',
          language: c?.language || 'English',
          categoryName: c?.categoryName ?? null,
          creatorName: c?.creatorName || 'Creator',
        };
      });

      const paymentHistory = payDocs.map((p) => {
        const c = contentMetaMap.get(p.contentId);
        return {
          id: p.id,
          receiptNumber: p.receiptNumber,
          providerOrderId: p.providerOrderId,
          providerPaymentId: p.providerPaymentId,
          amountInr: paiseToInrString(p.amountPaise),
          status: p.status,
          mode: p.mode,
          refundReason: p.refundReason,
          createdAt: p.createdAt,
          contentTitle: c?.title || `Content #${p.contentId}`,
          contentSlug: c?.slug || String(p.contentId),
        };
      });

      return { purchasedItems, paymentHistory };
    };

    const [financeData, bookmarkedItems, followingCreators, userNotifications] =
      await Promise.all([
        loadMongoDashboardFinance(),
        listUserBookmarksMongo(userId, 100),
        listFollowingCreatorsMongo(userId, 100),
        listUserNotificationsMongo(userId, { limit: 50 }),
      ]);

    return res.json({
      purchases: financeData.purchasedItems.map((p) => ({
        ...p,
        coverImageUrl: resolvePublicCoverUrl(p.contentId, p.coverImageUrl),
      })),
      bookmarks: bookmarkedItems,
      following: followingCreators,
      notifications: userNotifications,
      paymentHistory: financeData.paymentHistory,
    });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('User dashboard error:', error);
    return res.status(500).json({ error: 'Unable to load user dashboard.' });
  }
});

// POST /api/community/notifications/read
router.post('/notifications/read', requireAuth, async (req: AuthRequest, res) => {
  try {
    const rawId = req.body?.id;
    const notificationId = rawId ? parsePositiveInt(rawId) : null;
    if (rawId && !notificationId) {
      return res.status(400).json({ error: 'Invalid notification ID.' });
    }
    await markNotificationsReadMongo(req.user!.id, notificationId);
    return res.json({ success: true });
  } catch (error) {
    if (handleMongoCommunityError(res, error)) return;
    console.error('Notification read error:', error);
    return res.status(500).json({ error: 'Unable to update notifications.' });
  }
});

export default router;
