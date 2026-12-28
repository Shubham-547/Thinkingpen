import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { getCachedAdminSettingsMap } from '../lib/settings.ts';
import { invalidateCatalogCache } from '../lib/cache.ts';
import { normalizeEduQuery, syncContentEmbedding } from '../lib/embeddings.ts';
import {
  type DraftTypeGroup,
  type PendingStatusFilter,
} from '../lib/search-engine.ts';
import {
  assertProductionCreatorStorageReady,
  computeFileSha256,
  createPresignedObjectUrl,
  deleteObjectFromStorage,
  enqueueThumbnailGeneration,
  getChunksRoot,
  getCreatorStorageStatus,
  headObjectInStorage,
  isLocalCreatorStorageAllowed,
  isObjectStorageConfigured,
  ObjectStorageUnavailableError,
  optimizeEditorImageBuffer,
  resolvePublicAvatarUrl,
  resolvePublicCoverUrl,
  validateUploadedFileMagicBytes,
} from '../lib/media.ts';
import {
  ALLOWED_UPLOAD_MIMES,
  createAutoPreview,
  createSignedFileToken,
  estimateReadingTime,
  getStorageRoot,
  normalizeExternalVideoUrl,
  parseExternalVideoInfo,
  sanitizeHtml,
  sanitizeSafeUrl,
  slugify,
} from '../lib/security.ts';
import { resolveCommissionRate } from '../lib/payments.ts';
import {
  AnalyticsValidationError,
  getCreatorAnalyticsOverview,
  getCreatorAnalyticsPublicationsList,
  getCreatorEarningsAnalytics,
  getCreatorLikesAnalytics,
  getCreatorSalesAnalytics,
  getCreatorViewsAnalytics,
  getPublicationAnalyticsDetail,
  resolveAnalyticsDateRange,
} from '../lib/creator-analytics.ts';
import { requireAuth, requireCreator, type AuthRequest } from '../middleware/auth.ts';
import { isMongoAnalyticsUnavailableError } from '../db/mongo/repositories/analytics.ts';
import {
  ensureCreatorWalletMongo,
  FinanceConflictError,
  FinanceValidationError,
  getContentLifetimeEarningsStatsMongo,
  getCreatorWalletMongo,
  isMongoFinanceUnavailableError,
  listCreatorFinanceDashboardMongo,
  listCreatorOverviewFinanceMongo,
  requestWithdrawalMongo,
  sumCreatorEarningsByContentIdsMongo,
  toTransactionApiDto,
  toWalletApiDto,
  toWithdrawalApiDto,
} from '../db/mongo/repositories/finance.ts';
import { getMongoCollection } from '../db/mongo/client.ts';
import { MONGO_COLLECTIONS } from '../db/mongo/collections.ts';
import {
  inrToPaise,
  paiseToInrNumber,
  paiseToInrString,
  type CategoryDoc,
  type CommissionRecordDoc,
  type ContentDoc,
  type ContentDownloadDoc,
  type ContentFileDoc,
  type ContentTagDoc,
  type CreatorProfileDoc,
  type SubjectDoc,
  type UserActivitySessionDoc,
  type UserDoc,
} from '../db/mongo/types.ts';
import {
  getAdminHistoryContentSnapshotMongo,
  isMongoAdminUnavailableError,
  listContentAuditLogsByEntityIdsMongo,
  listCreatorContentHistoryByContentIdMongo,
  listCreatorContentHistoryByContentIdsMongo,
  listCreatorContentHistoryMongo,
  listEntityAuditLogsRawMongo,
  recordAuditLogMongo,
} from '../db/mongo/repositories/admin.ts';
import {
  countVisibleCommentsMongo,
  isMongoCommunityUnavailableError,
  listCreatorFollowersMongo,
  listUserNotificationsMongo,
} from '../db/mongo/repositories/community.ts';
import {
  isMongoSearchUnavailableError,
  runCreatorDraftSmartSearchMongo,
  runCreatorPendingSmartSearchMongo,
} from '../db/mongo/repositories/search.ts';
import {
  ALLOWED_PUBLISH_SOURCE_STATUSES,
  buildCopyrightDeclarationMap,
  checkContentFinancialProtectionMongo,
  countOtherContentFileLocalRefsMongo,
  countOtherContentFileS3RefsMongo,
  createContentMongo,
  deleteContentFileRecordMongo,
  duplicateContentMongo,
  findContentByClientPublishKeyMongo,
  findContentFileByExternalUrlMongo,
  findContentFileBySha256Mongo,
  findContentFileByStorageKeyMongo,
  findExpiredDeletedContentsMongo,
  getActiveDraftForCreatorMongo,
  getContentBundleForEditMongo,
  getContentByIdMongo,
  getContentFileByIdMongo,
  insertContentFileMongo,
  isMongoContentUnavailableError,
  listContentFilesMongo,
  listCreatorDashboardContentsMongo,
  listCreatorPublishedMongo,
  moveContentToDraftMongo,
  permanentlyDeleteContentMongo,
  publishOrSubmitContentMongo,
  recoverContentMongo,
  softDeleteContentMongo,
  updateContentCoverUrlMongo,
  updateContentMongo,
  updateContentSettingsMongo,
  type ContentStatus,
} from '../db/mongo/repositories/content.ts';
import { isMongoAuthUnavailableError } from '../db/mongo/repositories/auth.ts';
import {
  getCreatorProfileByUserIdMongo,
  updateCreatorPayoutDetailsMongo,
} from '../db/mongo/repositories/users.ts';

const router = Router();

function parsePositiveInt(val: unknown): number | null {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function handleMongoContentRouteError(
  res: import('express').Response,
  error: unknown,
  fallbackMessage: string
): boolean {
  const httpStatus = (error as { httpStatus?: unknown } | null)?.httpStatus;
  if (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 600) {
    res.status(httpStatus).json({
      error: error instanceof Error ? error.message : fallbackMessage,
    });
    return true;
  }
  if (isMongoContentUnavailableError(error)) {
    res.status(503).json({
      error: 'Content database is temporarily unavailable. Please try again.',
      retryable: true,
    });
    return true;
  }
  return false;
}

const chunkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024 }, // 4 MB max per resumable chunk
});

const storageRoot = getStorageRoot();
if (isLocalCreatorStorageAllowed() && !fs.existsSync(storageRoot)) {
  fs.mkdirSync(storageRoot, { recursive: true });
}

function sendStorageUnavailable(res: import('express').Response, err: ObjectStorageUnavailableError) {
  return res.status(err.httpStatus).json({
    error: err.message,
    code: err.code,
    missingEnvVars: err.missingEnvVars,
    retryable: false,
  });
}

function requirePersistentCreatorStorage(
  _req: AuthRequest,
  res: import('express').Response,
  next: import('express').NextFunction
) {
  try {
    assertProductionCreatorStorageReady();
    return next();
  } catch (err) {
    if (err instanceof ObjectStorageUnavailableError) {
      return sendStorageUnavailable(res, err);
    }
    return next(err);
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      if (!fs.existsSync(storageRoot)) {
        fs.mkdirSync(storageRoot, { recursive: true });
      }
      cb(null, storageRoot);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '');
      const uniqueName = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}${ext}`;
      cb(null, uniqueName);
    },
  }),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100 MB upper cap; per-MIME caps verified below
    files: 20, // Support up to 20 images/videos/files selected together from gallery
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_UPLOAD_MIMES[file.mimetype]) {
      cb(new Error(`Unsupported file type: ${file.mimetype}`));
      return;
    }
    cb(null, true);
  },
});

const INLINE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const inlineImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB max per inline editor photo
  },
  fileFilter: (_req, file, cb) => {
    if (!INLINE_IMAGE_MIMES.has(file.mimetype)) {
      cb(new Error('Only JPG, PNG, WebP, and GIF images are allowed in the editor.'));
      return;
    }
    cb(null, true);
  },
});

function hasValidImageSignature(buf: Buffer, mime: string): boolean {
  if (buf.length < 12) return false;
  if (mime === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mime === 'image/gif') {
    const header = buf.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  if (mime === 'image/webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

const CANONICAL_CONTENT_TYPES = [
  'Educational Notes',
  'Study Material',
  'PDF Document',
  'E-book',
  'Article',
  'Research Paper',
  'Video Lecture',
  'YouTube Video',
  'YouTube Playlist',
  'Online Course',
  'Recorded Class',
  'Presentation',
  'Tutorial',
  'Story',
  'Poem',
  'Other',
];

const LEGACY_CONTENT_TYPES = [
  'Notes',
  'PDF / Documents',
  'Articles',
  'E-books',
  'Video Lectures',
  'Online Tutorials',
  'Poems',
  'Stories',
  'Research Papers',
  'Other Educational Content',
];

const SUPPORTED_CONTENT_TYPES = [...CANONICAL_CONTENT_TYPES, ...LEGACY_CONTENT_TYPES];

const REQUIRED_COPYRIGHT_DECLARATIONS = [
  'original_work',
  'rights_to_publish',
  'terms_accepted',
  'educational_appropriate',
] as const;

function normalizeVisibility(raw: unknown): 'public' | 'members' | 'private' {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'members' || val === 'members_only') return 'members';
  if (val === 'private') return 'private';
  return 'public';
}

function parseBooleanOption(raw: unknown, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (lower === 'false' || lower === '0' || lower === 'off') return false;
    if (lower === 'true' || lower === '1' || lower === 'on') return true;
  }
  return Boolean(raw);
}

function parseWizardStep(raw: unknown, fallback = 1): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(4, Math.max(1, Math.round(n)));
}

function sanitizeWizardMeta(
  raw: unknown,
  existing?: {
    ytDescription?: string;
    externalVideoTitle?: string;
    step3OwnershipOriginal?: boolean;
    step3OwnershipNoViolation?: boolean;
  } | null
) {
  const prev = existing && typeof existing === 'object' ? existing : {};
  if (!raw || typeof raw !== 'object') {
    return Object.keys(prev).length > 0 ? prev : null;
  }
  const obj = raw as Record<string, unknown>;
  const ytDescription =
    obj.ytDescription !== undefined
      ? String(obj.ytDescription || '').trim().slice(0, 1000)
      : prev.ytDescription || '';
  const externalVideoTitle =
    obj.externalVideoTitle !== undefined
      ? String(obj.externalVideoTitle || '').trim().slice(0, 160)
      : prev.externalVideoTitle || '';
  const step3OwnershipOriginal =
    obj.step3OwnershipOriginal !== undefined
      ? Boolean(obj.step3OwnershipOriginal)
      : Boolean(prev.step3OwnershipOriginal);
  const step3OwnershipNoViolation =
    obj.step3OwnershipNoViolation !== undefined
      ? Boolean(obj.step3OwnershipNoViolation)
      : Boolean(prev.step3OwnershipNoViolation);

  return {
    ytDescription,
    externalVideoTitle,
    step3OwnershipOriginal,
    step3OwnershipNoViolation,
  };
}

function withCreatorFileAccessUrl<T extends { id: number; externalVideoUrl?: string | null; fileType?: string | null }>(
  file: T,
  userId: number
): T & { accessUrl: string } {
  const token = createSignedFileToken(file.id, userId, 3600);
  return {
    ...file,
    accessUrl: `/api/catalog/files/${file.id}?ft=${encodeURIComponent(token)}`,
  };
}

function signCreatorCoverUrl(itemId: number, rawCoverUrl: string | null | undefined, userId: number): string | null {
  if (!rawCoverUrl) return null;
  const trimmed = String(rawCoverUrl).trim();
  const match = trimmed.match(/^\/api\/catalog\/files\/(\d+)/);
  if (match) {
    const fileId = Number(match[1]);
    if (Number.isInteger(fileId) && fileId > 0) {
      const token = createSignedFileToken(fileId, userId, 3600);
      return `/api/catalog/files/${fileId}?ft=${encodeURIComponent(token)}`;
    }
  }
  return resolvePublicCoverUrl(itemId, trimmed);
}

async function logUploadSecurityEvent(
  req: AuthRequest,
  contentId: number | null,
  fileName: string,
  mimeType: string,
  reason: string
) {
  try {
    const details = {
      fileName: String(fileName || '').slice(0, 180),
      mimeType: String(mimeType || '').slice(0, 120),
      reason: String(reason || '').slice(0, 300),
    };
    await recordAuditLogMongo({
      actorId: req.user?.id ?? null,
      action: 'upload_security_rejected',
      entityType: 'content_file',
      entityId: contentId !== null && contentId !== undefined ? String(contentId) : null,
      details,
      ipAddress: req.ip || null,
    });
  } catch (err) {
    console.warn('Audit log write skipped:', (err as Error).message);
  }
}

const RETENTION_DAYS = 15;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

async function deleteS3ObjectIfUnreferencedMongo(
  objectKey: string,
  exclude: { excludeFileId?: number; excludeContentId?: number }
): Promise<{ deleted: boolean; skipped?: boolean; error?: string }> {
  const refCount = await countOtherContentFileS3RefsMongo(objectKey, exclude);
  if (refCount > 0) {
    return { deleted: true, skipped: true };
  }
  const result = await deleteObjectFromStorage(objectKey);
  if (!result.deleted) {
    return { deleted: false, error: result.error || `Object deletion failed (${result.status})` };
  }
  return { deleted: true };
}

export async function purgeExpiredDeletedContents(): Promise<number> {
  try {
    const now = new Date();
    const expired = await findExpiredDeletedContentsMongo(now);
    if (expired.length === 0) return 0;

    let purgedCount = 0;
    for (const item of expired) {
      // Never cascade-delete content that has buyer purchases or commission accounting records
      const isProtected = await checkContentFinancialProtectionMongo(item.id);
      if (isProtected) continue;

      const files = await listContentFilesMongo(item.id);
      const uniqueS3Keys = Array.from(
        new Set(
          files
            .filter((f) => f.storageProvider === 's3' && Boolean(f.storageKey))
            .map((f) => f.storageKey as string)
        )
      );

      let s3DeleteFailed = false;
      for (const objectKey of uniqueS3Keys) {
        const s3Res = await deleteS3ObjectIfUnreferencedMongo(objectKey, {
          excludeContentId: item.id,
        });
        if (!s3Res.deleted) {
          console.warn(`Auto-purge skipped content ${item.id}; S3 cleanup failed:`, s3Res.error);
          s3DeleteFailed = true;
          break;
        }
      }
      if (s3DeleteFailed) continue;

      for (const f of files) {
        if (f.storageProvider === 'local' && f.storagePath && f.storagePath !== 'external') {
          const refCount = await countOtherContentFileLocalRefsMongo(f.storagePath, {
            excludeContentId: item.id,
          });
          if (refCount === 0) {
            const resolved = path.resolve(storageRoot, path.basename(f.storagePath));
            if (resolved.startsWith(storageRoot) && fs.existsSync(resolved)) {
              fs.unlinkSync(resolved);
            }
          }
        }
      }

      await permanentlyDeleteContentMongo({
        contentId: item.id,
        historyAction: 'auto_purged',
        historyDetails: {
          slug: item.slug,
          deletedAt: item.deletedAt,
          purgedAt: now.toISOString(),
          reason: `Automatically permanently removed after ${RETENTION_DAYS}-day recovery window expired.`,
        },
      });
      purgedCount += 1;
    }
    if (purgedCount > 0) invalidateCatalogCache();
    return purgedCount;
  } catch (err) {
    console.error('Auto-purge expired deleted contents error:', err);
    return 0;
  }
}

// GET /api/creator/dashboard (Parallelized for fast load)
router.get('/dashboard', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const creatorId = req.user!.id;

    const [contentBundle, profileDoc, finData, settingsMap] = await Promise.all([
      listCreatorDashboardContentsMongo(creatorId),
      getCreatorProfileByUserIdMongo(creatorId),
      listCreatorFinanceDashboardMongo(creatorId),
      getCachedAdminSettingsMap(),
    ]);
    const ensuredWallet = finData.wallet ?? (await ensureCreatorWalletMongo(creatorId));
    const myContents = contentBundle.items;
    const titleByContentId = new Map(myContents.map((c) => [c.id, c.title]));
    const profile = profileDoc
      ? {
          ...profileDoc,
          customCommissionRate:
            profileDoc.customCommissionRateBps !== null &&
            profileDoc.customCommissionRateBps !== undefined
              ? (profileDoc.customCommissionRateBps / 100).toFixed(2)
              : null,
        }
      : null;
    const effectiveCommissionRate = profile?.customCommissionRate
      ? Number(profile.customCommissionRate)
      : Number(settingsMap.default_commission_rate || 10);
    const totalViews = myContents.reduce((sum, c) => sum + c.viewsCount, 0);
    const totalDownloads = myContents.reduce((sum, c) => sum + Number(c.downloadsCount || 0), 0);
    const totalLikes = myContents.reduce((sum, c) => sum + c.likesCount, 0);
    const totalPurchases = myContents.reduce((sum, c) => sum + c.purchasesCount, 0);

    return res.json({
      profile,
      wallet: toWalletApiDto(ensuredWallet),
      minWithdrawalInr: Number(settingsMap.min_withdrawal_inr || 100),
      effectiveCommissionRate,
      analytics: {
        totalViews,
        totalDownloads,
        totalLikes,
        totalPurchases,
        publishedCount: myContents.filter((c) => c.status === 'approved').length,
        draftCount: myContents.filter((c) => c.status === 'draft').length,
        pendingCount: myContents.filter((c) => c.status === 'pending').length,
        rejectedCount: myContents.filter((c) => c.status === 'rejected').length,
        deletedCount: contentBundle.deletedCount,
      },
      contents: myContents.map((c) => ({
        ...c,
        coverImageUrl: resolvePublicCoverUrl(c.id, c.coverImageUrl),
      })),
      commissions: finData.commissions.map((c) => ({
        id: c.id,
        contentId: c.contentId,
        contentTitle: titleByContentId.get(c.contentId) || `Content #${c.contentId}`,
        grossAmountInr: paiseToInrString(c.grossAmountPaise),
        commissionRate: (c.commissionRateBps / 100).toFixed(2),
        commissionSource: c.commissionSource,
        platformCommissionInr: paiseToInrString(c.platformCommissionPaise),
        creatorEarningsInr: paiseToInrString(c.creatorEarningsPaise),
        status: c.status,
        createdAt: c.createdAt,
      })),
      withdrawals: finData.withdrawals.map(toWithdrawalApiDto),
      transactions: finData.transactions.map(toTransactionApiDto),
    });
  } catch (error) {
    if (isMongoFinanceUnavailableError(error) || isMongoContentUnavailableError(error) || isMongoAuthUnavailableError(error)) {
      return res.status(503).json({
        error: 'Creator dashboard database is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator dashboard error:', error);
    return res.status(500).json({ error: 'Unable to load creator dashboard.' });
  }
});

// ===== OVERVIEW DATE RANGE HELPERS (Asia/Kolkata IST calendar alignment) =====
const IST_OFFSET_MS = 330 * 60 * 1000;

function formatIstYmd(date: Date): string {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const base = new Date(`${ymd}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

function parseStrictYmd(raw: unknown): string | null {
  const s = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

function istStartUtc(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000+05:30`);
}

function istEndUtc(ymd: string): Date {
  return new Date(`${ymd}T23:59:59.999+05:30`);
}

function computeGrowthPct(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous <= 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

// GET /api/creator/overview (Dedicated, creator-isolated Creator Studio Overview metrics & feed)
router.get('/overview', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const creatorId = req.user!.id;
    const now = new Date();
    const todayYmd = formatIstYmd(now);
    const monthStartUtc = istStartUtc(`${todayYmd.slice(0, 7)}-01`);

    const rawRange = String(req.query.range || '30d').trim().toLowerCase();
    const validRanges = new Set(['today', '7d', '30d', '90d', 'year', 'custom']);
    const rangeKey = validRanges.has(rawRange) ? rawRange : '30d';

    const rawSortBy = String(req.query.sortBy || 'views').trim().toLowerCase();
    const sortBy = rawSortBy === 'sales' || rawSortBy === 'earnings' ? rawSortBy : 'views';

    let startDateYmd = addDaysYmd(todayYmd, -29);
    let endDateYmd = todayYmd;
    let rangeStartUtc = istStartUtc(startDateYmd);
    let rangeEndUtc = now;
    let prevStartUtc = new Date(rangeStartUtc.getTime() - 30 * 86_400_000);
    let prevEndUtc = new Date(rangeStartUtc.getTime() - 1);
    let rangeLabel = 'Last 30 Days';
    let comparisonLabel = 'vs prior 30d';

    if (rangeKey === 'today') {
      startDateYmd = todayYmd;
      endDateYmd = todayYmd;
      rangeStartUtc = istStartUtc(todayYmd);
      rangeEndUtc = now;
      const yesterdayYmd = addDaysYmd(todayYmd, -1);
      prevStartUtc = istStartUtc(yesterdayYmd);
      prevEndUtc = istEndUtc(yesterdayYmd);
      rangeLabel = 'Today';
      comparisonLabel = 'vs yesterday';
    } else if (rangeKey === '7d' || rangeKey === '30d' || rangeKey === '90d') {
      const days = rangeKey === '7d' ? 7 : rangeKey === '90d' ? 90 : 30;
      startDateYmd = addDaysYmd(todayYmd, -(days - 1));
      endDateYmd = todayYmd;
      rangeStartUtc = istStartUtc(startDateYmd);
      rangeEndUtc = now;
      prevEndUtc = new Date(rangeStartUtc.getTime() - 1);
      prevStartUtc = new Date(rangeStartUtc.getTime() - days * 86_400_000);
      rangeLabel = `Last ${days} Days`;
      comparisonLabel = `vs prior ${days}d`;
    } else if (rangeKey === 'year') {
      startDateYmd = `${todayYmd.slice(0, 4)}-01-01`;
      endDateYmd = todayYmd;
      rangeStartUtc = istStartUtc(startDateYmd);
      rangeEndUtc = now;
      const spanMs = Math.max(86_400_000, rangeEndUtc.getTime() - rangeStartUtc.getTime());
      prevEndUtc = new Date(rangeStartUtc.getTime() - 1);
      prevStartUtc = new Date(rangeStartUtc.getTime() - spanMs);
      rangeLabel = `This Year (${todayYmd.slice(0, 4)})`;
      comparisonLabel = 'vs prior period';
    } else if (rangeKey === 'custom') {
      const parsedStart = parseStrictYmd(req.query.startDate);
      const parsedEnd = parseStrictYmd(req.query.endDate);
      if (!parsedStart || !parsedEnd) {
        return res.status(400).json({
          error: 'Please select valid start and end dates (YYYY-MM-DD) for custom date filtering.',
        });
      }
      if (parsedStart > parsedEnd) {
        return res.status(400).json({ error: 'Start date cannot be later than end date.' });
      }
      const sUtc = istStartUtc(parsedStart);
      const eUtc = istEndUtc(parsedEnd);
      const spanDays = Math.ceil((eUtc.getTime() - sUtc.getTime()) / 86_400_000);
      if (spanDays > 1826) {
        return res.status(400).json({ error: 'Custom date range cannot exceed 5 years.' });
      }
      startDateYmd = parsedStart;
      endDateYmd = parsedEnd;
      rangeStartUtc = sUtc;
      rangeEndUtc = eUtc;
      const spanMs = eUtc.getTime() - sUtc.getTime() + 1;
      prevEndUtc = new Date(sUtc.getTime() - 1);
      prevStartUtc = new Date(sUtc.getTime() - spanMs);
      rangeLabel = parsedStart === parsedEnd ? parsedStart : `${parsedStart} to ${parsedEnd}`;
      comparisonLabel = 'vs previous period';
    }

    const [
      userRow,
      profileDoc,
      walletDoc,
      settingsMap,
      creatorContentsDocs,
      overviewFin,
      categoriesDocs,
      recentHistoryRows,
      recentFinanceDashboard,
      recentFollowerRows,
      recentModerationNotifs,
    ] = await Promise.all([
      getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users).findOne(
        { id: creatorId },
        {
          projection: {
            _id: 0,
            id: 1,
            name: 1,
            username: 1,
            publicUid: 1,
            avatarUrl: 1,
            role: 1,
            status: 1,
            createdAt: 1,
          },
        }
      ),
      getCreatorProfileByUserIdMongo(creatorId),
      getCreatorWalletMongo(creatorId),
      getCachedAdminSettingsMap(),
      getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents)
        .find({ creatorId })
        .toArray(),
      listCreatorOverviewFinanceMongo(creatorId),
      getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories)
        .find({}, { projection: { _id: 0, id: 1, name: 1 } })
        .toArray(),
      (async () => {
        const hist = await listCreatorContentHistoryMongo(creatorId, 8);
        const cIds = Array.from(
          new Set(hist.map((h) => h.contentId).filter((v): v is number => typeof v === 'number' && v > 0))
        );
        const metaById = new Map<number, { slug: string | null; deletedAt: Date | null }>();
        if (cIds.length > 0) {
          const snaps = await Promise.all(cIds.map((cid) => getAdminHistoryContentSnapshotMongo(cid)));
          for (const s of snaps) {
            if (s) metaById.set(s.id, { slug: s.slug, deletedAt: s.deletedAt });
          }
        }
        return hist.map((h) => {
          const meta = h.contentId ? metaById.get(h.contentId) : undefined;
          return {
            id: h.id,
            contentId: h.contentId,
            action: h.action,
            contentTitle: h.contentTitle,
            contentType: h.contentType,
            createdAt: h.createdAt,
            slug: meta?.slug ?? null,
            deletedAt: meta?.deletedAt ?? null,
          };
        });
      })(),
      listCreatorFinanceDashboardMongo(creatorId),
      listCreatorFollowersMongo(creatorId, 6),
      listUserNotificationsMongo(creatorId, {
        limit: 6,
        types: ['content_approved', 'content_rejected', 'creator_activated'],
      }),
    ]);

    const activeContents = creatorContentsDocs.filter((c) => !c.deletedAt);
    const activeContentIds = activeContents.map((c) => c.id);
    const categoryNameById = new Map(categoriesDocs.map((cat) => [cat.id, cat.name]));

    let rangeDownloadsCount = 0;
    let prevRangeDownloadsCount = 0;
    if (activeContentIds.length > 0) {
      const downloadsCol = getMongoCollection<ContentDownloadDoc>(MONGO_COLLECTIONS.contentDownloads);
      [rangeDownloadsCount, prevRangeDownloadsCount] = await Promise.all([
        downloadsCol.countDocuments({
          contentId: { $in: activeContentIds },
          createdAt: { $gte: rangeStartUtc, $lte: rangeEndUtc },
        }),
        downloadsCol.countDocuments({
          contentId: { $in: activeContentIds },
          createdAt: { $gte: prevStartUtc, $lte: prevEndUtc },
        }),
      ]);
    }

    const comms = overviewFin.creditedCommissions;
    let lifetimeEarn = 0;
    let lifetimeSales = 0;
    let monthEarn = 0;
    let monthSales = 0;
    let rangeEarn = 0;
    let rangeGross = 0;
    let rangeComm = 0;
    let rangeSales = 0;
    let prevEarn = 0;
    let prevSales = 0;
    const earningsByContentPaise = new Map<number, number>();
    for (const c of comms) {
      lifetimeEarn += c.creatorEarningsPaise;
      lifetimeSales += 1;
      earningsByContentPaise.set(
        c.contentId,
        (earningsByContentPaise.get(c.contentId) || 0) + c.creatorEarningsPaise
      );
      if (c.createdAt >= monthStartUtc) {
        monthEarn += c.creatorEarningsPaise;
        monthSales += 1;
      }
      if (c.createdAt >= rangeStartUtc && c.createdAt <= rangeEndUtc) {
        rangeEarn += c.creatorEarningsPaise;
        rangeGross += c.grossAmountPaise;
        rangeComm += c.platformCommissionPaise;
        rangeSales += 1;
      }
      if (c.createdAt >= prevStartUtc && c.createdAt <= prevEndUtc) {
        prevEarn += c.creatorEarningsPaise;
        prevSales += 1;
      }
    }

    const cAgg = {
      total_count: activeContents.length,
      published_count: activeContents.filter((c) => c.status === 'approved').length,
      draft_count: activeContents.filter((c) => c.status === 'draft').length,
      pending_count: activeContents.filter((c) => c.status === 'pending' || c.status === 'changes_requested').length,
      rejected_count: activeContents.filter((c) => c.status === 'rejected' || c.status === 'removed').length,
      deleted_count: creatorContentsDocs.length - activeContents.length,
      total_views: activeContents.reduce((sum, c) => sum + Number(c.viewsCount || 0), 0),
      total_downloads: activeContents.reduce((sum, c) => sum + Number(c.downloadsCount || 0), 0),
      total_likes: activeContents.reduce((sum, c) => sum + Number(c.likesCount || 0), 0),
      total_content_sales: activeContents.reduce((sum, c) => sum + Number(c.purchasesCount || 0), 0),
    };

    const commissionAggResult = {
      rows: [
        {
          lifetime_earnings_inr: paiseToInrString(lifetimeEarn),
          lifetime_sales_count: lifetimeSales,
          this_month_earnings_inr: paiseToInrString(monthEarn),
          this_month_sales_count: monthSales,
          range_earnings_inr: paiseToInrString(rangeEarn),
          range_gross_inr: paiseToInrString(rangeGross),
          range_commission_inr: paiseToInrString(rangeComm),
          range_sales_count: rangeSales,
          prev_range_earnings_inr: paiseToInrString(prevEarn),
          prev_range_sales_count: prevSales,
        },
      ],
    };

    const contentMetaForSales = new Map(
      creatorContentsDocs.map((c) => [c.id, { title: c.title, slug: c.slug }])
    );
    const recentSaleRows = recentFinanceDashboard.commissions.slice(0, 8).map((c) => {
      const cm = contentMetaForSales.get(c.contentId);
      return {
        id: c.id,
        contentId: c.contentId,
        contentTitle: cm?.title || `Content #${c.contentId}`,
        contentSlug: cm?.slug || String(c.contentId),
        grossAmountInr: paiseToInrString(c.grossAmountPaise),
        creatorEarningsInr: paiseToInrString(c.creatorEarningsPaise),
        status: c.status,
        createdAt: c.createdAt,
      };
    });
    const recentWithdrawalRows = recentFinanceDashboard.withdrawals.slice(0, 6).map((w) => ({
      id: w.id,
      amountInr: paiseToInrString(w.amountPaise),
      payoutMethod: w.payoutMethod,
      status: w.status,
      payoutReference: w.payoutReference,
      adminNote: w.adminNote,
      reviewedAt: w.reviewedAt,
      paidAt: w.paidAt,
      createdAt: w.createdAt,
    }));

    const topContentResult = {
      rows: [...activeContents]
        .sort((a, b) => {
          const earnA = earningsByContentPaise.get(a.id) || 0;
          const earnB = earningsByContentPaise.get(b.id) || 0;
          if (sortBy === 'sales' || sortBy === 'earnings') {
            if (earnB !== earnA) return earnB - earnA;
            if ((b.purchasesCount || 0) !== (a.purchasesCount || 0)) return (b.purchasesCount || 0) - (a.purchasesCount || 0);
            if ((b.viewsCount || 0) !== (a.viewsCount || 0)) return (b.viewsCount || 0) - (a.viewsCount || 0);
          } else {
            if ((b.viewsCount || 0) !== (a.viewsCount || 0)) return (b.viewsCount || 0) - (a.viewsCount || 0);
            if ((b.purchasesCount || 0) !== (a.purchasesCount || 0)) return (b.purchasesCount || 0) - (a.purchasesCount || 0);
            if (earnB !== earnA) return earnB - earnA;
          }
          return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
        })
        .slice(0, 5)
        .map((c) => ({
          id: c.id,
          title: c.title,
          slug: c.slug,
          cover_image_url: c.coverImageUrl,
          content_type: c.contentType,
          category_name: c.categoryId ? categoryNameById.get(c.categoryId) || null : null,
          status: c.status,
          is_free: c.isFree,
          price_inr: paiseToInrNumber(c.pricePaise),
          views_count: c.viewsCount,
          downloads_count: c.downloadsCount,
          purchases_count: c.purchasesCount,
          avg_rating: Number(((c.avgRatingHundredths || 0) / 100).toFixed(2)),
          net_earnings_inr: paiseToInrNumber(earningsByContentPaise.get(c.id) || 0),
        })),
    };

    const wallet = walletDoc
      ? toWalletApiDto(walletDoc)
      : toWalletApiDto(await ensureCreatorWalletMongo(creatorId));

    if (!userRow) {
      return res.status(404).json({ error: 'Creator account not found.' });
    }

    const profile = profileDoc
      ? {
          ...profileDoc,
          customCommissionRate:
            profileDoc.customCommissionRateBps !== null &&
            profileDoc.customCommissionRateBps !== undefined
              ? (profileDoc.customCommissionRateBps / 100).toFixed(2)
              : null,
        }
      : null;

    const effectiveCommissionRate = profile?.customCommissionRate
      ? Number(profile.customCommissionRate)
      : Number(settingsMap.default_commission_rate || 10);

    const fAgg = (commissionAggResult.rows?.[0] || {}) as Record<string, unknown>;

    const totalViews = Number(cAgg.total_views || 0);
    const totalDownloads = Number(cAgg.total_downloads || 0);
    const totalContentSales = Number(cAgg.total_content_sales || 0);
    const lifetimeSalesCount = Math.max(Number(fAgg.lifetime_sales_count || 0), totalContentSales);
    const lifetimeEarningsInr = Number(wallet?.totalEarningsInr || 0);
    const availableBalanceInr = Number(wallet?.availableBalanceInr || 0);
    const pendingBalanceInr = Number(wallet?.pendingEarningsInr || 0);
    const withdrawnAmountInr = Number(wallet?.withdrawnAmountInr || 0);

    const thisMonthEarningsInr = Number(fAgg.this_month_earnings_inr || 0);
    const thisMonthSalesCount = Number(fAgg.this_month_sales_count || 0);
    const rangeEarningsInr = Number(fAgg.range_earnings_inr || 0);
    const rangeGrossInr = Number(fAgg.range_gross_inr || 0);
    const rangeCommissionInr = Number(fAgg.range_commission_inr || 0);
    const rangeSalesCount = Number(fAgg.range_sales_count || 0);
    const prevRangeEarningsInr = Number(fAgg.prev_range_earnings_inr || 0);
    const prevRangeSalesCount = Number(fAgg.prev_range_sales_count || 0);

    const topContent = (topContentResult.rows || []).map((r: Record<string, unknown>) => ({
      id: Number(r.id),
      title: String(r.title || ''),
      slug: String(r.slug || ''),
      coverImageUrl: resolvePublicCoverUrl(Number(r.id), (r.cover_image_url as string | null) || null),
      contentType: String(r.content_type || 'Notes'),
      categoryName: (r.category_name as string | null) || null,
      status: String(r.status || 'draft'),
      isFree: Boolean(r.is_free),
      priceInr: Number(r.price_inr || 0),
      viewsCount: Number(r.views_count || 0),
      downloadsCount: Number(r.downloads_count || 0),
      purchasesCount: Number(r.purchases_count || 0),
      avgRating: Number(r.avg_rating || 0),
      earningsInr: Number(r.net_earnings_inr || 0),
    }));

    type OverviewActivity = {
      id: string;
      category: 'content' | 'sale' | 'withdrawal' | 'follower' | 'moderation';
      title: string;
      reference: string;
      status: string;
      createdAt: string;
      link: string;
    };

    const activities: OverviewActivity[] = [];

    for (const h of recentHistoryRows) {
      const actionLabelMap: Record<string, string> = {
        created: 'Created content',
        updated: 'Updated content',
        published: 'Published content',
        submitted_for_review: 'Submitted for review',
        resubmitted: 'Resubmitted for review',
        under_review: 'Moved to under review',
        approved: 'Approved by moderator',
        changes_requested: 'Changes requested by moderator',
        rejected: 'Rejected by moderator',
        removed: 'Removed by moderator',
        duplicated: 'Duplicated to Draft',
        moved_to_draft: 'Moved to Draft',
        deleted: 'Moved to Recovery Bin',
        recovered: 'Recovered content',
        permanently_deleted: 'Permanently deleted content',
        auto_purged: 'Expired from Recovery Bin',
      };
      const label = actionLabelMap[h.action] || 'Content update';
      const canOpenContent = Boolean(h.slug) && !h.deletedAt && h.action !== 'deleted' && h.action !== 'permanently_deleted' && h.action !== 'auto_purged';
      activities.push({
        id: `hist-${h.id}`,
        category: 'content',
        title: `${label}: ${h.contentTitle}`,
        reference: h.contentType || 'Publication',
        status: h.action,
        createdAt: new Date(h.createdAt).toISOString(),
        link: canOpenContent ? `#/content/${h.slug}` : '#/creator/history',
      });
    }

    for (const s of recentSaleRows) {
      const isReversed = s.status === 'reversed';
      activities.push({
        id: `sale-${s.id}`,
        category: 'sale',
        title: `${isReversed ? 'Sale refunded' : 'New sale'}: ${s.contentTitle}`,
        reference: isReversed
          ? `Reversed ₹${Number(s.creatorEarningsInr).toFixed(2)}`
          : `Earned +₹${Number(s.creatorEarningsInr).toFixed(2)} (Gross ₹${Number(s.grossAmountInr).toFixed(0)})`,
        status: s.status,
        createdAt: new Date(s.createdAt).toISOString(),
        link: '#/creator/earnings',
      });
    }

    for (const w of recentWithdrawalRows) {
      const eventDate = w.paidAt || w.reviewedAt || w.createdAt;
      const statusTitles: Record<string, string> = {
        pending: `Withdrawal requested: ₹${Number(w.amountInr).toFixed(2)}`,
        approved: `Withdrawal approved: ₹${Number(w.amountInr).toFixed(2)}`,
        paid: `Payout completed: ₹${Number(w.amountInr).toFixed(2)}`,
        rejected: `Withdrawal declined: ₹${Number(w.amountInr).toFixed(2)}`,
      };
      activities.push({
        id: `wd-${w.id}`,
        category: 'withdrawal',
        title: statusTitles[w.status] || `Withdrawal update: ₹${Number(w.amountInr).toFixed(2)}`,
        reference: w.payoutReference
          ? `Ref: ${w.payoutReference}`
          : `${String(w.payoutMethod || 'upi').toUpperCase()} · ${w.adminNote || 'Pending review'}`,
        status: w.status,
        createdAt: new Date(eventDate).toISOString(),
        link: '#/creator/withdrawals',
      });
    }

    for (const f of recentFollowerRows) {
      activities.push({
        id: `fol-${f.id}`,
        category: 'follower',
        title: `New follower: ${f.followerName}`,
        reference: 'Started following your publications',
        status: 'active',
        createdAt: new Date(f.createdAt).toISOString(),
        link: `#/creator-profile/${creatorId}`,
      });
    }

    for (const n of recentModerationNotifs) {
      activities.push({
        id: `notif-${n.id}`,
        category: 'moderation',
        title: n.title,
        reference: n.message,
        status: n.type === 'content_rejected' ? 'rejected' : 'approved',
        createdAt: new Date(n.createdAt).toISOString(),
        link: n.link || '#/creator/pending',
      });
    }

    activities.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return res.json({
      creatorHeader: {
        id: userRow.id,
        name: userRow.name,
        displayName: profile?.displayName || userRow.name,
        tagline: profile?.tagline || null,
        expertise: profile?.expertise || null,
        avatarUrl: resolvePublicAvatarUrl(userRow.id, userRow.avatarUrl),
        verified: Boolean(profile?.verified),
        accountStatus: userRow.status,
        role: userRow.role,
        publicUid: userRow.publicUid || null,
        username: userRow.username || null,
        followerCount: Number(profile?.followerCount || 0),
        effectiveCommissionRate,
        motto: 'Create • Share • Earn',
      },
      filter: {
        range: rangeKey,
        rangeLabel,
        comparisonLabel,
        startDate: startDateYmd,
        endDate: endDateYmd,
        sortBy,
        timezone: 'Asia/Kolkata',
      },
      quickStats: {
        totalViews,
        viewsGrowthPct: null,
        totalDownloads,
        downloadsGrowthPct: computeGrowthPct(rangeDownloadsCount, prevRangeDownloadsCount),
        rangeDownloadsCount,
        totalSales: lifetimeSalesCount,
        rangeSalesCount,
        salesGrowthPct: computeGrowthPct(rangeSalesCount, prevRangeSalesCount),
        totalEarningsInr: lifetimeEarningsInr,
        rangeEarningsInr,
        earningsGrowthPct: computeGrowthPct(rangeEarningsInr, prevRangeEarningsInr),
      },
      earningsOverview: {
        lifetimeEarningsInr,
        availableBalanceInr,
        pendingBalanceInr,
        withdrawnAmountInr,
        thisMonthEarningsInr,
        thisMonthSalesCount,
        rangeEarningsInr,
        rangeGrossInr,
        rangeCommissionInr,
        rangeSalesCount,
        previousRangeEarningsInr: prevRangeEarningsInr,
        growthPct: computeGrowthPct(rangeEarningsInr, prevRangeEarningsInr),
        minWithdrawalInr: Number(settingsMap.min_withdrawal_inr || 100),
      },
      contentPerformance: {
        totalCount: Number(cAgg.total_count || 0),
        publishedCount: Number(cAgg.published_count || 0),
        draftCount: Number(cAgg.draft_count || 0),
        pendingCount: Number(cAgg.pending_count || 0),
        rejectedCount: Number(cAgg.rejected_count || 0),
        deletedCount: Number(cAgg.deleted_count || 0),
        totalLikes: Number(cAgg.total_likes || 0),
      },
      topContent,
      recentActivity: activities.slice(0, 10),
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return res.status(503).json({
        error: 'Creator history service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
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
    console.error('Creator overview error:', error);
    return res.status(500).json({ error: 'Unable to load creator overview.' });
  }
});

// ===== CREATOR ANALYTICS SYSTEM ROUTES (Strictly Read-Only, Creator-Isolated) =====

function handleAnalyticsError(res: import('express').Response, error: unknown, fallbackMsg: string) {
  if (error instanceof AnalyticsValidationError) {
    return res.status(error.statusCode).json({ error: error.message });
  }
  if (isMongoAnalyticsUnavailableError(error)) {
    return res.status(503).json({
      error: 'Analytics service is temporarily unavailable. Please retry.',
      code: 'DB_BACKEND_UNAVAILABLE',
      retryable: true,
    });
  }
  console.error(fallbackMsg, error);
  return res.status(500).json({ error: fallbackMsg });
}

// GET /api/creator/analytics (Content Performance Analytics Dashboard)
router.get('/analytics', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getCreatorAnalyticsOverview(req.user!.id, range);
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load creator performance analytics.');
  }
});

// GET /api/creator/analytics/views
router.get('/analytics/views', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getCreatorViewsAnalytics(req.user!.id, range);
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load views analytics.');
  }
});

// GET /api/creator/analytics/likes
router.get('/analytics/likes', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getCreatorLikesAnalytics(req.user!.id, range);
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load likes analytics.');
  }
});

// GET /api/creator/analytics/sales
router.get('/analytics/sales', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getCreatorSalesAnalytics(req.user!.id, range, {
      orderStatus: String(req.query.orderStatus || 'all'),
      page: parsePositiveInt(req.query.page) || 1,
      limit: parsePositiveInt(req.query.limit) || 10,
    });
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load sales analytics.');
  }
});

// GET /api/creator/analytics/earnings
router.get('/analytics/earnings', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getCreatorEarningsAnalytics(req.user!.id, range, {
      page: parsePositiveInt(req.query.page) || 1,
      limit: parsePositiveInt(req.query.limit) || 10,
    });
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load earnings analytics.');
  }
});

// GET /api/creator/analytics/publications (View All paginated, searchable, filterable publications analytics)
router.get('/analytics/publications', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getCreatorAnalyticsPublicationsList(req.user!.id, range, {
      metric: String(req.query.metric || 'overview'),
      q: String(req.query.q || ''),
      contentType: String(req.query.contentType || 'all'),
      tier: String(req.query.tier || 'all'),
      sort: req.query.sort ? String(req.query.sort) : undefined,
      page: parsePositiveInt(req.query.page) || 1,
      limit: parsePositiveInt(req.query.limit) || 12,
    });
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load publications analytics list.');
  }
});

// GET /api/creator/analytics/publications/:id (Individual Publication Performance Details)
router.get('/analytics/publications/:id', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.params.id);
    if (!contentId) {
      return res.status(400).json({ error: 'Invalid publication ID.' });
    }
    const range = resolveAnalyticsDateRange(req.query.range, req.query.startDate, req.query.endDate);
    const payload = await getPublicationAnalyticsDetail(
      contentId,
      { id: req.user!.id, role: req.user!.role },
      range
    );
    return res.json(payload);
  } catch (error) {
    return handleAnalyticsError(res, error, 'Unable to load publication performance details.');
  }
});

// GET /api/creator/history (Submission History, Chronological Activity History, and 15-day Recovery / Trash)
router.get('/history', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    await purgeExpiredDeletedContents();
    const creatorId = req.user!.id;

    const qRaw = String(req.query.q || '').trim().slice(0, 120);
    const qNorm = normalizeEduQuery(qRaw);
    const submissionStatusFilter = String(req.query.submissionStatus || 'all').toLowerCase();
    const dateRange = ['today', '7d', '30d', '90d', 'year', 'custom'].includes(
      String(req.query.dateRange || '').toLowerCase()
    )
      ? String(req.query.dateRange).toLowerCase()
      : 'all';
    const subPage = Math.max(1, parsePositiveInt(req.query.subPage || req.query.page) || 1);
    const actPage = Math.max(1, parsePositiveInt(req.query.actPage || req.query.page) || 1);
    const limit = Math.min(30, Math.max(1, parsePositiveInt(req.query.limit) || 15));

    let dateStartUtc: Date | null = null;
    let dateEndUtc: Date | null = null;
    if (dateRange !== 'all') {
      const todayYmd = formatIstYmd(new Date());
      if (dateRange === 'today') {
        dateStartUtc = istStartUtc(todayYmd);
      } else if (dateRange === '7d') {
        dateStartUtc = istStartUtc(addDaysYmd(todayYmd, -6));
      } else if (dateRange === '30d') {
        dateStartUtc = istStartUtc(addDaysYmd(todayYmd, -29));
      } else if (dateRange === '90d') {
        dateStartUtc = istStartUtc(addDaysYmd(todayYmd, -89));
      } else if (dateRange === 'year') {
        dateStartUtc = istStartUtc(`${todayYmd.slice(0, 4)}-01-01`);
      } else if (dateRange === 'custom') {
        const s = parseStrictYmd(req.query.startDate);
        const e = parseStrictYmd(req.query.endDate);
        if (s) dateStartUtc = istStartUtc(s);
        if (e) dateEndUtc = istEndUtc(e);
      }
    }

    const matchesDateFilter = (dt: Date | string | null | undefined) => {
      if (!dateStartUtc && !dateEndUtc) return true;
      if (!dt) return false;
      const ms = new Date(dt).getTime();
      if (dateStartUtc && ms < dateStartUtc.getTime()) return false;
      if (dateEndUtc && ms > dateEndUtc.getTime()) return false;
      return true;
    };

    const matchesTextFilter = (fields: Array<string | null | undefined>) => {
      if (!qRaw) return true;
      const combined = fields.filter(Boolean).join(' ');
      const lower = combined.toLowerCase();
      if (lower.includes(qRaw.toLowerCase())) return true;
      if (qNorm && normalizeEduQuery(combined).includes(qNorm)) return true;
      return false;
    };

    const [allCreatorContentDocs, categoriesDocs, subjectsDocs, allHistoryLogs] = await Promise.all([
      getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents)
        .find({ creatorId })
        .sort({ updatedAt: -1 })
        .toArray(),
      getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories)
        .find({}, { projection: { _id: 0, id: 1, name: 1 } })
        .toArray(),
      getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects)
        .find({}, { projection: { _id: 0, id: 1, name: 1 } })
        .toArray(),
      listCreatorContentHistoryMongo(creatorId, 500),
    ]);

    const categoryNameById = new Map(categoriesDocs.map((c) => [c.id, c.name]));
    const subjectNameById = new Map(subjectsDocs.map((s) => [s.id, s.name]));

    const recoverableItems = allCreatorContentDocs
      .filter((c) => Boolean(c.deletedAt))
      .sort((a, b) => new Date(b.deletedAt!).getTime() - new Date(a.deletedAt!).getTime())
      .map((c) => ({
        id: c.id,
        title: c.title,
        slug: c.slug,
        coverImageUrl: c.coverImageUrl,
        authorName: c.authorName,
        publisherName: c.publisherName,
        shortDescription: c.shortDescription,
        contentType: c.contentType,
        language: c.language,
        priceInr: paiseToInrString(c.pricePaise),
        isFree: c.isFree,
        previousStatus: c.previousStatus,
        viewsCount: c.viewsCount,
        likesCount: c.likesCount,
        purchasesCount: c.purchasesCount,
        categoryName: c.categoryId ? categoryNameById.get(c.categoryId) || null : null,
        subjectName: c.subjectId ? subjectNameById.get(c.subjectId) || null : null,
        deletedAt: c.deletedAt,
        purgeAfter: c.purgeAfter,
        createdAt: c.createdAt,
      }));

    const allCreatorContents = allCreatorContentDocs.map((c) => ({
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      status: c.status,
      rejectionReason: c.rejectionReason,
      isFree: c.isFree,
      priceInr: paiseToInrString(c.pricePaise),
      deletedAt: c.deletedAt,
      publishedAt: c.publishedAt,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      categoryName: c.categoryId ? categoryNameById.get(c.categoryId) || null : null,
      subjectName: c.subjectId ? subjectNameById.get(c.subjectId) || null : null,
    }));

    const contentIds = allCreatorContents.map((c) => c.id);
    const contentIdStrings = contentIds.map((id) => String(id));
    const modAuditRows =
      contentIdStrings.length > 0
        ? await listContentAuditLogsByEntityIdsMongo(contentIdStrings, 300)
        : [];

    const historyByContentId = new Map<number, Array<(typeof allHistoryLogs)[number]>>();
    for (const h of allHistoryLogs) {
      if (!h.contentId) continue;
      const arr = historyByContentId.get(h.contentId) || [];
      arr.push(h);
      historyByContentId.set(h.contentId, arr);
    }

    const auditsByContentId = new Map<number, Array<(typeof modAuditRows)[number]>>();
    for (const a of modAuditRows) {
      const parsedId = Number(a.entityId);
      if (!Number.isInteger(parsedId) || parsedId <= 0) continue;
      const arr = auditsByContentId.get(parsedId) || [];
      arr.push(a);
      auditsByContentId.set(parsedId, arr);
    }

    const submissionCandidates = allCreatorContents.filter((c) => {
      if (c.deletedAt) return false;
      const logs = historyByContentId.get(c.id) || [];
      const hasSubmissionLog = logs.some((l) =>
        ['submitted_for_review', 'resubmitted', 'approved', 'rejected', 'changes_requested', 'removed', 'under_review'].includes(
          l.action
        )
      );
      return (
        hasSubmissionLog ||
        ['pending', 'changes_requested', 'approved', 'rejected', 'removed'].includes(c.status)
      );
    });

    const submissionRecordsAll = submissionCandidates
      .map((c) => {
        const logs = historyByContentId.get(c.id) || [];
        const audits = auditsByContentId.get(c.id) || [];

        const submissionLogs = logs.filter((l) =>
          ['submitted_for_review', 'resubmitted'].includes(l.action)
        );
        const resubmissionCount = logs.filter((l) => l.action === 'resubmitted').length;

        const firstSubmitLog = submissionLogs[submissionLogs.length - 1] || null;
        const latestSubmitLog = submissionLogs[0] || null;
        const submittedAt =
          firstSubmitLog?.createdAt ||
          (c.status !== 'draft' ? c.createdAt : null);
        const lastActivityAt =
          latestSubmitLog?.createdAt ||
          c.publishedAt ||
          c.updatedAt ||
          c.createdAt;

        const reviewEvents: Array<{ status: string; feedback: string | null; reviewedAt: string }> = [];
        for (const l of logs) {
          if (['approved', 'rejected', 'changes_requested', 'removed'].includes(l.action)) {
            const det = (l.details || {}) as Record<string, unknown>;
            reviewEvents.push({
              status: l.action,
              feedback:
                typeof det.feedback === 'string' && det.feedback.trim()
                  ? det.feedback.trim()
                  : null,
              reviewedAt: new Date(l.createdAt).toISOString(),
            });
          } else if (l.action === 'resubmitted') {
            const det = (l.details || {}) as Record<string, unknown>;
            if (typeof det.previousFeedback === 'string' && det.previousFeedback.trim()) {
              reviewEvents.push({
                status: String(det.previousStatus || 'changes_requested'),
                feedback: det.previousFeedback.trim(),
                reviewedAt: new Date(l.createdAt).toISOString(),
              });
            }
          }
        }
        for (const a of audits) {
          if (a.action !== 'moderate_content') continue;
          const det = (a.details || {}) as Record<string, unknown>;
          const st = String(det.status || '');
          if (!['approved', 'rejected', 'changes_requested', 'removed'].includes(st)) continue;
          const fb =
            typeof det.rejectionReason === 'string' && det.rejectionReason.trim()
              ? det.rejectionReason.trim()
              : null;
          const ts = new Date(a.createdAt).toISOString();
          const alreadyHas = reviewEvents.some(
            (ev) => ev.status === st && Math.abs(new Date(ev.reviewedAt).getTime() - new Date(ts).getTime()) < 5000
          );
          if (!alreadyHas) {
            reviewEvents.push({ status: st, feedback: fb, reviewedAt: ts });
          }
        }
        reviewEvents.sort((a, b) => new Date(b.reviewedAt).getTime() - new Date(a.reviewedAt).getTime());

        const latestReview = reviewEvents[0] || null;
        const latestFeedback =
          c.rejectionReason ||
          latestReview?.feedback ||
          null;
        const lastReviewedAt =
          latestReview?.reviewedAt ||
          (c.status === 'approved' && c.publishedAt ? new Date(c.publishedAt).toISOString() : null);

        const displayReviewStatus =
          c.status === 'pending' && resubmissionCount > 0
            ? 'resubmitted'
            : c.status === 'pending'
            ? 'under_review'
            : c.status;

        return {
          id: c.id,
          title: c.title,
          slug: c.slug,
          coverImageUrl: resolvePublicCoverUrl(c.id, c.coverImageUrl),
          contentType: c.contentType,
          categoryName: c.categoryName,
          subjectName: c.subjectName,
          isFree: c.isFree,
          priceInr: Number(c.priceInr || 0),
          status: c.status,
          displayStatus: displayReviewStatus,
          resubmissionCount,
          submittedAt,
          lastActivityAt,
          lastReviewedAt,
          latestFeedback,
          reviewEvents,
        };
      })
      .sort((a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime());

    const summary = {
      totalActivities: allHistoryLogs.length,
      totalSubmissions: submissionRecordsAll.length,
      underReviewCount: submissionRecordsAll.filter((s) => s.status === 'pending').length,
      changesRequestedCount: submissionRecordsAll.filter((s) => s.status === 'changes_requested').length,
      approvedCount: submissionRecordsAll.filter((s) => s.status === 'approved').length,
      rejectedCount: submissionRecordsAll.filter((s) => s.status === 'rejected' || s.status === 'removed').length,
      trashCount: recoverableItems.length,
    };

    const filteredSubmissions = submissionRecordsAll.filter((s) => {
      if (submissionStatusFilter !== 'all') {
        if (submissionStatusFilter === 'submitted') {
          // Matches items that were submitted (all submission records qualify unless strictly draft)
        } else if (submissionStatusFilter === 'under_review' || submissionStatusFilter === 'pending') {
          if (s.status !== 'pending') return false;
        } else if (submissionStatusFilter === 'changes_requested') {
          if (s.status !== 'changes_requested') return false;
        } else if (submissionStatusFilter === 'resubmitted') {
          if (s.resubmissionCount <= 0) return false;
        } else if (submissionStatusFilter === 'approved') {
          if (s.status !== 'approved') return false;
        } else if (submissionStatusFilter === 'rejected') {
          if (s.status !== 'rejected' && s.status !== 'removed') return false;
        }
      }
      if (!matchesDateFilter(s.submittedAt || s.lastActivityAt)) return false;
      if (
        !matchesTextFilter([
          s.title,
          s.contentType,
          s.categoryName,
          s.subjectName,
          s.latestFeedback,
          s.status,
        ])
      ) {
        return false;
      }
      return true;
    });

    const filteredActivities = allHistoryLogs.filter((h) => {
      if (!matchesDateFilter(h.createdAt)) return false;
      const detStr = h.details ? JSON.stringify(h.details) : '';
      if (!matchesTextFilter([h.contentTitle, h.contentType, h.action, h.authorName, detStr])) {
        return false;
      }
      return true;
    });

    const filteredTrash = recoverableItems.filter((r) => {
      if (!matchesDateFilter(r.deletedAt)) return false;
      if (
        !matchesTextFilter([
          r.title,
          r.contentType,
          r.categoryName,
          r.subjectName,
          r.shortDescription,
          r.previousStatus,
        ])
      ) {
        return false;
      }
      return true;
    });

    const subTotal = filteredSubmissions.length;
    const subTotalPages = Math.max(1, Math.ceil(subTotal / limit));
    const clampedSubPage = Math.min(subTotalPages, subPage);
    const pagedSubmissions = filteredSubmissions.slice(
      (clampedSubPage - 1) * limit,
      clampedSubPage * limit
    );

    const actTotal = filteredActivities.length;
    const actTotalPages = Math.max(1, Math.ceil(actTotal / limit));
    const clampedActPage = Math.min(actTotalPages, actPage);
    const pagedActivities = filteredActivities.slice(
      (clampedActPage - 1) * limit,
      clampedActPage * limit
    );

    const safeTrash = filteredTrash.map((r) => ({
      ...r,
      coverImageUrl: resolvePublicCoverUrl(r.id, r.coverImageUrl),
    }));

    return res.json({
      retentionDays: RETENTION_DAYS,
      summary,
      deletedContents: safeTrash,
      history: filteredActivities.slice(0, 150),
      recoverableItems: safeTrash,
      historyLogs: filteredActivities.slice(0, 150),
      submissionHistory: {
        items: pagedSubmissions,
        pagination: { page: clampedSubPage, limit, total: subTotal, totalPages: subTotalPages },
      },
      activityHistory: {
        items: pagedActivities,
        pagination: { page: clampedActPage, limit, total: actTotal, totalPages: actTotalPages },
      },
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error) || isMongoContentUnavailableError(error)) {
      return res.status(503).json({
        error: 'Creator history service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator history error:', error);
    return res.status(500).json({ error: 'Unable to load creator history.' });
  }
});

// GET /api/creator/published (Creator-scoped paginated listing with real search, filters, sorting, and tier counts)
router.get('/published', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const creatorId = req.user!.id;
    const rawQuery = String(req.query.q || '').trim().slice(0, 120);
    const tier = ['free', 'paid'].includes(String(req.query.tier || '').toLowerCase())
      ? String(req.query.tier).toLowerCase()
      : 'all';
    const contentType = String(req.query.contentType || '').trim();
    const categoryId = parsePositiveInt(req.query.categoryId);
    const subjectId = parsePositiveInt(req.query.subjectId);
    const dateRange = ['7d', '30d', '90d', 'year'].includes(String(req.query.dateRange || '').toLowerCase())
      ? String(req.query.dateRange).toLowerCase()
      : 'all';
    const rawSort = String(req.query.sort || 'latest').toLowerCase();
    const sort = ['latest', 'oldest', 'views', 'downloads', 'sales', 'title'].includes(rawSort)
      ? rawSort
      : 'latest';
    const page = Math.max(1, parsePositiveInt(req.query.page) || 1);
    const limit = Math.min(30, Math.max(1, parsePositiveInt(req.query.limit) || 10));

    let startUtc: Date | null = null;
    if (dateRange !== 'all') {
      const todayYmd = formatIstYmd(new Date());
      let startYmd = `${todayYmd.slice(0, 4)}-01-01`;
      if (dateRange === '7d') startYmd = addDaysYmd(todayYmd, -6);
      else if (dateRange === '30d') startYmd = addDaysYmd(todayYmd, -29);
      else if (dateRange === '90d') startYmd = addDaysYmd(todayYmd, -89);
      startUtc = istStartUtc(startYmd);
    }

    const mongoRes = await listCreatorPublishedMongo({
      creatorId,
      query: rawQuery,
      tier: tier as 'all' | 'free' | 'paid',
      contentType,
      categoryId,
      subjectId,
      startUtc,
      sort: sort as 'latest' | 'oldest' | 'views' | 'downloads' | 'sales' | 'title',
      page,
      limit,
    });

    const earningsByContentId = new Map<number, number>();
    const itemIds = mongoRes.items.map((r) => r.id);
    if (itemIds.length > 0) {
      const earnMap = await sumCreatorEarningsByContentIdsMongo(itemIds);
      for (const [cid, stats] of earnMap.entries()) {
        earningsByContentId.set(cid, paiseToInrNumber(stats.earningsPaise));
      }
    }

    return res.json({
      items: mongoRes.items.map((row) => ({
        ...row,
        coverImageUrl: resolvePublicCoverUrl(row.id, row.coverImageUrl),
        netEarningsInr: row.isFree ? 0 : earningsByContentId.get(row.id) || 0,
      })),
      counts: mongoRes.counts,
      pagination: {
        page,
        limit,
        total: mongoRes.total,
        totalPages: Math.max(1, Math.ceil(mongoRes.total / limit)),
      },
      filtersMeta: mongoRes.filtersMeta,
    });
  } catch (error) {
    if (isMongoContentUnavailableError(error) || isMongoFinanceUnavailableError(error)) {
      return res.status(503).json({
        error: 'Published content database is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator published list error:', error);
    return res.status(500).json({ error: 'Unable to load published content.' });
  }
});

// GET /api/creator/drafts (Creator-scoped AI-powered Draft Content listing, filters, counts & pagination)
router.get('/drafts', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const creatorId = req.user!.id;
    const q = String(req.query.q || '').trim().slice(0, 160);
    const rawGroup = String(req.query.typeGroup || 'all').toLowerCase();
    const typeGroup: DraftTypeGroup = ['articles', 'videos', 'pdfs'].includes(rawGroup)
      ? (rawGroup as DraftTypeGroup)
      : 'all';
    const subjectId = parsePositiveInt(req.query.subjectId);
    const categoryId = parsePositiveInt(req.query.categoryId);
    const rawSort = String(req.query.sort || '').toLowerCase();
    const sort: 'newest' | 'oldest' | 'relevant' =
      rawSort === 'oldest'
        ? 'oldest'
        : rawSort === 'relevant'
        ? 'relevant'
        : rawSort === 'newest'
        ? 'newest'
        : q
        ? 'relevant'
        : 'newest';
    const page = Math.max(1, parsePositiveInt(req.query.page) || 1);
    const limit = Math.min(30, Math.max(1, parsePositiveInt(req.query.limit) || 9));

    const result = await runCreatorDraftSmartSearchMongo({
      creatorId,
      q,
      typeGroup,
      subjectId,
      categoryId,
      sort,
      page,
      limit,
    });

    return res.json(result);
  } catch (error) {
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator drafts list error:', error);
    return res.status(500).json({ error: 'Unable to load draft content.' });
  }
});

// GET /api/creator/pending (Creator-scoped AI-powered Pending & Review submissions, counts, filters & pagination)
router.get('/pending', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const creatorId = req.user!.id;
    const q = String(req.query.q || '').trim().slice(0, 160);
    const rawStatus = String(req.query.status || 'all').toLowerCase();
    const statusFilter: PendingStatusFilter = ['under_review', 'changes_requested'].includes(rawStatus)
      ? (rawStatus as PendingStatusFilter)
      : 'all';
    const contentType = String(req.query.contentType || '').trim();
    const subjectId = parsePositiveInt(req.query.subjectId);
    const categoryId = parsePositiveInt(req.query.categoryId);
    const rawPricing = String(req.query.pricing || 'all').toLowerCase();
    const pricing: 'all' | 'free' | 'paid' = rawPricing === 'free' || rawPricing === 'paid' ? rawPricing : 'all';
    const rawSort = String(req.query.sort || '').toLowerCase();
    const sort: 'latest' | 'oldest' | 'relevant' =
      rawSort === 'oldest'
        ? 'oldest'
        : rawSort === 'relevant'
        ? 'relevant'
        : rawSort === 'latest'
        ? 'latest'
        : q
        ? 'relevant'
        : 'latest';
    const page = Math.max(1, parsePositiveInt(req.query.page) || 1);
    const limit = Math.min(30, Math.max(1, parsePositiveInt(req.query.limit) || 10));

    const result = await runCreatorPendingSmartSearchMongo({
      creatorId,
      q,
      statusFilter,
      contentType,
      subjectId,
      categoryId,
      pricing,
      sort,
      page,
      limit,
    });

    // Attach real moderation dates, resubmission count, and feedback snippets from creatorContentHistory
    const ids = result.items.map((it) => it.id);
    const metaByContentId = new Map<
      number,
      { submittedAt: string; lastReviewedAt: string | null; feedbackSnippet: string | null; resubmissionCount: number }
    >();

    if (ids.length > 0) {
      const histRows = await listCreatorContentHistoryByContentIdsMongo(creatorId, ids);

      const grouped = new Map<number, typeof histRows>();
      for (const h of histRows) {
        if (!h.contentId) continue;
        const arr = grouped.get(h.contentId) || [];
        arr.push(h);
        grouped.set(h.contentId, arr);
      }

      for (const item of result.items) {
        const logs = grouped.get(item.id) || [];
        const submitLogs = logs.filter((l) => ['submitted_for_review', 'resubmitted'].includes(l.action));
        const reviewLogs = logs.filter((l) => ['changes_requested', 'rejected', 'removed', 'approved'].includes(l.action));
        const resubmissionCount = logs.filter((l) => l.action === 'resubmitted').length;

        const firstSubmit = submitLogs[submitLogs.length - 1];
        const latestSubmit = submitLogs[0];
        const latestReview = reviewLogs[0];

        const submittedAt = new Date(
          latestSubmit?.createdAt || firstSubmit?.createdAt || item.createdAt
        ).toISOString();
        const lastReviewedAt = latestReview
          ? new Date(latestReview.createdAt).toISOString()
          : item.status === 'changes_requested' && item.updatedAt
          ? new Date(item.updatedAt).toISOString()
          : null;

        const latestReviewDet = (latestReview?.details || {}) as Record<string, unknown>;
        const rawFb =
          item.rejectionReason ||
          (typeof latestReviewDet.feedback === 'string' ? latestReviewDet.feedback : '') ||
          '';
        const feedbackSnippet = rawFb ? rawFb.trim().slice(0, 140) : null;

        metaByContentId.set(item.id, {
          submittedAt,
          lastReviewedAt,
          feedbackSnippet,
          resubmissionCount,
        });
      }
    }

    return res.json({
      ...result,
      items: result.items.map((item) => {
        const extra = metaByContentId.get(item.id);
        return {
          ...item,
          submittedAt: extra?.submittedAt || new Date(item.createdAt).toISOString(),
          lastReviewedAt: extra?.lastReviewedAt || null,
          feedbackSnippet: extra?.feedbackSnippet || (item.rejectionReason ? item.rejectionReason.slice(0, 140) : null),
          resubmissionCount: extra?.resubmissionCount || 0,
        };
      }),
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return res.status(503).json({
        error: 'Creator history service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    if (isMongoSearchUnavailableError(error)) {
      return res.status(503).json({
        error: 'Search service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator pending list error:', error);
    return res.status(500).json({ error: 'Unable to load pending submissions.' });
  }
});

// GET /api/creator/pending/:id (Detailed Submission View with real Moderation Timeline, Feedback History & Format Preview)
router.get('/pending/:id', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid submission ID.' });

    const itemDoc = await getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents).findOne({ id });
    if (!itemDoc || itemDoc.deletedAt) {
      return res.status(404).json({ error: 'Submission not found.' });
    }
    const item = {
      ...itemDoc,
      priceInr: paiseToInrNumber(itemDoc.pricePaise),
    };
    if (item.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only view your own submissions.' });
    }

    const [catDoc, subDoc, fileRows, tagRows, creatorUserDoc, historyRows, auditRows] = await Promise.all([
      item.categoryId
        ? getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories).findOne(
            { id: item.categoryId },
            { projection: { _id: 0, name: 1 } }
          )
        : Promise.resolve(null),
      item.subjectId
        ? getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects).findOne(
            { id: item.subjectId },
            { projection: { _id: 0, name: 1 } }
          )
        : Promise.resolve(null),
      getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles)
        .find({ contentId: id })
        .sort({ id: 1 })
        .toArray(),
      getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags)
        .find({ contentId: id })
        .toArray(),
      getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users).findOne(
        { id: item.creatorId },
        { projection: { _id: 0, name: 1 } }
      ),
      listCreatorContentHistoryByContentIdMongo(id, 'asc'),
      listEntityAuditLogsRawMongo('content', String(id), { limit: 200, sortOrder: 'asc' }),
    ]);
    const row = {
      categoryName: catDoc?.name ?? null,
      subjectName: subDoc?.name ?? null,
    };
    const creatorUserRows = creatorUserDoc ? [{ name: creatorUserDoc.name }] : [];

    const safeFiles = fileRows
      .filter((f) => f.fileType !== 'cover')
      .map((f) => {
        const signedToken = req.user ? createSignedFileToken(f.id, req.user.id, 900) : null;
        const isDoc = f.fileType === 'document';
        return {
          id: f.id,
          fileType: f.fileType,
          originalName: f.originalName,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          isPreview: f.isPreview,
          previewSupported: !isDoc,
          previewNote: isDoc
            ? 'Inline browser preview is not supported for this document format. Download the file to view it.'
            : null,
          externalVideoUrl: f.externalVideoUrl
            ? normalizeExternalVideoUrl(f.externalVideoUrl) || f.externalVideoUrl
            : null,
          accessUrl: signedToken
            ? `/api/catalog/files/${f.id}?ft=${encodeURIComponent(signedToken)}`
            : `/api/catalog/files/${f.id}`,
        };
      });

    type TimelineEvent = {
      key: string;
      action: string;
      label: string;
      timestamp: string;
      status: string | null;
      note: string | null;
      correctionInstructions: string | null;
    };

    const timeline: TimelineEvent[] = [];
    const labelMap: Record<string, string> = {
      created: 'Content Created',
      submitted_for_review: 'Submitted for Review',
      under_review: 'Under Review',
      changes_requested: 'Changes Requested',
      resubmitted: 'Resubmitted for Review',
      approved: 'Approved & Published',
      rejected: 'Rejected by Moderator',
      removed: 'Removed by Moderator',
      moved_to_draft: 'Moved to Draft',
      updated: 'Updated Content',
      recovered: 'Recovered from Trash',
    };

    for (const h of historyRows) {
      const det = (h.details || {}) as Record<string, unknown>;
      const feedbackNote =
        typeof det.feedback === 'string' && det.feedback.trim()
          ? det.feedback.trim()
          : typeof det.previousFeedback === 'string' && det.previousFeedback.trim()
          ? `Prior feedback addressed: ${det.previousFeedback.trim()}`
          : null;
      const correction =
        typeof det.correctionInstructions === 'string' && det.correctionInstructions.trim()
          ? det.correctionInstructions.trim()
          : null;

      timeline.push({
        key: `hist-${h.id}`,
        action: h.action,
        label: labelMap[h.action] || h.action.replace(/_/g, ' '),
        timestamp: new Date(h.createdAt).toISOString(),
        status: typeof det.newStatus === 'string' ? det.newStatus : typeof det.status === 'string' ? det.status : null,
        note: feedbackNote,
        correctionInstructions: correction,
      });
    }

    // Backfill legacy auditLogs moderation events if they aren't already in historyRows
    for (const a of auditRows) {
      if (a.action !== 'moderate_content') continue;
      const det = (a.details || {}) as Record<string, unknown>;
      const st = String(det.status || '');
      if (!st) continue;
      const ts = new Date(a.createdAt).toISOString();
      const dup = timeline.some(
        (t) =>
          (t.action === st || (st === 'pending' && t.action === 'under_review')) &&
          Math.abs(new Date(t.timestamp).getTime() - new Date(ts).getTime()) < 5000
      );
      if (!dup) {
        timeline.push({
          key: `audit-${a.id}`,
          action: st === 'pending' ? 'under_review' : st,
          label: labelMap[st === 'pending' ? 'under_review' : st] || st,
          timestamp: ts,
          status: st,
          note: typeof det.rejectionReason === 'string' && det.rejectionReason.trim() ? det.rejectionReason.trim() : null,
          correctionInstructions: null,
        });
      }
    }

    if (timeline.length === 0) {
      timeline.push({
        key: 'created-fallback',
        action: 'created',
        label: 'Content Created',
        timestamp: new Date(item.createdAt).toISOString(),
        status: item.status,
        note: null,
        correctionInstructions: null,
      });
      if (item.status === 'pending' || item.status === 'changes_requested') {
        timeline.push({
          key: 'submitted-fallback',
          action: 'submitted_for_review',
          label: 'Submitted for Review',
          timestamp: new Date(item.createdAt).toISOString(),
          status: 'pending',
          note: null,
          correctionInstructions: null,
        });
      }
    }

    timeline.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    const submitEvents = timeline.filter((t) =>
      ['submitted_for_review', 'resubmitted'].includes(t.action)
    );
    const resubmissionCount = timeline.filter((t) => t.action === 'resubmitted').length;
    const reviewFeedbackEvents = timeline
      .filter((t) => ['changes_requested', 'rejected', 'removed', 'approved'].includes(t.action))
      .map((t) => ({
        action: t.action,
        label: t.label,
        feedback: t.note,
        correctionInstructions: t.correctionInstructions,
        reviewedAt: t.timestamp,
      }))
      .sort((a, b) => new Date(b.reviewedAt).getTime() - new Date(a.reviewedAt).getTime());

    // Include prior feedback stored in resubmission event if there wasn't a separate changes_requested history row
    if (reviewFeedbackEvents.length === 0) {
      for (const h of historyRows) {
        const det = (h.details || {}) as Record<string, unknown>;
        if (h.action === 'resubmitted' && typeof det.previousFeedback === 'string' && det.previousFeedback.trim()) {
          reviewFeedbackEvents.push({
            action: String(det.previousStatus || 'changes_requested'),
            label: 'Previous Review Feedback',
            feedback: det.previousFeedback.trim(),
            correctionInstructions: null,
            reviewedAt: new Date(h.createdAt).toISOString(),
          });
        }
      }
    }

    const submittedAt =
      submitEvents[0]?.timestamp ||
      new Date(item.createdAt).toISOString();
    const lastSubmittedAt =
      submitEvents[submitEvents.length - 1]?.timestamp ||
      submittedAt;
    const lastReviewedAt =
      reviewFeedbackEvents[0]?.reviewedAt ||
      (item.status === 'approved' && item.publishedAt ? new Date(item.publishedAt).toISOString() : null);

    return res.json({
      content: {
        id: item.id,
        title: item.title,
        slug: item.slug,
        authorName: (item.authorName || '').trim() || creatorUserRows[0]?.name || null,
        publisherName: item.publisherName,
        shortDescription: item.shortDescription,
        bodyHtml: item.bodyHtml,
        previewHtml: item.previewHtml,
        coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
        categoryId: item.categoryId,
        categoryName: row.categoryName,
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
        isFree: item.isFree,
        priceInr: Number(item.priceInr || 0),
        status: item.status,
        rejectionReason: item.rejectionReason || null,
        ownershipConfirmed: Boolean(item.ownershipConfirmed),
        readingTimeMins: item.readingTimeMins,
        publishedAt: item.publishedAt,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        submittedAt,
        lastSubmittedAt,
        lastReviewedAt,
        resubmissionCount,
        tags: tagRows.map((t) => t.tag),
      },
      files: safeFiles,
      timeline,
      feedbackHistory: reviewFeedbackEvents,
      capabilities: {
        canEditResubmit: item.status === 'changes_requested',
        isUnderReview: item.status === 'pending',
        canAppeal: false,
      },
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error) || isMongoContentUnavailableError(error)) {
      return res.status(503).json({
        error: 'Submission history service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator pending detail error:', error);
    return res.status(500).json({ error: 'Unable to load submission details.' });
  }
});

// GET /api/creator/contents/:id/details (Single creator-owned content details, preview assets & real analytics)
router.get('/contents/:id/details', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });

    const itemDoc = await getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents).findOne({ id });
    if (!itemDoc || itemDoc.deletedAt) {
      return res.status(404).json({ error: 'Content not found.' });
    }
    const item = {
      ...itemDoc,
      priceInr: paiseToInrNumber(itemDoc.pricePaise),
      avgRating: Number(((itemDoc.avgRatingHundredths || 0) / 100).toFixed(2)),
    };
    if (item.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only manage your own content.' });
    }

    const now = new Date();
    const todayYmd = formatIstYmd(now);
    const start30dUtc = istStartUtc(addDaysYmd(todayYmd, -29));
    const prev30dEndUtc = new Date(start30dUtc.getTime() - 1);
    const prev30dStartUtc = new Date(start30dUtc.getTime() - 30 * 86_400_000);

    const downloadsCol = getMongoCollection<ContentDownloadDoc>(MONGO_COLLECTIONS.contentDownloads);
    const [
      catDoc,
      subDoc,
      fileRows,
      tagRows,
      uniqueUserIds,
      commentsTotal,
      d30Count,
      dprevCount,
      earnStats,
      earnCommRows,
      creatorUserDoc,
    ] = await Promise.all([
      item.categoryId
        ? getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories).findOne(
            { id: item.categoryId },
            { projection: { _id: 0, name: 1 } }
          )
        : Promise.resolve(null),
      item.subjectId
        ? getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects).findOne(
            { id: item.subjectId },
            { projection: { _id: 0, name: 1 } }
          )
        : Promise.resolve(null),
      getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles)
        .find({ contentId: id })
        .sort({ id: 1 })
        .toArray(),
      getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags)
        .find({ contentId: id })
        .toArray(),
      getMongoCollection<UserActivitySessionDoc>(MONGO_COLLECTIONS.userActivitySessions).distinct(
        'userId',
        { contentId: id }
      ),
      countVisibleCommentsMongo(id),
      downloadsCol.countDocuments({
        contentId: id,
        createdAt: { $gte: start30dUtc, $lte: now },
      }),
      downloadsCol.countDocuments({
        contentId: id,
        createdAt: { $gte: prev30dStartUtc, $lte: prev30dEndUtc },
      }),
      getContentLifetimeEarningsStatsMongo(id),
      getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords)
        .find({ contentId: id, creatorId: item.creatorId, status: 'credited' })
        .toArray(),
      getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users).findOne(
        { id: item.creatorId },
        { projection: { _id: 0, name: 1 } }
      ),
    ]);

    const row = {
      categoryName: catDoc?.name ?? null,
      subjectName: subDoc?.name ?? null,
    };
    const creatorUserRows = creatorUserDoc ? [{ name: creatorUserDoc.name }] : [];
    const commentCountRows = [{ total: commentsTotal }];

    let e30Paise = 0;
    let eprevPaise = 0;
    let s30 = 0;
    let sprev = 0;
    for (const r of earnCommRows) {
      if (r.createdAt >= start30dUtc && r.createdAt <= now) {
        e30Paise += r.creatorEarningsPaise;
        s30 += 1;
      }
      if (r.createdAt >= prev30dStartUtc && r.createdAt <= prev30dEndUtc) {
        eprevPaise += r.creatorEarningsPaise;
        sprev += 1;
      }
    }

    const uvAgg = { unique_views: uniqueUserIds.length };
    const dlAgg = { d30: d30Count, dprev: dprevCount };
    const earnAgg = {
      lifetime_earnings: paiseToInrString(earnStats.creatorEarningsPaise),
      lifetime_sales: earnStats.salesCount,
      e30: paiseToInrString(e30Paise),
      eprev: paiseToInrString(eprevPaise),
      s30,
      sprev,
    };

    const safeFiles = fileRows
      .filter((f) => f.fileType !== 'cover')
      .map((f) => {
        const signedToken = req.user ? createSignedFileToken(f.id, req.user.id, 900) : null;
        const isDoc = f.fileType === 'document';
        return {
          id: f.id,
          fileType: f.fileType,
          originalName: f.originalName,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          isPreview: f.isPreview,
          previewSupported: !isDoc,
          previewNote: isDoc
            ? 'Inline browser preview is not supported for this document format. Download the file to view it.'
            : null,
          externalVideoUrl: f.externalVideoUrl
            ? normalizeExternalVideoUrl(f.externalVideoUrl) || f.externalVideoUrl
            : null,
          accessUrl: signedToken
            ? `/api/catalog/files/${f.id}?ft=${encodeURIComponent(signedToken)}`
            : `/api/catalog/files/${f.id}`,
        };
      });

    const d30 = Number(dlAgg.d30 || 0);
    const dprev = Number(dlAgg.dprev || 0);
    const e30 = Number(earnAgg.e30 || 0);
    const eprev = Number(earnAgg.eprev || 0);

    return res.json({
      content: {
        id: item.id,
        title: item.title,
        slug: item.slug,
        authorName: (item.authorName || '').trim() || creatorUserRows[0]?.name || null,
        publisherName: item.publisherName,
        shortDescription: item.shortDescription,
        bodyHtml: item.bodyHtml,
        coverImageUrl: resolvePublicCoverUrl(item.id, item.coverImageUrl),
        categoryId: item.categoryId,
        categoryName: row.categoryName,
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
        isFree: item.isFree,
        priceInr: Number(item.priceInr || 0),
        status: item.status,
        rejectionReason: item.rejectionReason || null,
        ownershipConfirmed: Boolean(item.ownershipConfirmed),
        readingTimeMins: item.readingTimeMins,
        publishedAt: item.publishedAt,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        tags: tagRows.map((t) => t.tag),
      },
      files: safeFiles,
      stats: {
        viewsCount: Number(item.viewsCount || 0),
        uniqueViewsCount: Number(uvAgg.unique_views || 0),
        downloadsCount: Number(item.downloadsCount || 0),
        likesCount: Number(item.likesCount || 0),
        commentsCount: Number(commentCountRows[0]?.total || 0),
        avgRating: Number(item.avgRating || 0),
        reviewsCount: Number(item.reviewsCount || 0),
        salesCount: item.isFree ? 0 : Math.max(Number(item.purchasesCount || 0), Number(earnAgg.lifetime_sales || 0)),
        netEarningsInr: item.isFree ? 0 : Number(earnAgg.lifetime_earnings || 0),
        periodComparison: {
          downloadsLast30d: d30,
          downloadsPrev30d: dprev,
          downloadsGrowthPct: computeGrowthPct(d30, dprev),
          salesLast30d: item.isFree ? 0 : s30,
          salesPrev30d: item.isFree ? 0 : sprev,
          salesGrowthPct: item.isFree ? null : computeGrowthPct(s30, sprev),
          earningsLast30dInr: item.isFree ? 0 : e30,
          earningsPrev30dInr: item.isFree ? 0 : eprev,
          earningsGrowthPct: item.isFree ? null : computeGrowthPct(e30, eprev),
        },
      },
    });
  } catch (error) {
    if (
      isMongoCommunityUnavailableError(error) ||
      isMongoContentUnavailableError(error) ||
      isMongoFinanceUnavailableError(error)
    ) {
      return res.status(503).json({
        error: 'Content details service is temporarily unavailable. Please retry.',
        code: 'DB_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Creator content details error:', error);
    return res.status(500).json({ error: 'Unable to load content details.' });
  }
});

// POST /api/creator/contents/:id/duplicate (Create independent draft copy with reset stats & safe file handling)
router.post('/contents/:id/duplicate', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  const copiedDiskPaths: string[] = [];

  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });

    const bundle = await getContentBundleForEditMongo(id);
    if (!bundle) return res.status(404).json({ error: 'Content not found.' });
    const existing = bundle.content;
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only duplicate your own content.' });
    }
    if (existing.deletedAt) {
      return res.status(400).json({ error: 'Recover deleted content from the Recovery Bin before duplicating.' });
    }

    const baseTitle = String(existing.title || 'Untitled').trim();
    const copyTitle = `${baseTitle.slice(0, 173)} (Copy)`;
    const copySlug = slugify(copyTitle);

    const preparedFiles: Array<{
      oldFileId: number;
      fileType: string;
      originalName: string;
      storagePath: string;
      storageProvider: string;
      storageKey: string | null;
      sha256Hash: string | null;
      mimeType: string;
      sizeBytes: number;
      isPreview: boolean;
      externalVideoUrl: string | null;
    }> = [];

    for (const f of bundle.files) {
      if (f.storageProvider === 'external' || f.storagePath === 'external') {
        preparedFiles.push({
          oldFileId: f.id,
          fileType: f.fileType,
          originalName: f.originalName,
          storagePath: 'external',
          storageProvider: 'external',
          storageKey: null,
          sha256Hash: null,
          mimeType: f.mimeType,
          sizeBytes: 0,
          isPreview: f.isPreview,
          externalVideoUrl: f.externalVideoUrl,
        });
      } else if (f.storageProvider === 'local' && f.storagePath) {
        if (!isLocalCreatorStorageAllowed()) {
          for (const p of copiedDiskPaths) {
            if (fs.existsSync(p)) {
              try {
                fs.unlinkSync(p);
              } catch {}
            }
          }
          return sendStorageUnavailable(
            res,
            new ObjectStorageUnavailableError(
              'Cannot duplicate locally stored files in production while persistent object storage (S3/R2) is not configured.',
              getCreatorStorageStatus().missingEnvVars
            )
          );
        }
        const srcPath = path.resolve(storageRoot, path.basename(f.storagePath));
        if (srcPath.startsWith(storageRoot) && fs.existsSync(srcPath)) {
          const ext = path.extname(f.storagePath).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
          const destName = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}${ext}`;
          const destPath = path.resolve(storageRoot, destName);
          fs.copyFileSync(srcPath, destPath);
          copiedDiskPaths.push(destPath);
          preparedFiles.push({
            oldFileId: f.id,
            fileType: f.fileType,
            originalName: f.originalName,
            storagePath: destName,
            storageProvider: 'local',
            storageKey: null,
            sha256Hash: f.sha256Hash,
            mimeType: f.mimeType,
            sizeBytes: f.sizeBytes,
            isPreview: f.isPreview,
            externalVideoUrl: null,
          });
        }
      } else if (f.storageProvider === 's3' && f.storageKey) {
        preparedFiles.push({
          oldFileId: f.id,
          fileType: f.fileType,
          originalName: f.originalName,
          storagePath: f.storagePath,
          storageProvider: 's3',
          storageKey: f.storageKey,
          sha256Hash: f.sha256Hash,
          mimeType: f.mimeType,
          sizeBytes: f.sizeBytes,
          isPreview: f.isPreview,
          externalVideoUrl: null,
        });
      }
    }

    const { content: duplicated, fileMappings } = await duplicateContentMongo({
      sourceContentId: id,
      copyTitle,
      copySlug,
      clonedFiles: preparedFiles,
    });

    for (const fm of fileMappings) {
      if (fm.storageProvider === 'local') {
        enqueueThumbnailGeneration(fm.newFileId, fm.storagePath, fm.mimeType);
      }
    }
    invalidateCatalogCache();
    syncContentEmbedding(duplicated.id).catch(() => {});
    return res.status(201).json({
      content: duplicated,
      message: 'Content duplicated as a draft.',
    });
  } catch (error) {
    for (const p of copiedDiskPaths) {
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {}
      }
    }
    if (handleMongoContentRouteError(res, error, 'Unable to duplicate content.')) {
      return;
    }
    console.error('Duplicate content error:', error);
    return res.status(500).json({ error: 'Unable to duplicate content.' });
  }
});

// POST /api/creator/contents/:id/move-to-draft (Unpublish published content to draft while preserving purchases/analytics)
router.post('/contents/:id/move-to-draft', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });

    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only manage your own content.' });
    }
    if (existing.deletedAt) {
      return res.status(400).json({ error: 'Deleted content cannot be moved to Draft directly. Recover it first.' });
    }
    if (existing.status !== 'approved') {
      return res.status(400).json({ error: 'Only published content can be moved to Draft.' });
    }
    const updated = await moveContentToDraftMongo(id);
    invalidateCatalogCache();
    syncContentEmbedding(updated.id).catch(() => {});
    return res.json({
      content: updated,
      message: 'Content moved to Draft successfully.',
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to move content to Draft.')) {
      return;
    }
    console.error('Move to draft error:', error);
    return res.status(500).json({ error: 'Unable to move content to Draft.' });
  }
});

// GET /api/creator/upload-config (Live server settings, commission %, upload limits, and creator identity)
router.get('/upload-config', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const [settingsMap, profileRow, comm] = await Promise.all([
      getCachedAdminSettingsMap(),
      getCreatorProfileByUserIdMongo(req.user!.id).then((p) =>
        p ? { displayName: p.displayName } : undefined
      ),
      resolveCommissionRate(0, req.user!.id),
    ]);
    return res.json({
      maxFileSizeBytes: 100 * 1024 * 1024,
      maxCoverSizeBytes: 15 * 1024 * 1024,
      supportedContentTypes: CANONICAL_CONTENT_TYPES,
      allowedExtensions: ['PDF', 'DOC', 'DOCX', 'PPT', 'PPTX', 'JPG', 'JPEG', 'PNG', 'WEBP', 'MP4', 'ZIP'],
      commissionRate: Number(comm.rate || settingsMap.default_commission_rate || 10),
      commissionSource: comm.source,
      requireApproval: settingsMap.require_content_approval !== 'false',
      creatorDisplayName: profileRow?.displayName || req.user!.name,
    });
  } catch (error) {
    console.error('Upload config error:', error);
    return res.status(500).json({ error: 'Unable to load upload configuration.' });
  }
});

// GET /api/creator/youtube-metadata (SSRF-safe YouTube video & playlist validation + oEmbed metadata lookup)
router.get('/youtube-metadata', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      return res.status(400).json({ error: 'Please paste a YouTube video or playlist URL.' });
    }
    const parsed = parseExternalVideoInfo(rawUrl);
    if (!parsed || parsed.provider !== 'youtube') {
      return res.status(400).json({
        error: 'Please enter a valid YouTube video or playlist link (youtube.com/watch?v=..., youtu.be/..., or youtube.com/playlist?list=...).',
      });
    }

    let title: string | null = null;
    let authorName: string | null = null;
    let thumbnailUrl: string | null = parsed.videoId
      ? `https://i.ytimg.com/vi/${parsed.videoId}/hqdefault.jpg`
      : null;

    try {
      const oembedEndpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(parsed.watchUrl)}&format=json`;
      const oembedResp = await fetch(oembedEndpoint, {
        signal: AbortSignal.timeout(4000),
        headers: { Accept: 'application/json' },
      });
      if (oembedResp.ok) {
        const meta = (await oembedResp.json()) as Record<string, unknown>;
        if (typeof meta.title === 'string' && meta.title.trim()) {
          title = meta.title.trim().slice(0, 180);
        }
        if (typeof meta.author_name === 'string' && meta.author_name.trim()) {
          authorName = meta.author_name.trim().slice(0, 120);
        }
        if (typeof meta.thumbnail_url === 'string') {
          const safeThumb = sanitizeSafeUrl(meta.thumbnail_url, false, false);
          if (safeThumb) thumbnailUrl = safeThumb;
        }
      }
    } catch {
      // Gracefully continue with normalized embed metadata if YouTube oEmbed is unreachable
    }

    return res.json({
      valid: true,
      provider: parsed.provider,
      isPlaylist: parsed.isPlaylist,
      videoId: parsed.videoId,
      playlistId: parsed.playlistId,
      embedUrl: parsed.embedUrl,
      watchUrl: parsed.watchUrl,
      title,
      authorName,
      thumbnailUrl,
    });
  } catch (error) {
    console.error('YouTube metadata error:', error);
    return res.status(500).json({ error: 'Unable to validate YouTube URL right now.' });
  }
});

// Shared idempotent Publish / Submit handler for drafts and resubmissions
async function handlePublishOrSubmitContent(req: AuthRequest, res: import('express').Response) {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });

    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only publish your own content.' });
    }
    if (existing.deletedAt) {
      return res.status(400).json({ error: 'Deleted content cannot be published. Recover it first.' });
    }

    const clientPublishKey = String(req.body?.clientPublishKey || '').trim().slice(0, 80) || null;
    if (
      clientPublishKey &&
      existing.clientPublishKey &&
      existing.clientPublishKey === clientPublishKey &&
      (existing.status === 'pending' || existing.status === 'approved')
    ) {
      return res.json({
        content: existing,
        status: existing.status,
        idempotentReplay: true,
        message:
          existing.status === 'approved'
            ? 'Content published live!'
            : 'Content submitted for administrator approval.',
      });
    }

    if (!ALLOWED_PUBLISH_SOURCE_STATUSES.includes(existing.status)) {
      return res.status(400).json({
        error:
          existing.status === 'pending'
            ? 'This content has already been submitted and is currently under review.'
            : 'This content is already published.',
      });
    }

    const title = String(existing.title || '').trim();
    const desc = String(existing.shortDescription || '').trim();
    if (title.length < 4 || title.length > 100) {
      return res.status(400).json({ error: 'Title must be between 4 and 100 characters before publishing.' });
    }
    if (desc.length < 15 || (existing.status === 'draft' && desc.length > 300)) {
      return res.status(400).json({
        error:
          desc.length < 15
            ? 'Short description must be at least 15 characters before publishing.'
            : 'Short description cannot exceed 300 characters.',
      });
    }
    if (!SUPPORTED_CONTENT_TYPES.includes(existing.contentType)) {
      return res.status(400).json({ error: 'Please select a valid content type before publishing.' });
    }
    if (!String(existing.language || '').trim()) {
      return res.status(400).json({ error: 'Please select a language before publishing.' });
    }
    const priceNum = Number(existing.priceInr || 0);
    if (!existing.isFree && (Number.isNaN(priceNum) || priceNum < 10 || priceNum > 50000)) {
      return res.status(400).json({ error: 'Paid content price must be between ₹10 and ₹50,000 before publishing.' });
    }

    const ownershipConfirmed = Boolean(req.body?.ownershipConfirmed) || Boolean(existing.ownershipConfirmed);
    const { allValid: declarationsAllValid } = buildCopyrightDeclarationMap(
      req.body?.copyrightDeclarations,
      ownershipConfirmed
    );
    if (!ownershipConfirmed || !declarationsAllValid) {
      return res.status(400).json({
        error: 'Please confirm all copyright and educational policy declarations before publishing.',
      });
    }

    const attachedFiles = await listContentFilesMongo(id);
    const blockedFile = attachedFiles.find(
      (f) => f.scanStatus === 'quarantined' || f.scanStatus === 'rejected'
    );
    if (blockedFile) {
      return res.status(400).json({
        error: 'One or more attached files failed security scanning. Please remove flagged files before publishing.',
      });
    }

    const nonCoverFiles = attachedFiles.filter((f) => f.fileType !== 'cover');
    const plainBodyText = String(existing.bodyHtml || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const plainDetailedText = String(existing.detailedDescriptionHtml || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (plainBodyText.length < 10 && plainDetailedText.length < 20 && nonCoverFiles.length === 0) {
      return res.status(400).json({
        error: 'Add rich-text content, detailed educational text, YouTube video/playlist, external link, or attach a file before publishing.',
      });
    }

    const settingsMap = await getCachedAdminSettingsMap();
    const requireApproval = settingsMap.require_content_approval !== 'false';
    const nextStatus: 'approved' | 'pending' =
      !requireApproval || req.user!.role === 'admin' ? 'approved' : 'pending';
    const publishedAt =
      nextStatus === 'approved' ? existing.publishedAt || new Date() : existing.publishedAt;
    const visibility =
      req.body?.visibility !== undefined ? normalizeVisibility(req.body.visibility) : existing.visibility;
    const allowDownload = parseBooleanOption(req.body?.allowDownload, existing.allowDownload);
    const allowComments = parseBooleanOption(req.body?.allowComments, existing.allowComments);
    const allowReviews = parseBooleanOption(req.body?.allowReviews, existing.allowReviews);

    const result = await publishOrSubmitContentMongo({
      contentId: id,
      actorId: req.user!.id,
      actorName: req.user!.name,
      actorRole: req.user!.role,
      expectedStatus: existing.status,
      nextStatus,
      visibility,
      allowDownload,
      allowComments,
      allowReviews,
      clientPublishKey,
      copyrightDeclarationsRaw: req.body?.copyrightDeclarations,
      ownershipConfirmed,
      publishedAt,
    });

    invalidateCatalogCache();
    syncContentEmbedding(result.content.id).catch(() => {});
    if (result.idempotentReplay) {
      return res.json({
        content: result.content,
        status: result.content.status,
        idempotentReplay: true,
        message: 'Publication request already processed.',
      });
    }
    return res.json({
      content: result.content,
      status: nextStatus,
      message:
        nextStatus === 'approved'
          ? 'Content published live!'
          : 'Content submitted for administrator approval.',
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to publish content.')) {
      return;
    }
    console.error('Publish draft error:', error);
    return res.status(500).json({ error: 'Unable to publish content.' });
  }
}

router.post('/contents/:id/publish', requireAuth, requireCreator, handlePublishOrSubmitContent);
router.post('/contents/:id/submit', requireAuth, requireCreator, handlePublishOrSubmitContent);

// PUT /api/creator/contents/:id/settings (Quick settings update for visibility, interaction toggles & pricing)
router.put('/contents/:id/settings', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only manage your own content.' });
    }
    if (existing.status === 'pending' && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Cannot change settings while content is Under Review.' });
    }
    const visibility = req.body?.visibility !== undefined ? normalizeVisibility(req.body.visibility) : existing.visibility;
    const allowDownload = parseBooleanOption(req.body?.allowDownload, existing.allowDownload);
    const allowComments = parseBooleanOption(req.body?.allowComments, existing.allowComments);
    const allowReviews = parseBooleanOption(req.body?.allowReviews, existing.allowReviews);
    const updated = await updateContentSettingsMongo(id, {
      visibility,
      allowDownload,
      allowComments,
      allowReviews,
    });
    invalidateCatalogCache();
    return res.json({ content: updated, message: 'Content settings updated.' });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to update content settings.')) {
      return;
    }
    console.error('Update content settings error:', error);
    return res.status(500).json({ error: 'Unable to update content settings.' });
  }
});

// POST /api/creator/contents/:id/links (Attach external educational reference link)
router.post('/contents/:id/links', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Unauthorized.' });
    }
    if (existing.status === 'pending' && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Cannot modify links while submission is Under Review.' });
    }
    const safeUrl = sanitizeSafeUrl(req.body?.url, false, false);
    if (!safeUrl) {
      return res.status(400).json({ error: 'Please enter a valid HTTP or HTTPS educational URL.' });
    }
    const label = String(req.body?.title || '').trim().slice(0, 160) || safeUrl;
    const parsedVideo = parseExternalVideoInfo(safeUrl);
    const isVideoLink = parsedVideo && parsedVideo.provider === 'youtube';
    const targetUrl = isVideoLink ? parsedVideo.embedUrl : safeUrl;
    const dup = await findContentFileByExternalUrlMongo(id, targetUrl);
    if (dup) {
      return res.status(200).json({ duplicate: true, file: dup });
    }
    const saved = await insertContentFileMongo({
      contentId: id,
      fileType: isVideoLink ? 'video' : 'link',
      originalName: label,
      storagePath: 'external',
      storageProvider: 'external',
      mimeType: isVideoLink ? 'video/external' : 'text/uri-list',
      sizeBytes: 0,
      isPreview: false,
      externalVideoUrl: targetUrl,
      scanStatus: 'clean',
      scanDetails: 'Verified HTTPS URL',
    });
    return res.status(201).json({ file: saved, message: 'Resource link added.' });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to add resource link.')) {
      return;
    }
    console.error('Add external link error:', error);
    return res.status(500).json({ error: 'Unable to add resource link.' });
  }
});

// GET /api/creator/drafts/active (Latest in-progress draft for seamless browser-refresh / re-login resume)
router.get('/drafts/active', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const bundle = await getActiveDraftForCreatorMongo(req.user!.id);
    if (!bundle) {
      return res.json({ content: null, files: [], copyrightDeclarations: [] });
    }
    const comm = await resolveCommissionRate(bundle.content.id, bundle.content.creatorId);
    return res.json({
      content: {
        ...bundle.content,
        coverImageUrl: signCreatorCoverUrl(bundle.content.id, bundle.content.coverImageUrl, req.user!.id),
        tags: bundle.tags.map((t) => t.tag),
      },
      files: bundle.files.map((f) => withCreatorFileAccessUrl(f, req.user!.id)),
      copyrightDeclarations: bundle.copyrightDeclarations,
      commission: comm,
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to check active draft.')) {
      return;
    }
    console.error('Fetch active creator draft error:', error);
    return res.status(500).json({ error: 'Unable to check active draft.' });
  }
});

// GET /api/creator/contents/:id (for editing own content)
router.get('/contents/:id', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const bundle = await getContentBundleForEditMongo(id);
    if (!bundle) return res.status(404).json({ error: 'Content not found.' });
    if (bundle.content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only manage your own content.' });
    }
    const comm = await resolveCommissionRate(id, bundle.content.creatorId);
    return res.json({
      content: {
        ...bundle.content,
        coverImageUrl: signCreatorCoverUrl(bundle.content.id, bundle.content.coverImageUrl, req.user!.id),
        tags: bundle.tags.map((t) => t.tag),
      },
      files: bundle.files.map((f) => withCreatorFileAccessUrl(f, req.user!.id)),
      copyrightDeclarations: bundle.copyrightDeclarations,
      commission: comm,
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to load content for editing.')) {
      return;
    }
    console.error('Fetch creator content error:', error);
    return res.status(500).json({ error: 'Unable to load content for editing.' });
  }
});

// POST /api/creator/contents
router.post('/contents', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const clientPublishKey = String(req.body?.clientPublishKey || '').trim().slice(0, 80) || null;
    if (clientPublishKey) {
      const replay = await findContentByClientPublishKeyMongo(req.user!.id, clientPublishKey);
      if (replay) {
        return res.status(200).json({
          content: replay,
          idempotentReplay: true,
          message:
            replay.status === 'approved'
              ? 'Content published live!'
              : replay.status === 'pending'
              ? 'Content submitted for administrator approval.'
              : 'Draft saved.',
        });
      }
    }

    const title = String(req.body?.title || '').trim();
    const authorName = String(req.body?.authorName || '').trim().slice(0, 120) || null;
    const publisherName = String(req.body?.publisherName || '').trim().slice(0, 120) || null;
    const shortDescription = String(req.body?.shortDescription || '').trim();
    const detailedDescriptionHtml = sanitizeHtml(req.body?.detailedDescriptionHtml || '') || null;
    const bodyHtml = sanitizeHtml(req.body?.bodyHtml || '');
    const customPreview = sanitizeHtml(req.body?.previewHtml || '');
    const coverImageUrl = sanitizeSafeUrl(req.body?.coverImageUrl, true, true);
    const categoryId = req.body?.categoryId ? Number(req.body.categoryId) : null;
    const subjectId = req.body?.subjectId ? Number(req.body.subjectId) : null;
    const language = String(req.body?.language || 'English').trim();
    const contentType = String(req.body?.contentType || 'Educational Notes').trim();
    const classLevel = String(req.body?.classLevel || '').trim().slice(0, 60) || null;
    const chapter = String(req.body?.chapter || '').trim().slice(0, 140) || null;
    const topic = String(req.body?.topic || '').trim().slice(0, 140) || null;
    const studyLabel = String(req.body?.studyLabel || '').trim().slice(0, 60) || null;
    const rawChapterOrder = req.body?.chapterOrder ? Number(req.body.chapterOrder) : null;
    const chapterOrder =
      rawChapterOrder && Number.isInteger(rawChapterOrder) && rawChapterOrder > 0 && rawChapterOrder <= 500
        ? rawChapterOrder
        : null;
    const rawDurationSeconds = req.body?.durationSeconds ? Number(req.body.durationSeconds) : null;
    const durationSeconds =
      rawDurationSeconds && Number.isFinite(rawDurationSeconds) && rawDurationSeconds > 0
        ? Math.min(86400, Math.round(rawDurationSeconds))
        : null;
    const isFree = req.body?.isFree !== undefined ? Boolean(req.body.isFree) : true;
    const rawPrice = Number(req.body?.priceInr || 0);
    const visibility = normalizeVisibility(req.body?.visibility);
    const allowDownload = parseBooleanOption(req.body?.allowDownload, true);
    const allowComments = parseBooleanOption(req.body?.allowComments, true);
    const allowReviews = parseBooleanOption(req.body?.allowReviews, true);
    const wizardStep = parseWizardStep(req.body?.wizardStep, 1);
    const wizardMeta = sanitizeWizardMeta(req.body?.wizardMeta, null);
    const ownershipConfirmed = Boolean(req.body?.ownershipConfirmed);
    const submitAction = req.body?.action === 'submit' ? 'submit' : 'draft';
    const rawExternalVideoUrl = String(req.body?.externalVideoUrl || '').trim();
    const externalVideoUrl = rawExternalVideoUrl
      ? normalizeExternalVideoUrl(rawExternalVideoUrl) || ''
      : '';
    if (rawExternalVideoUrl && !externalVideoUrl) {
      return res.status(400).json({
        error: 'Please enter a valid YouTube video or playlist link, Vimeo link, or HTTPS video embed URL.',
      });
    }
    const tagsInput: string[] = Array.isArray(req.body?.tags)
      ? req.body.tags
      : String(req.body?.tags || '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);

    if (submitAction === 'draft') {
      if (title.length < 2 || title.length > 180) {
        return res.status(400).json({ error: 'Enter at least 2 characters for the title before saving a draft.' });
      }
      if (shortDescription.length > 300) {
        return res.status(400).json({ error: 'Short description cannot exceed 300 characters.' });
      }
    } else {
      if (title.length < 4 || title.length > 100) {
        return res.status(400).json({ error: 'Title must be between 4 and 100 characters.' });
      }
      if (shortDescription.length < 15 || shortDescription.length > 300) {
        return res.status(400).json({ error: 'Short description must be between 15 and 300 characters.' });
      }
      if (!ownershipConfirmed) {
        return res.status(400).json({
          error: 'You must confirm copyright ownership or publishing permission before submitting.',
        });
      }
    }

    if (!SUPPORTED_CONTENT_TYPES.includes(contentType)) {
      return res.status(400).json({ error: 'Invalid content type selected.' });
    }
    if (!isFree && (Number.isNaN(rawPrice) || rawPrice < 10 || rawPrice > 50000)) {
      return res.status(400).json({ error: 'Paid content price must be between ₹10 and ₹50,000.' });
    }

    if (categoryId !== null) {
      if (!Number.isInteger(categoryId) || categoryId <= 0) {
        return res.status(400).json({ error: 'Selected category ID is invalid.' });
      }
      const catCol = await getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories);
      const validCat = await catCol.findOne({ id: categoryId }, { projection: { id: 1 } });
      if (!validCat) {
        return res.status(400).json({ error: 'Selected category does not exist.' });
      }
    }

    if (subjectId !== null) {
      if (!Number.isInteger(subjectId) || subjectId <= 0) {
        return res.status(400).json({ error: 'Selected subject ID is invalid.' });
      }
      const subjCol = await getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects);
      const validSubj = await subjCol.findOne({ id: subjectId }, { projection: { id: 1 } });
      if (!validSubj) {
        return res.status(400).json({ error: 'Selected subject does not exist.' });
      }
    }

    const settingsMap = await getCachedAdminSettingsMap();
    const requireApproval = settingsMap.require_content_approval !== 'false';
    let status: ContentStatus = 'draft';
    let publishedAt: Date | null = null;
    if (submitAction === 'submit') {
      if (!requireApproval || req.user!.role === 'admin') {
        status = 'approved';
        publishedAt = new Date();
      } else {
        status = 'pending';
      }
    }

    const finalPrice = isFree ? '0.00' : rawPrice.toFixed(2);
    const previewHtml = customPreview || createAutoPreview(bodyHtml || detailedDescriptionHtml || shortDescription);
    const readingTimeMins = estimateReadingTime(bodyHtml || detailedDescriptionHtml || shortDescription);

    const ytMeta = externalVideoUrl ? parseExternalVideoInfo(externalVideoUrl) : null;
    const safeLinks: Array<{ url: string; title: string }> = [];
    if (Array.isArray(req.body?.links)) {
      for (const l of req.body.links.slice(0, 15)) {
        const safeLinkUrl = sanitizeSafeUrl(l?.url, false, false);
        if (!safeLinkUrl) continue;
        safeLinks.push({
          url: safeLinkUrl,
          title: String(l?.title || safeLinkUrl).trim().slice(0, 160) || safeLinkUrl,
        });
      }
    }

    const created = await createContentMongo({
      creatorId: req.user!.id,
      creatorName: req.user!.name,
      title,
      slug: slugify(title),
      authorName,
      publisherName,
      shortDescription,
      detailedDescriptionHtml,
      bodyHtml,
      previewHtml,
      coverImageUrl,
      categoryId,
      subjectId,
      language,
      contentType,
      classLevel,
      chapter,
      topic,
      chapterOrder,
      durationSeconds,
      studyLabel,
      priceInr: finalPrice,
      isFree,
      visibility,
      allowDownload,
      allowComments,
      allowReviews,
      wizardStep,
      wizardMeta,
      clientPublishKey,
      status,
      ownershipConfirmed,
      readingTimeMins,
      publishedAt,
      tags: tagsInput,
      externalVideo:
        externalVideoUrl && /^https?:\/\//i.test(externalVideoUrl)
          ? {
              url: externalVideoUrl,
              title:
                String(req.body?.externalVideoTitle || '').trim().slice(0, 160) ||
                (ytMeta?.isPlaylist
                  ? `${title} - YouTube Playlist`
                  : `${title} - Authorized Video Stream`),
            }
          : null,
      links: safeLinks,
      copyrightDeclarationsRaw: req.body?.copyrightDeclarations,
      writeCopyrightDeclarations: req.body?.copyrightDeclarations !== undefined || ownershipConfirmed,
    });

    invalidateCatalogCache();
    syncContentEmbedding(created.id).catch(() => {});

    return res.status(201).json({
      content: created,
      message:
        status === 'approved'
          ? 'Content published live!'
          : status === 'pending'
          ? 'Content submitted for administrator approval.'
          : 'Draft saved.',
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to save content.')) {
      return;
    }
    console.error('Create content error:', error);
    return res.status(500).json({ error: 'Unable to save content.' });
  }
});

// PUT /api/creator/contents/:id
router.put('/contents/:id', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only edit your own content.' });
    }
    if (existing.deletedAt) {
      return res.status(400).json({ error: 'Deleted content cannot be edited until recovered.' });
    }

    const clientPublishKey = String(req.body?.clientPublishKey || '').trim().slice(0, 80) || null;
    if (
      clientPublishKey &&
      existing.clientPublishKey &&
      existing.clientPublishKey === clientPublishKey &&
      (existing.status === 'pending' || existing.status === 'approved') &&
      (req.body?.action === 'submit' || req.body?.action === 'resubmit')
    ) {
      return res.json({
        content: existing,
        idempotentReplay: true,
        message:
          existing.status === 'approved'
            ? 'Content published live!'
            : 'Content submitted for administrator approval.',
      });
    }

    if (existing.status === 'pending' && req.user!.role !== 'admin') {
      return res.status(403).json({
        error: 'This submission is currently Under Review and cannot be edited until moderation completes.',
      });
    }

    const title = req.body?.title !== undefined ? String(req.body.title).trim() : existing.title;
    const authorName =
      req.body?.authorName !== undefined
        ? String(req.body.authorName || '').trim().slice(0, 120) || null
        : existing.authorName;
    const publisherName =
      req.body?.publisherName !== undefined
        ? String(req.body.publisherName || '').trim().slice(0, 120) || null
        : existing.publisherName;
    const shortDescription =
      req.body?.shortDescription !== undefined
        ? String(req.body.shortDescription).trim()
        : existing.shortDescription;
    const detailedDescriptionHtml =
      req.body?.detailedDescriptionHtml !== undefined
        ? sanitizeHtml(req.body.detailedDescriptionHtml) || null
        : existing.detailedDescriptionHtml;
    const bodyHtml =
      req.body?.bodyHtml !== undefined ? sanitizeHtml(req.body.bodyHtml) : existing.bodyHtml;
    const previewHtml =
      req.body?.previewHtml !== undefined
        ? sanitizeHtml(req.body.previewHtml) || createAutoPreview(bodyHtml || detailedDescriptionHtml || shortDescription)
        : existing.previewHtml;
    const coverImageUrl = (() => {
      if (req.body?.coverImageUrl === undefined) return existing.coverImageUrl;
      const raw = String(req.body.coverImageUrl || '').trim();
      if (raw.startsWith(`/api/catalog/covers/${existing.id}`)) {
        return existing.coverImageUrl;
      }
      if (!raw && existing.coverImageUrl?.startsWith('data:image/')) {
        return existing.coverImageUrl;
      }
      return sanitizeSafeUrl(raw, true, true);
    })();
    const categoryId =
      req.body?.categoryId !== undefined
        ? req.body.categoryId
          ? Number(req.body.categoryId)
          : null
        : existing.categoryId;
    const subjectId =
      req.body?.subjectId !== undefined
        ? req.body.subjectId
          ? Number(req.body.subjectId)
          : null
        : existing.subjectId;
    const language = req.body?.language !== undefined ? String(req.body.language).trim() : existing.language;
    const contentType =
      req.body?.contentType !== undefined ? String(req.body.contentType).trim() : existing.contentType;
    const classLevel =
      req.body?.classLevel !== undefined
        ? String(req.body.classLevel || '').trim().slice(0, 60) || null
        : existing.classLevel;
    const chapter =
      req.body?.chapter !== undefined
        ? String(req.body.chapter || '').trim().slice(0, 140) || null
        : existing.chapter;
    const topic =
      req.body?.topic !== undefined
        ? String(req.body.topic || '').trim().slice(0, 140) || null
        : existing.topic;
    const studyLabel =
      req.body?.studyLabel !== undefined
        ? String(req.body.studyLabel || '').trim().slice(0, 60) || null
        : existing.studyLabel;
    const chapterOrder =
      req.body?.chapterOrder !== undefined
        ? req.body.chapterOrder && Number.isInteger(Number(req.body.chapterOrder)) && Number(req.body.chapterOrder) > 0
          ? Math.min(500, Number(req.body.chapterOrder))
          : null
        : existing.chapterOrder;
    const durationSeconds =
      req.body?.durationSeconds !== undefined
        ? req.body.durationSeconds && Number.isFinite(Number(req.body.durationSeconds)) && Number(req.body.durationSeconds) > 0
          ? Math.min(86400, Math.round(Number(req.body.durationSeconds)))
          : null
        : existing.durationSeconds;
    const isFree = req.body?.isFree !== undefined ? Boolean(req.body.isFree) : existing.isFree;
    const rawPrice =
      req.body?.priceInr !== undefined ? Number(req.body.priceInr) : Number(existing.priceInr);
    const visibility =
      req.body?.visibility !== undefined ? normalizeVisibility(req.body.visibility) : existing.visibility;
    const allowDownload = parseBooleanOption(req.body?.allowDownload, existing.allowDownload);
    const allowComments = parseBooleanOption(req.body?.allowComments, existing.allowComments);
    const allowReviews = parseBooleanOption(req.body?.allowReviews, existing.allowReviews);
    const wizardStep =
      req.body?.wizardStep !== undefined
        ? parseWizardStep(req.body.wizardStep, existing.wizardStep || 1)
        : existing.wizardStep || 1;
    const wizardMeta =
      req.body?.wizardMeta !== undefined
        ? sanitizeWizardMeta(req.body.wizardMeta, existing.wizardMeta)
        : existing.wizardMeta;
    const ownershipConfirmed =
      req.body?.ownershipConfirmed !== undefined
        ? Boolean(req.body.ownershipConfirmed)
        : existing.ownershipConfirmed;

    const isDraftSave =
      req.body?.action === 'draft' ||
      (req.body?.action === undefined && existing.status === 'draft');

    if (isDraftSave) {
      if (title.length < 2 || title.length > 180) {
        return res.status(400).json({ error: 'Title must be at least 2 characters for saving a draft.' });
      }
      if (shortDescription.length > 300) {
        return res.status(400).json({ error: 'Short description cannot exceed 300 characters.' });
      }
    } else {
      if (title.length < 4 || title.length > 100) {
        return res.status(400).json({ error: 'Title must be between 4 and 100 characters.' });
      }
      if (shortDescription.length < 15 || (existing.status === 'draft' && shortDescription.length > 300)) {
        return res.status(400).json({
          error:
            shortDescription.length < 15
              ? 'Short description must be at least 15 characters.'
              : 'Short description cannot exceed 300 characters.',
        });
      }
    }
    if (!SUPPORTED_CONTENT_TYPES.includes(contentType)) {
      return res.status(400).json({ error: 'Invalid content type selected.' });
    }
    if (!language) {
      return res.status(400).json({ error: 'Language is required.' });
    }
    if (!isFree && (Number.isNaN(rawPrice) || rawPrice < 10 || rawPrice > 50000)) {
      return res.status(400).json({ error: 'Paid content price must be between ₹10 and ₹50,000.' });
    }

    if (categoryId !== null) {
      if (!Number.isInteger(categoryId) || categoryId <= 0) {
        return res.status(400).json({ error: 'Invalid category selected.' });
      }
      const catRow = await getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories).findOne(
        { id: categoryId },
        { projection: { _id: 0, id: 1 } }
      );
      if (!catRow) return res.status(400).json({ error: 'Selected category does not exist.' });
    }

    if (subjectId !== null) {
      if (!Number.isInteger(subjectId) || subjectId <= 0) {
        return res.status(400).json({ error: 'Invalid subject selected.' });
      }
      const subRow = await getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects).findOne(
        { id: subjectId },
        { projection: { _id: 0, id: 1 } }
      );
      if (!subRow) return res.status(400).json({ error: 'Selected subject does not exist.' });
    }

    let normalizedVideoUrl: string | null = null;
    if (req.body?.externalVideoUrl !== undefined) {
      const rawExternalVideoUrl = String(req.body.externalVideoUrl || '').trim();
      normalizedVideoUrl = rawExternalVideoUrl
        ? normalizeExternalVideoUrl(rawExternalVideoUrl) || ''
        : '';
      if (rawExternalVideoUrl && !normalizedVideoUrl) {
        return res.status(400).json({
          error: 'Please enter a valid YouTube video or playlist link, Vimeo link, or HTTPS video embed URL.',
        });
      }
    }

    const requireApproval = (await getCachedAdminSettingsMap()).require_content_approval !== 'false';

    const existingExternalVideos =
      req.body?.externalVideoUrl !== undefined
        ? (await listContentFilesMongo(id)).filter(
            (f) => f.fileType === 'video' && f.storagePath === 'external'
          )
        : [];
    const existingExtUrl = existingExternalVideos[0]?.externalVideoUrl || '';

    const isResubmitAction = req.body?.action === 'resubmit';
    const isSubmitAction = req.body?.action === 'submit' || isResubmitAction;
    const isResubmission =
      isSubmitAction && (existing.status === 'changes_requested' || existing.status === 'rejected');

    let nextStatus = existing.status;
    let publishedAt = existing.publishedAt;
    let nextRejectionReason = existing.rejectionReason;
    if (isSubmitAction) {
      if (!ownershipConfirmed) {
        return res.status(400).json({
          error: 'Please confirm copyright ownership before submitting for publication.',
        });
      }
      if (!requireApproval || req.user!.role === 'admin') {
        nextStatus = 'approved';
        publishedAt = publishedAt || new Date();
        nextRejectionReason = null;
      } else {
        nextStatus = 'pending';
        if (isResubmission) {
          nextRejectionReason = null;
        }
      }
    } else if (req.body?.action === 'draft') {
      nextStatus = 'draft';
    } else if (existing.status === 'approved' && requireApproval && req.user!.role !== 'admin') {
      const bodyChanged = req.body?.bodyHtml !== undefined && (bodyHtml || '') !== (existing.bodyHtml || '');
      const pricingChanged = isFree !== existing.isFree || Number(rawPrice) !== Number(existing.priceInr);
      const videoChanged =
        req.body?.externalVideoUrl !== undefined && (normalizedVideoUrl || '') !== existingExtUrl;
      if (bodyChanged || pricingChanged || videoChanged) {
        nextStatus = 'pending';
      }
    }

    const historyAction = isResubmission
      ? 'resubmitted'
      : isSubmitAction && existing.status === 'draft' && nextStatus === 'pending'
      ? 'submitted_for_review'
      : 'updated';

    const tagsForUpdate =
      req.body?.tags !== undefined
        ? Array.isArray(req.body.tags)
          ? req.body.tags
          : String(req.body.tags || '')
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean)
        : undefined;

    const ytMeta = normalizedVideoUrl ? parseExternalVideoInfo(normalizedVideoUrl) : null;
    const videoTitle =
      String(req.body?.externalVideoTitle || '').trim().slice(0, 160) ||
      (ytMeta?.isPlaylist ? `${title} - YouTube Playlist` : `${title} - Video Lecture`);

    const updated = await updateContentMongo({
      contentId: id,
      actorName: req.user!.name,
      previousStatus: existing.status as ContentStatus,
      previousRejectionReason: existing.rejectionReason,
      creatorId: existing.creatorId,
      title,
      authorName,
      publisherName,
      shortDescription,
      detailedDescriptionHtml,
      bodyHtml,
      previewHtml,
      coverImageUrl,
      categoryId,
      subjectId,
      language,
      contentType,
      classLevel,
      chapter,
      topic,
      chapterOrder,
      durationSeconds,
      studyLabel,
      isFree,
      priceInr: isFree ? '0.00' : rawPrice.toFixed(2),
      visibility: normalizeVisibility(visibility),
      allowDownload,
      allowComments,
      allowReviews,
      wizardStep,
      wizardMeta,
      clientPublishKey: clientPublishKey || existing.clientPublishKey,
      ownershipConfirmed,
      status: nextStatus as ContentStatus,
      rejectionReason: nextRejectionReason,
      publishedAt,
      readingTimeMins: estimateReadingTime(bodyHtml || detailedDescriptionHtml || shortDescription),
      tags: tagsForUpdate,
      externalVideoUpdate:
        req.body?.externalVideoUrl !== undefined
          ? {
              provided: true,
              normalizedUrl: normalizedVideoUrl || null,
              videoTitle,
              existingFileIds: existingExternalVideos.map((ev) => ev.id),
            }
          : undefined,
      copyrightDeclarationsRaw: req.body?.copyrightDeclarations,
      writeCopyrightDeclarations:
        req.body?.copyrightDeclarations !== undefined || req.body?.ownershipConfirmed !== undefined,
      isResubmission,
      historyAction,
    });

    invalidateCatalogCache();
    syncContentEmbedding(updated.id).catch(() => {});

    return res.json({
      content: updated,
      message:
        isResubmission && nextStatus === 'pending'
          ? 'Changes saved and content resubmitted for moderation review.'
          : nextStatus === 'approved'
          ? 'Publication updated live!'
          : nextStatus === 'pending'
          ? 'Changes saved and submitted for administrator approval.'
          : existing.status === 'draft'
          ? 'Draft changes saved.'
          : 'Content saved as draft.',
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to update content.')) {
      return;
    }
    console.error('Update content error:', error);
    return res.status(500).json({ error: 'Unable to update content.' });
  }
});

// DELETE /api/creator/contents/:id (Soft-delete into 15-day Recycle Bin & Creator History)
router.delete('/contents/:id', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only delete your own content.' });
    }
    const resDel = await softDeleteContentMongo({
      contentId: id,
      deletedBy: req.user!.id,
      retentionMs: RETENTION_MS,
      retentionDays: RETENTION_DAYS,
    });
    if (resDel.alreadyDeleted) {
      return res.json({
        deleted: true,
        softDeleted: true,
        message: 'Content is already in your 15-day recovery bin.',
      });
    }
    invalidateCatalogCache();
    return res.json({
      deleted: true,
      softDeleted: true,
      deletedAt: resDel.deletedAt.toISOString(),
      purgeAfter: resDel.purgeAfter ? resDel.purgeAfter.toISOString() : null,
      message: `Moved to History & Recovery Bin. You can recover this content anytime within ${RETENTION_DAYS} days.`,
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to delete content.')) {
      return;
    }
    console.error('Delete content error:', error);
    return res.status(500).json({ error: 'Unable to delete content.' });
  }
});

// POST /api/creator/contents/:id/recover (Restore soft-deleted content within 15 days)
router.post('/contents/:id/recover', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found or already permanently purged.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only recover your own content.' });
    }
    if (!existing.deletedAt) {
      return res.status(400).json({ error: 'This content is already active.' });
    }
    try {
      const { content: recovered, restoredStatus } = await recoverContentMongo(id);
      invalidateCatalogCache();
      syncContentEmbedding(recovered.id).catch(() => {});
      return res.json({
        recovered: true,
        content: recovered,
        message: `"${existing.title}" has been recovered and restored as ${restoredStatus}.`,
      });
    } catch (recErr) {
      if ((recErr as { httpStatus?: number })?.httpStatus === 410) {
        await purgeExpiredDeletedContents();
      }
      throw recErr;
    }
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to recover content.')) {
      return;
    }
    console.error('Recover content error:', error);
    return res.status(500).json({ error: 'Unable to recover content.' });
  }
});

// DELETE /api/creator/contents/:id/permanent (Optional immediate permanent wipe from Recycle Bin)
router.delete('/contents/:id/permanent', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid content ID.' });
    const existing = await getContentByIdMongo(id);
    if (!existing) return res.status(404).json({ error: 'Content not found.' });
    if (existing.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'You can only permanently delete your own content.' });
    }
    const hasFinancialRecords = await checkContentFinancialProtectionMongo(id);
    if (hasFinancialRecords) {
      return res.status(409).json({
        error: 'This publication has verified student purchases or financial earnings records and cannot be permanently erased.',
      });
    }
    const files = await listContentFilesMongo(id);
    const uniqueS3Keys = Array.from(
      new Set(
        files
          .filter((f) => f.storageProvider === 's3' && Boolean(f.storageKey))
          .map((f) => f.storageKey as string)
      )
    );
    for (const objectKey of uniqueS3Keys) {
      const s3Res = await deleteS3ObjectIfUnreferencedMongo(objectKey, { excludeContentId: id });
      if (!s3Res.deleted) {
        return res.status(502).json({
          error: 'Unable to delete one or more cloud storage files. Please try again.',
        });
      }
    }
    for (const f of files) {
      if (f.storageProvider === 'local' && f.storagePath && f.storagePath !== 'external') {
        const refCount = await countOtherContentFileLocalRefsMongo(f.storagePath, {
          excludeContentId: id,
        });
        if (refCount === 0) {
          const resolved = path.resolve(storageRoot, path.basename(f.storagePath));
          if (resolved.startsWith(storageRoot) && fs.existsSync(resolved)) {
            fs.unlinkSync(resolved);
          }
        }
      }
    }
    await permanentlyDeleteContentMongo({
      contentId: id,
      historyAction: 'permanently_deleted',
      historyDetails: {
        slug: existing.slug,
        originallyDeletedAt: existing.deletedAt,
        permanentlyDeletedAt: new Date().toISOString(),
      },
    });
    invalidateCatalogCache();
    return res.json({
      deleted: true,
      permanent: true,
      permanentlyDeleted: true,
      message: 'Content permanently erased.',
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to permanently delete content.')) {
      return;
    }
    console.error('Permanent delete content error:', error);
    return res.status(500).json({ error: 'Unable to permanently delete content.' });
  }
});

// POST /api/creator/uploads/presign (Direct-to-S3/R2/GCS presigned upload or dev/staging chunked fallback + duplicate check)
router.post('/uploads/presign', requireAuth, requireCreator, requirePersistentCreatorStorage, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.body?.contentId);
    const fileName = String(req.body?.fileName || '').trim().slice(0, 180);
    const mimeType = String(req.body?.mimeType || '').trim().toLowerCase();
    const sizeBytes = Number(req.body?.sizeBytes || 0);
    const sha256Hash = String(req.body?.sha256Hash || '').trim().toLowerCase();

    if (!contentId || !fileName || !mimeType || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
      return res.status(400).json({ error: 'Invalid upload initialization parameters.' });
    }

    const rule = ALLOWED_UPLOAD_MIMES[mimeType];
    if (!rule) {
      return res.status(400).json({ error: `Unsupported file type: ${mimeType}` });
    }
    if (sizeBytes > rule.maxBytes) {
      return res.status(400).json({
        error: `File exceeds maximum size limit (${Math.round(rule.maxBytes / (1024 * 1024))} MB) for ${mimeType}.`,
      });
    }

    const content = await getContentByIdMongo(contentId);
    if (!content) return res.status(404).json({ error: 'Content item not found.' });
    if (content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Unauthorized to upload files to this content.' });
    }
    if (content.status === 'pending' && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Cannot modify files while submission is Under Review.' });
    }

    // Duplicate upload prevention using SHA-256 hash
    if (/^[a-f0-9]{64}$/.test(sha256Hash)) {
      const existing = await findContentFileBySha256Mongo(contentId, sha256Hash);
      if (existing) {
        if (req.body?.setAsCover) {
          await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${existing.id}`);
          invalidateCatalogCache();
        }
        return res.json({
          mode: 'duplicate',
          duplicate: true,
          file: withCreatorFileAccessUrl(existing, req.user!.id),
        });
      }
    }

    const ext = path.extname(fileName).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
    const uploadId = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}`;

    if (isObjectStorageConfigured()) {
      const objectKey = `contents/${contentId}/${uploadId}${ext}`;
      const signed = createPresignedObjectUrl({
        method: 'PUT',
        objectKey,
        contentType: mimeType,
        expiresInSeconds: 900,
      });
      if (signed) {
        return res.json({
          mode: 'presigned',
          uploadId,
          objectKey,
          uploadUrl: signed.url,
          publicUrl: signed.publicUrl,
          expiresAt: signed.expiresAt,
          contentType: mimeType,
        });
      }
    }

    if (!isLocalCreatorStorageAllowed()) {
      return sendStorageUnavailable(
        res,
        new ObjectStorageUnavailableError(
          'Creator file uploads are temporarily unavailable because persistent object storage (S3/R2) is not configured for production.',
          getCreatorStorageStatus().missingEnvVars
        )
      );
    }

    return res.json({
      mode: 'chunked',
      uploadId,
      chunkSizeBytes: 2 * 1024 * 1024, // 2 MB chunks for resilient mobile uploads
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to initialize upload.')) {
      return;
    }
    console.error('Presign upload error:', error);
    return res.status(500).json({ error: 'Unable to initialize upload.' });
  }
});

// POST /api/creator/uploads/complete (Register completed direct-to-S3/R2/GCS object upload)
router.post('/uploads/complete', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const contentId = parsePositiveInt(req.body?.contentId);
    const objectKey = String(req.body?.objectKey || '').trim();
    const originalName = String(req.body?.originalName || 'file').trim().slice(0, 180);
    const mimeType = String(req.body?.mimeType || '').trim().toLowerCase();
    const sizeBytes = Number(req.body?.sizeBytes || 0);
    const sha256Hash = /^[a-f0-9]{64}$/.test(String(req.body?.sha256Hash || ''))
      ? String(req.body.sha256Hash)
      : null;

    if (!contentId || !objectKey || !objectKey.startsWith(`contents/${contentId}/`) || objectKey.includes('..')) {
      return res.status(400).json({ error: 'Invalid completed object reference.' });
    }
    const rule = ALLOWED_UPLOAD_MIMES[mimeType];
    if (!rule || !Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > rule.maxBytes) {
      return res.status(400).json({ error: 'Invalid file type or size.' });
    }

    const content = await getContentByIdMongo(contentId);
    if (!content) return res.status(404).json({ error: 'Content item not found.' });
    if (content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Unauthorized.' });
    }
    if (content.status === 'pending' && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Cannot modify files while submission is Under Review.' });
    }

    if (!isObjectStorageConfigured()) {
      return sendStorageUnavailable(
        res,
        new ObjectStorageUnavailableError(
          'Object storage (S3/R2) is not configured.',
          getCreatorStorageStatus().missingEnvVars
        )
      );
    }

    const existingKeyRow = await findContentFileByStorageKeyMongo(contentId, objectKey);
    if (existingKeyRow) {
      if (req.body?.setAsCover) {
        await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${existingKeyRow.id}`);
        invalidateCatalogCache();
      }
      return res.status(200).json({
        duplicate: true,
        file: withCreatorFileAccessUrl(existingKeyRow, req.user!.id),
      });
    }

    const head = await headObjectInStorage(objectKey);
    if (!head.exists) {
      return res.status(400).json({
        error: 'Uploaded file could not be verified in object storage. Please retry the upload.',
      });
    }
    if (head.contentLength !== null && (head.contentLength <= 0 || head.contentLength > rule.maxBytes)) {
      await deleteObjectFromStorage(objectKey).catch(() => {});
      return res.status(400).json({
        error: `Uploaded file size exceeds allowed limit for ${mimeType}.`,
      });
    }

    const verifiedSizeBytes = head.contentLength !== null ? head.contentLength : sizeBytes;
    const setAsCover = Boolean(req.body?.setAsCover);
    const isPreview = Boolean(req.body?.isPreview) || setAsCover || rule.fileType === 'cover';

    const savedFile = await insertContentFileMongo({
      contentId,
      fileType: setAsCover ? 'cover' : rule.fileType,
      originalName,
      storagePath: objectKey,
      storageProvider: 's3',
      storageKey: objectKey,
      sha256Hash,
      mimeType,
      sizeBytes: verifiedSizeBytes,
      isPreview,
      scanStatus: 'clean',
      scanDetails: 'Verified presigned Tigris/S3 object upload',
    });

    if (setAsCover) {
      await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${savedFile.id}`);
      invalidateCatalogCache();
    }

    return res.status(201).json({
      file: withCreatorFileAccessUrl(savedFile, req.user!.id),
    });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to finalize direct upload.')) {
      return;
    }
    console.error('Complete presigned upload error:', error);
    return res.status(500).json({ error: 'Unable to finalize direct upload.' });
  }
});

// POST /api/creator/uploads/chunk (Resumable chunk receiver for large files on local/persistent storage)
router.post(
  '/uploads/chunk',
  requireAuth,
  requireCreator,
  requirePersistentCreatorStorage,
  chunkUpload.single('chunk'),
  async (req: AuthRequest, res) => {
    try {
      const uploadId = String(req.body?.uploadId || '').trim();
      const chunkIndex = Number(req.body?.chunkIndex);
      if (!/^[a-zA-Z0-9-]{8,64}$/.test(uploadId) || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 100) {
        return res.status(400).json({ error: 'Invalid chunk parameters.' });
      }
      if (!req.file?.buffer?.length) {
        return res.status(400).json({ error: 'Empty upload chunk.' });
      }

      const dir = path.join(getChunksRoot(), `${req.user!.id}_${uploadId}`);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(path.join(dir, `${String(chunkIndex).padStart(5, '0')}.part`), req.file.buffer);
      return res.json({ received: true, chunkIndex });
    } catch (error) {
      console.error('Chunk upload error:', error);
      return res.status(500).json({ error: 'Unable to store upload chunk.' });
    }
  }
);

// POST /api/creator/uploads/chunk/complete (Assemble chunks, validate magic bytes + SHA-256, enqueue thumbnail)
router.post('/uploads/chunk/complete', requireAuth, requireCreator, requirePersistentCreatorStorage, async (req: AuthRequest, res) => {
  const uploadId = String(req.body?.uploadId || '').trim();
  const dir = path.join(getChunksRoot(), `${req.user!.id}_${uploadId}`);
  const cleanupDir = () => {
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  };

  try {
    const contentId = parsePositiveInt(req.body?.contentId);
    const totalChunks = Number(req.body?.totalChunks);
    const originalName = String(req.body?.originalName || 'upload').trim().slice(0, 180);
    const mimeType = String(req.body?.mimeType || '').trim().toLowerCase();

    if (
      !contentId ||
      !/^[a-zA-Z0-9-]{8,64}$/.test(uploadId) ||
      !Number.isInteger(totalChunks) ||
      totalChunks <= 0 ||
      totalChunks > 100
    ) {
      cleanupDir();
      return res.status(400).json({ error: 'Invalid chunk assembly parameters.' });
    }

    const rule = ALLOWED_UPLOAD_MIMES[mimeType];
    if (!rule) {
      cleanupDir();
      return res.status(400).json({ error: `Unsupported file type: ${mimeType}` });
    }

    const content = await getContentByIdMongo(contentId);
    if (!content) {
      cleanupDir();
      return res.status(404).json({ error: 'Content item not found.' });
    }
    if (content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
      cleanupDir();
      return res.status(403).json({ error: 'Unauthorized.' });
    }
    if (content.status === 'pending' && req.user!.role !== 'admin') {
      cleanupDir();
      return res.status(403).json({ error: 'Cannot modify files while submission is Under Review.' });
    }

    const ext = path.extname(originalName).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
    const finalName = `${Date.now()}-${crypto.randomBytes(10).toString('hex')}${ext}`;
    const finalPath = path.join(storageRoot, finalName);

    let totalSize = 0;
    const ws = fs.createWriteStream(finalPath);
    try {
      for (let i = 0; i < totalChunks; i += 1) {
        const partPath = path.join(dir, `${String(i).padStart(5, '0')}.part`);
        if (!fs.existsSync(partPath)) {
          throw new Error(`Missing chunk ${i}`);
        }
        const chunkBuf = fs.readFileSync(partPath);
        totalSize += chunkBuf.length;
        if (totalSize > rule.maxBytes) {
          throw new Error('File exceeds maximum allowed size.');
        }
        if (!ws.write(chunkBuf)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              ws.off('error', onError);
              resolve();
            };
            const onError = (err: Error) => {
              ws.off('drain', onDrain);
              reject(err);
            };
            ws.once('drain', onDrain);
            ws.once('error', onError);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
    } catch (assembleErr) {
      ws.destroy();
      if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      cleanupDir();
      return res.status(400).json({
        error: assembleErr instanceof Error ? assembleErr.message : 'Chunk assembly failed.',
      });
    }
    cleanupDir();

    const sigCheck = await validateUploadedFileMagicBytes(finalPath, mimeType);
    if (!sigCheck.valid) {
      if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      await logUploadSecurityEvent(req, contentId, originalName, mimeType, sigCheck.reason || 'Binary verification failed');
      return res.status(400).json({
        error: sigCheck.reason || 'Uploaded file failed binary content verification.',
      });
    }

    const sha256Hash = await computeFileSha256(finalPath);
    const existingDup = await findContentFileBySha256Mongo(contentId, sha256Hash);

    const setAsCover = Boolean(req.body?.setAsCover);
    if (existingDup) {
      if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
      if (setAsCover) {
        await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${existingDup.id}`);
        invalidateCatalogCache();
      }
      return res.status(200).json({
        duplicate: true,
        file: withCreatorFileAccessUrl(existingDup, req.user!.id),
      });
    }

    const isPreview = Boolean(req.body?.isPreview) || setAsCover || rule.fileType === 'cover';
    const savedFile = await insertContentFileMongo({
      contentId,
      fileType: setAsCover ? 'cover' : rule.fileType,
      originalName,
      storagePath: finalName,
      storageProvider: 'local',
      sha256Hash,
      mimeType,
      sizeBytes: totalSize,
      isPreview,
      scanStatus: 'clean',
      scanDetails: 'Verified binary signature & archive check',
    });

    enqueueThumbnailGeneration(savedFile.id, finalName, mimeType);

    if (setAsCover) {
      await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${savedFile.id}`);
      invalidateCatalogCache();
    }

    return res.status(201).json({
      file: withCreatorFileAccessUrl(savedFile, req.user!.id),
    });
  } catch (error) {
    cleanupDir();
    if (handleMongoContentRouteError(res, error, 'Unable to finalize chunked upload.')) {
      return;
    }
    console.error('Complete chunk upload error:', error);
    return res.status(500).json({ error: 'Unable to finalize chunked upload.' });
  }
});

// POST /api/creator/contents/:id/files (Secure file upload with magic-byte validation, SHA-256 deduplication, async thumbnail job)
router.post(
  '/contents/:id/files',
  requireAuth,
  requireCreator,
  requirePersistentCreatorStorage,
  upload.single('file'),
  async (req: AuthRequest, res) => {
    try {
      const contentId = parsePositiveInt(req.params.id);
      if (!contentId) {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(400).json({ error: 'Invalid content ID.' });
      }
      const content = await getContentByIdMongo(contentId);

      if (!content) {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(404).json({ error: 'Content item not found.' });
      }
      if (content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(403).json({ error: 'Unauthorized to upload files to this content.' });
      }
      if (content.status === 'pending' && req.user!.role !== 'admin') {
        if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(403).json({ error: 'Cannot modify files while submission is Under Review.' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'No file attached.' });
      }

      const rule = ALLOWED_UPLOAD_MIMES[req.file.mimetype];
      if (!rule || req.file.size > rule.maxBytes) {
        fs.unlinkSync(req.file.path);
        return res.status(400).json({
          error: `File exceeds maximum size limit for ${req.file.mimetype}.`,
        });
      }

      // Verify actual binary magic bytes & archive safety (blocks spoofed MIME headers & ZIP bombs/executables)
      const sigCheck = await validateUploadedFileMagicBytes(req.file.path, req.file.mimetype);
      if (!sigCheck.valid) {
        fs.unlinkSync(req.file.path);
        await logUploadSecurityEvent(
          req,
          contentId,
          req.file.originalname,
          req.file.mimetype,
          sigCheck.reason || 'Binary verification failed'
        );
        return res.status(400).json({
          error: sigCheck.reason || 'Uploaded file failed binary content verification.',
        });
      }

      // Compute streaming SHA-256 hash to prevent duplicate uploads for the same publication
      const sha256Hash = await computeFileSha256(req.file.path);
      const existingDup = await findContentFileBySha256Mongo(contentId, sha256Hash);

      if (existingDup) {
        fs.unlinkSync(req.file.path);
        if (req.body?.setAsCover === 'true') {
          await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${existingDup.id}`);
          invalidateCatalogCache();
        }
        return res.status(200).json({
          duplicate: true,
          file: withCreatorFileAccessUrl(existingDup, req.user!.id),
        });
      }

      const isPreview = req.body?.isPreview === 'true' || rule.fileType === 'cover';

      const savedFile = await insertContentFileMongo({
        contentId,
        fileType: req.body?.setAsCover === 'true' ? 'cover' : rule.fileType,
        originalName: req.file.originalname,
        storagePath: req.file.filename,
        storageProvider: 'local',
        sha256Hash,
        mimeType: req.file.mimetype,
        sizeBytes: req.file.size,
        isPreview,
        scanStatus: 'clean',
        scanDetails: 'Verified binary signature & archive check',
      });

      // Non-blocking background thumbnail generation (480w WebP + AVIF)
      enqueueThumbnailGeneration(savedFile.id, req.file.filename, req.file.mimetype);

      if (req.body?.setAsCover === 'true') {
        await updateContentCoverUrlMongo(contentId, `/api/catalog/files/${savedFile.id}`);
        invalidateCatalogCache();
      }

      return res.status(201).json({
        file: withCreatorFileAccessUrl(savedFile, req.user!.id),
      });
    } catch (error) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        try {
          fs.unlinkSync(req.file.path);
        } catch {}
      }
      if (handleMongoContentRouteError(res, error, 'File upload failed.')) {
        return;
      }
      console.error('File upload error:', error);
      return res.status(500).json({ error: 'File upload failed.' });
    }
  }
);

// POST /api/creator/contents/:id/files/batch (Upload up to 20 images/videos/PDFs/archives with magic-byte checks, deduplication, async thumbnails)
router.post(
  '/contents/:id/files/batch',
  requireAuth,
  requireCreator,
  requirePersistentCreatorStorage,
  upload.array('files', 20),
  async (req: AuthRequest, res) => {
    const uploadedFiles = (req.files as Express.Multer.File[]) || [];
    const cleanupUploaded = () => {
      for (const f of uploadedFiles) {
        if (f?.path && fs.existsSync(f.path)) {
          try {
            fs.unlinkSync(f.path);
          } catch {}
        }
      }
    };

    try {
      const contentId = parsePositiveInt(req.params.id);
      if (!contentId) {
        cleanupUploaded();
        return res.status(400).json({ error: 'Invalid content ID.' });
      }
      const content = await getContentByIdMongo(contentId);

      if (!content) {
        cleanupUploaded();
        return res.status(404).json({ error: 'Content item not found.' });
      }
      if (content.creatorId !== req.user!.id && req.user!.role !== 'admin') {
        cleanupUploaded();
        return res.status(403).json({ error: 'Unauthorized to upload files to this content.' });
      }
      if (content.status === 'pending' && req.user!.role !== 'admin') {
        cleanupUploaded();
        return res.status(403).json({ error: 'Cannot modify files while submission is Under Review.' });
      }
      if (!uploadedFiles.length) {
        return res.status(400).json({ error: 'Please select at least 1 file (up to 20 images/videos/files).' });
      }

      const isPreview = req.body?.isPreview === 'true';
      const savedList = [];

      // Validate size and binary magic-byte signatures for every file before inserting any row
      for (const f of uploadedFiles) {
        const rule = ALLOWED_UPLOAD_MIMES[f.mimetype];
        if (!rule || f.size > rule.maxBytes) {
          cleanupUploaded();
          return res.status(400).json({
            error: `"${f.originalname}" exceeds size limit or unsupported format (${f.mimetype}).`,
          });
        }
        const sigCheck = await validateUploadedFileMagicBytes(f.path, f.mimetype);
        if (!sigCheck.valid) {
          cleanupUploaded();
          await logUploadSecurityEvent(
            req,
            contentId,
            f.originalname,
            f.mimetype,
            sigCheck.reason || 'Binary verification failed'
          );
          return res.status(400).json({
            error: `"${f.originalname}" failed security verification: ${sigCheck.reason || 'invalid file signature'}.`,
          });
        }
      }

      for (const f of uploadedFiles) {
        const rule = ALLOWED_UPLOAD_MIMES[f.mimetype];
        const sha256Hash = await computeFileSha256(f.path);
        const existingDup = await findContentFileBySha256Mongo(contentId, sha256Hash);

        if (existingDup) {
          if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
          savedList.push({
            ...withCreatorFileAccessUrl(existingDup, req.user!.id),
            duplicate: true,
          });
          continue;
        }

        const savedFile = await insertContentFileMongo({
          contentId,
          fileType: rule.fileType,
          originalName: f.originalname,
          storagePath: f.filename,
          storageProvider: 'local',
          sha256Hash,
          mimeType: f.mimetype,
          sizeBytes: f.size,
          isPreview,
          scanStatus: 'clean',
          scanDetails: 'Verified binary signature & archive check',
        });

        enqueueThumbnailGeneration(savedFile.id, f.filename, f.mimetype);
        savedList.push(withCreatorFileAccessUrl(savedFile, req.user!.id));
      }

      return res.status(201).json({
        count: savedList.length,
        files: savedList,
        message: `${savedList.length} file${savedList.length === 1 ? '' : 's'} uploaded successfully.`,
      });
    } catch (error) {
      cleanupUploaded();
      if (handleMongoContentRouteError(res, error, 'Batch gallery upload failed.')) {
        return;
      }
      console.error('Batch file upload error:', error);
      return res.status(500).json({ error: 'Batch gallery upload failed.' });
    }
  }
);

// POST /api/creator/editor-image (Inline photo upload for Rich-Text Editor, persistent across restarts)
router.post(
  '/editor-image',
  requireAuth,
  requireCreator,
  inlineImageUpload.single('image'),
  async (req: AuthRequest, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Please select an image file to upload.' });
      }
      const { mimetype, buffer, originalname } = req.file;
      if (!INLINE_IMAGE_MIMES.has(mimetype) || !hasValidImageSignature(buffer, mimetype)) {
        return res.status(400).json({
          error: 'Invalid image file. Please upload a valid JPG, PNG, WebP, or GIF photo.',
        });
      }
      const optimized = await optimizeEditorImageBuffer(buffer, mimetype);
      const base64 = optimized.buffer.toString('base64');
      const alt = path
        .basename(originalname, path.extname(originalname))
        .replace(/[^a-zA-Z0-9 _-]/g, ' ')
        .trim()
        .slice(0, 80) || 'Illustration';

      return res.status(201).json({
        url: `data:${optimized.mimeType};base64,${base64}`,
        alt,
        sizeBytes: optimized.buffer.length,
      });
    } catch (error) {
      console.error('Editor inline image upload error:', error);
      return res.status(500).json({ error: 'Failed to process uploaded photo.' });
    }
  }
);

// DELETE /api/creator/files/:fileId
router.delete('/files/:fileId', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const fileId = parsePositiveInt(req.params.fileId);
    if (!fileId) return res.status(400).json({ error: 'Invalid file ID.' });
    const file = await getContentFileByIdMongo(fileId);
    if (!file) return res.status(404).json({ error: 'File not found.' });
    const content = await getContentByIdMongo(file.contentId);
    if (!content || (content.creatorId !== req.user!.id && req.user!.role !== 'admin')) {
      return res.status(403).json({ error: 'Unauthorized.' });
    }
    if (content.status === 'pending' && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Cannot modify files while submission is Under Review.' });
    }
    if (file.storageProvider === 's3' && file.storageKey) {
      const s3Res = await deleteS3ObjectIfUnreferencedMongo(file.storageKey, { excludeFileId: fileId });
      if (!s3Res.deleted) {
        return res.status(502).json({
          error: 'Unable to remove file from cloud storage. Please try again.',
        });
      }
    } else if (file.storageProvider === 'local' && file.storagePath && file.storagePath !== 'external') {
      const refCount = await countOtherContentFileLocalRefsMongo(file.storagePath, {
        excludeFileId: fileId,
      });
      if (refCount === 0) {
        const resolved = path.resolve(storageRoot, path.basename(file.storagePath));
        if (resolved.startsWith(storageRoot) && fs.existsSync(resolved)) {
          fs.unlinkSync(resolved);
        }
      }
    }
    await deleteContentFileRecordMongo(fileId);
    invalidateCatalogCache();
    return res.json({ deleted: true });
  } catch (error) {
    if (handleMongoContentRouteError(res, error, 'Unable to delete file.')) {
      return;
    }
    console.error('Delete file error:', error);
    return res.status(500).json({ error: 'Unable to delete file.' });
  }
});

// PUT /api/creator/payout-details
router.put('/payout-details', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const payoutMethod: 'upi' | 'bank_transfer' =
      req.body?.payoutMethod === 'bank_transfer' ? 'bank_transfer' : 'upi';
    const upiId = String(req.body?.upiId || '').trim();
    const accountHolder = String(req.body?.accountHolder || '').trim();
    const accountNumber = String(req.body?.accountNumber || '').trim();
    const ifscCode = String(req.body?.ifscCode || '').trim().toUpperCase();
    const bankName = String(req.body?.bankName || '').trim();

    if (payoutMethod === 'upi' && !upiId.includes('@')) {
      return res.status(400).json({ error: 'Please provide a valid UPI ID (e.g., name@upi).' });
    }
    if (
      payoutMethod === 'bank_transfer' &&
      (!accountHolder || accountNumber.length < 8 || ifscCode.length < 8)
    ) {
      return res.status(400).json({
        error: 'Please provide valid bank account holder, number, and IFSC code.',
      });
    }

    const payoutDetails =
      payoutMethod === 'upi'
        ? { upiId }
        : { accountHolder, accountNumber, ifscCode, bankName };

    const updated = await updateCreatorPayoutDetailsMongo({
      userId: req.user!.id,
      payoutMethod,
      payoutDetails,
    });
    if (!updated) {
      return res.status(404).json({ error: 'Creator profile not found.' });
    }
    return res.json({
      message: 'Payout details updated.',
      payoutMethod: updated.payoutMethod,
      payoutDetails: updated.payoutDetails,
    });
  } catch (error) {
    const httpErr = error as { httpStatus?: number; message?: string };
    if (httpErr?.httpStatus === 400) {
      return res.status(400).json({ error: httpErr.message });
    }
    if (isMongoAuthUnavailableError(error)) {
      return res.status(503).json({
        error: 'Creator profile database is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Payout details error:', error);
    return res.status(500).json({ error: 'Unable to update payout details.' });
  }
});

// POST /api/creator/withdrawals
router.post('/withdrawals', requireAuth, requireCreator, async (req: AuthRequest, res) => {
  try {
    const creatorId = req.user!.id;
    const requestedAmount = Number(req.body?.amountInr);
    const settingsMap = await getCachedAdminSettingsMap();
    const minWithdrawal = Number(settingsMap.min_withdrawal_inr || 100);

    if (Number.isNaN(requestedAmount) || requestedAmount < minWithdrawal) {
      return res.status(400).json({
        error: `Minimum withdrawal amount is ₹${minWithdrawal.toFixed(2)}.`,
      });
    }

    const profile = await getCreatorProfileByUserIdMongo(creatorId);

    const payoutMethod = req.body?.payoutMethod || profile?.payoutMethod || 'upi';
    const payoutDetails = req.body?.payoutDetails || profile?.payoutDetails || {};

    if (
      (payoutMethod === 'upi' && !payoutDetails?.upiId) ||
      (payoutMethod === 'bank_transfer' && !payoutDetails?.accountNumber)
    ) {
      return res.status(400).json({
        error: 'Please configure your UPI ID or bank account details before requesting a withdrawal.',
      });
    }

    const adminUserIds = (
      await getMongoCollection<{ id: number }>(MONGO_COLLECTIONS.users)
        .find({ role: 'admin' }, { projection: { _id: 0, id: 1 } })
        .toArray()
    ).map((a) => a.id);

    const { withdrawal, sideEffectsPending } = await requestWithdrawalMongo({
      creatorId,
      amountPaise: inrToPaise(requestedAmount),
      payoutMethod,
      payoutDetails,
      creatorName: req.user!.name,
      adminUserIds,
      communityAligned: true,
    });

    return res.status(201).json({
      withdrawal: toWithdrawalApiDto(withdrawal),
      message: 'Withdrawal request submitted for administrator verification.',
      ...(sideEffectsPending ? { sideEffectsPending: true } : {}),
    });
  } catch (error: unknown) {
    if (isMongoFinanceUnavailableError(error) || isMongoAuthUnavailableError(error)) {
      return res.status(503).json({
        error: 'Finance database is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    if (error instanceof FinanceConflictError) {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    if (error instanceof FinanceValidationError) {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    const msg = error instanceof Error ? error.message : 'Unable to submit withdrawal request.';
    if (msg.startsWith('Insufficient')) {
      return res.status(400).json({ error: msg });
    }
    console.error('Withdrawal request error:', error);
    return res.status(500).json({ error: 'Unable to process withdrawal request.' });
  }
});

export default router;
