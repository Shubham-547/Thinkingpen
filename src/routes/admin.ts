import { Router } from 'express';
import {
  createCategoryMongo,
  createSubjectMongo,
  deleteCategoryWithCascadesMongo,
  deleteSubjectWithCascadesMongo,
  isMongoCatalogUnavailableError,
} from '../db/mongo/repositories/catalog.ts';
import {
  broadcastNotificationsMongo,
  isMongoCommunityUnavailableError,
  listAdminReportsRawMongo,
  resolveAdminReportMongo,
} from '../db/mongo/repositories/community.ts';
import {
  getAdminOverviewAnalyticsMongo,
  isMongoAnalyticsUnavailableError,
} from '../db/mongo/repositories/analytics.ts';
import {
  applyAdminUserUpdateMongo,
  deleteAdminUserWithCascadesMongo,
  getAdminHistoryContentSnapshotMongo,
  getAdminHistoryUserSnapshotMongo,
  getAdminUserByIdMongo,
  getAdminUserDossierMongo,
  getAuditLogByIdRawMongo,
  isMongoAdminUnavailableError,
  listAdminSettingsMongo,
  listAdminTrackableUsersMongo,
  listAdminUsersDirectoryMongo,
  listAuditLogsRawMongo,
  listDeletedAccountLogsRawMongo,
  listEntityAuditLogsRawMongo,
  lookupAdminActorSummariesMongo,
  recordAuditLogMongo,
  upsertAdminSettingsBatchMongo,
  type AdminActorSummary,
} from '../db/mongo/repositories/admin.ts';
import {
  ensureCreatorWalletMongo,
  FinanceConflictError,
  FinanceNotFoundError,
  FinanceValidationError,
  getCreatorWalletsByCreatorIdsMongo,
  isMongoFinanceUnavailableError,
  listAdminTransactionsRawMongo,
  listAdminWithdrawalsRawMongo,
  toWithdrawalApiDto,
  transitionWithdrawalMongo,
} from '../db/mongo/repositories/finance.ts';
import { paiseToInrString } from '../db/mongo/types.ts';
import { getMongoCollection } from '../db/mongo/client.ts';
import { MONGO_COLLECTIONS } from '../db/mongo/collections.ts';
import { isMongoAuthUnavailableError } from '../db/mongo/repositories/auth.ts';
import {
  getAdminContentDetailsMongo,
  isMongoContentUnavailableError,
  listAdminContentsMongo,
  moderateContentAdminMongo,
  type ContentStatus,
} from '../db/mongo/repositories/content.ts';
import { invalidateCatalogCache, invalidateSettingsCache } from '../lib/cache.ts';
import { syncContentEmbedding } from '../lib/embeddings.ts';
import { deleteFirebaseUserSafe } from '../lib/firebase-admin.ts';
import {
  isMailerConfigured,
  sendAccountBlockedEmail,
  sendAccountDeletedEmail,
} from '../lib/mailer.ts';
import { clampCommission, refundCapturedPayment } from '../lib/payments.ts';
import { resolvePublicAvatarUrl } from '../lib/media.ts';
import { slugify } from '../lib/security.ts';
import {
  invalidateUserAuthCache,
  isSuperAdminEmail,
  requireAdmin,
  requireAuth,
  type AuthRequest,
} from '../middleware/auth.ts';

const router = Router();
router.use(requireAuth, requireAdmin);

async function resolveAdminActorsMap(actorIds: Array<number | null | undefined>): Promise<Map<number, AdminActorSummary>> {
  const uniqueIds = Array.from(
    new Set(actorIds.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0))
  );
  if (uniqueIds.length === 0) return new Map();
  return lookupAdminActorSummariesMongo(uniqueIds);
}

function sendAdminBackendUnavailable(res: import('express').Response, label: string) {
  return res.status(503).json({
    error: `${label} is temporarily unavailable. Please retry.`,
    code: 'DB_BACKEND_UNAVAILABLE',
    retryable: true,
  });
}

async function logAudit(
  actorId: number,
  action: string,
  entityType: string,
  entityId: string | number | null,
  details: Record<string, unknown>,
  ipAddress?: string,
  options?: { dedupKey?: string }
) {
  await recordAuditLogMongo({
    actorId,
    action,
    entityType,
    entityId: entityId !== null ? String(entityId) : null,
    details,
    ipAddress: ipAddress || null,
    dedupKey: options?.dedupKey ?? null,
  });
}

// GET /api/admin/overview (Analytics + date-filtered revenue reports)
router.get('/overview', async (req: AuthRequest, res) => {
  try {
    const fromParam = String(req.query.from || '').trim();
    const toParam = String(req.query.to || '').trim();

    const fromDateParsed = fromParam ? new Date(fromParam) : null;
    const validFromDate = fromDateParsed && !Number.isNaN(fromDateParsed.getTime()) ? fromDateParsed : null;
    const toDateParsed = toParam ? new Date(toParam) : null;
    let validToDate: Date | null = null;
    if (toDateParsed && !Number.isNaN(toDateParsed.getTime())) {
      toDateParsed.setHours(23, 59, 59, 999);
      validToDate = toDateParsed;
    }

    const ov = await getAdminOverviewAnalyticsMongo({
      from: validFromDate,
      to: validToDate,
    });
    return res.json({
      metrics: {
        totalUsers: ov.totalUsers,
        activeUsers: ov.activeUsers,
        blockedUsers: ov.blockedUsers,
        deletedAccountsCount: ov.deletedAccounts,
        totalCreators: ov.totalCreators,
        publishedContent: ov.publishedContent,
        freeContent: ov.freeContent,
        paidContent: ov.paidContent,
        pendingApprovals: ov.pendingApprovals,
        openReports: ov.openReports,
        totalPurchases: ov.totalPurchases,
        grossTransactionValue: ov.grossTransactionValue,
        totalPlatformCommission: ov.totalPlatformCommission,
        totalCreatorEarnings: ov.totalCreatorEarnings,
        pendingWithdrawalsCount: ov.pendingWithdrawalsCount,
        pendingWithdrawalsAmount: ov.pendingWithdrawalsAmount,
      },
      mailerConfigured: isMailerConfigured(),
      monthlyRevenue: ov.monthlyRevenue,
      popularCategories: ov.popularCategories,
      topContent: ov.topContent,
      topCreators: ov.topCreators,
    });
  } catch (error) {
    if (isMongoAnalyticsUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Analytics database');
    }
    if (isMongoFinanceUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Finance database');
    }
    console.error('Admin overview error:', error);
    return res.status(500).json({ error: 'Unable to load admin analytics.' });
  }
});

// GET /api/admin/users
router.get('/users', async (req: AuthRequest, res) => {
  try {
    const qParam = typeof req.query.q === 'string' ? req.query.q : undefined;
    const roleParam = typeof req.query.role === 'string' ? req.query.role : undefined;
    const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
    const sortParam = typeof req.query.sort === 'string' ? req.query.sort : undefined;
    const rawLimit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const rawPage = req.query.page !== undefined ? Number(req.query.page) : undefined;
    const limitParam = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
    const pageParam = rawPage !== undefined && Number.isFinite(rawPage) && rawPage > 0 ? rawPage : undefined;

    const { rows: mongoRows } = await listAdminUsersDirectoryMongo({
      q: qParam,
      role: roleParam,
      status: statusParam,
      sort: sortParam,
      page: pageParam,
      limit: limitParam,
    });
    const mongoWalletsMap = await getCreatorWalletsByCreatorIdsMongo(mongoRows.map((u) => u.id));
    return res.json({
      actorIsSuperAdmin: isSuperAdminEmail(req.user!.email),
      mailerConfigured: isMailerConfigured(),
      users: mongoRows.map((u) => {
        const isPrimary = isSuperAdminEmail(u.email);
        const mw = mongoWalletsMap.get(u.id);
        return {
          ...u,
          totalEarningsInr: mw ? paiseToInrString(mw.totalEarningsPaise) : null,
          availableBalanceInr: mw ? paiseToInrString(mw.availableBalancePaise) : null,
          withdrawnAmountInr: mw ? paiseToInrString(mw.withdrawnAmountPaise) : null,
          // Strictly shield Primary Super Admin's private identity details from admin directory
          publicUid: isPrimary ? null : u.publicUid,
          username: isPrimary ? null : u.username,
          state: isPrimary ? null : u.state,
          country: isPrimary ? null : u.country,
          occupationRole: isPrimary ? null : u.occupationRole,
          blockedReason: isPrimary ? null : u.blockedReason,
          blockedUntil: isPrimary ? null : u.blockedUntil,
          blockedAt: isPrimary ? null : u.blockedAt,
          isSuperAdmin: isPrimary,
        };
      }),
    });
  } catch (error) {
    if (isMongoAuthUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Users database');
    }
    if (isMongoFinanceUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Finance database');
    }
    console.error('Admin users error:', error);
    return res.status(500).json({ error: 'Unable to fetch users.' });
  }
});

// GET /api/admin/users/track?q=... (Search & list trackable users — Primary Super Admin strictly shielded)
router.get('/users/track', async (req: AuthRequest, res) => {
  try {
    const rawQ = String(req.query.q || '').trim();
    const cleanQ = rawQ.replace(/^@+/, '').toLowerCase();

    const result = await listAdminTrackableUsersMongo({
      query: cleanQ,
      isSuperAdminEmail,
    });
    return res.json(result);
  } catch (error) {
    console.error('Admin user tracker search error:', error);
    return res.status(500).json({ error: 'Unable to search users.' });
  }
});

// GET /api/admin/users/:identifier/dossier (Full User Digital Dossier — strictly blocks Primary Super Admin)
router.get('/users/:identifier/dossier', async (req: AuthRequest, res) => {
  try {
    const rawId = decodeURIComponent(String(req.params.identifier || '')).trim();
    const cleanId = rawId.replace(/^@+/, '').toLowerCase();
    if (!cleanId) {
      return res.status(400).json({ error: 'User ID, 10-digit UID, or Unique Name is required.' });
    }

    const dossier = await getAdminUserDossierMongo({
      identifier: cleanId,
      isSuperAdminEmail,
    });
    if (dossier.kind === 'not_found') {
      return res.status(404).json({ error: 'No user found matching that Unique ID or 10-digit UID.' });
    }
    if (dossier.kind === 'forbidden_super_admin') {
      return res.status(403).json({
        error:
          'Primary Super Admin details and activity are strictly protected and cannot be viewed or tracked by anyone.',
      });
    }
    const { targetUser, profile, sessionsRows, dailyRows, paymentRows } = dossier;
    const latestSession = sessionsRows[0] || null;
    const nowMs = Date.now();
    const isOnline = Boolean(
      latestSession && nowMs - new Date(latestSession.lastSeenAt).getTime() <= 45_000
    );
    const contentMap = new Map<
      number,
      {
        contentId: number;
        title: string;
        slug: string;
        contentType: string;
        isFree: boolean;
        priceInr: string;
        viewsCount: number;
        totalDurationSeconds: number;
        firstViewedAt: Date;
        lastViewedAt: Date;
      }
    >();
    for (const s of sessionsRows) {
      if (!s.contentId) continue;
      const existing = contentMap.get(s.contentId);
      if (!existing) {
        contentMap.set(s.contentId, {
          contentId: s.contentId,
          title: s.contentTitle || s.pageTitle || `Content #${s.contentId}`,
          slug: s.contentSlug || String(s.contentId),
          contentType: s.contentType || 'Publication',
          isFree: Boolean(s.contentIsFree),
          priceInr: String(s.contentPriceInr || '0.00'),
          viewsCount: 1,
          totalDurationSeconds: Number(s.durationSeconds || 0),
          firstViewedAt: s.startedAt,
          lastViewedAt: s.lastSeenAt,
        });
      } else {
        existing.viewsCount += 1;
        existing.totalDurationSeconds += Number(s.durationSeconds || 0);
        if (new Date(s.startedAt) < new Date(existing.firstViewedAt)) {
          existing.firstViewedAt = s.startedAt;
        }
        if (new Date(s.lastSeenAt) > new Date(existing.lastViewedAt)) {
          existing.lastViewedAt = s.lastSeenAt;
        }
      }
    }
    const contentHistory = Array.from(contentMap.values()).sort(
      (a, b) => new Date(b.lastViewedAt).getTime() - new Date(a.lastViewedAt).getTime()
    );
    const totalContentReadSeconds = contentHistory.reduce(
      (sum, c) => sum + c.totalDurationSeconds,
      0
    );
    const capturedPayments = paymentRows.filter((p) => p.status === 'captured');
    const totalSpentInr = capturedPayments.reduce((sum, p) => sum + Number(p.amountInr || 0), 0);
    const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const yearMap = new Map<number, { year: number; days: number; totalSeconds: number; pageViews: number }>();
    const monthMap = new Map<string, { year: number; month: number; label: string; days: number; totalSeconds: number; pageViews: number }>();
    const dailyLogs = dailyRows.map((d) => {
      const yEntry = yearMap.get(d.visitYear) || { year: d.visitYear, days: 0, totalSeconds: 0, pageViews: 0 };
      yEntry.days += 1;
      yEntry.totalSeconds += Number(d.totalSeconds || 0);
      yEntry.pageViews += Number(d.pageViews || 0);
      yearMap.set(d.visitYear, yEntry);
      const mKey = `${d.visitYear}-${String(d.visitMonth).padStart(2, '0')}`;
      const mEntry = monthMap.get(mKey) || {
        year: d.visitYear,
        month: d.visitMonth,
        label: `${MONTH_NAMES[(d.visitMonth - 1) % 12] || d.visitMonth} ${d.visitYear}`,
        days: 0,
        totalSeconds: 0,
        pageViews: 0,
      };
      mEntry.days += 1;
      mEntry.totalSeconds += Number(d.totalSeconds || 0);
      mEntry.pageViews += Number(d.pageViews || 0);
      monthMap.set(mKey, mEntry);
      const dt = new Date(`${d.visitDate}T00:00:00Z`);
      const dayOfWeek = Number.isNaN(dt.getTime()) ? '' : DAY_NAMES[dt.getUTCDay()];
      return {
        visitDate: d.visitDate,
        visitYear: d.visitYear,
        visitMonth: d.visitMonth,
        visitDay: d.visitDay,
        dayOfWeek,
        pageViews: Number(d.pageViews || 0),
        totalSeconds: Number(d.totalSeconds || 0),
        firstSeenAt: d.firstSeenAt,
        lastSeenAt: d.lastSeenAt,
      };
    });
    const totalWebsiteSeconds = dailyLogs.reduce((sum, d) => sum + d.totalSeconds, 0);
    const byYear = Array.from(yearMap.values()).sort((a, b) => b.year - a.year);
    const byMonth = Array.from(monthMap.values()).sort((a, b) =>
      b.year !== a.year ? b.year - a.year : b.month - a.month
    );
    return res.json({
      user: {
        id: targetUser.id,
        publicUid: targetUser.publicUid,
        username: targetUser.username,
        name: targetUser.name,
        email: targetUser.email,
        role: targetUser.role,
        status: targetUser.status,
        blockedReason: targetUser.blockedReason,
        blockedUntil: targetUser.blockedUntil,
        blockedAt: targetUser.blockedAt,
        emailVerified: targetUser.emailVerified,
        avatarUrl: resolvePublicAvatarUrl(targetUser.id, targetUser.avatarUrl),
        bio: targetUser.bio,
        createdAt: targetUser.createdAt,
      },
      profile,
      liveStatus: {
        isOnline,
        lastSeenAt: latestSession?.lastSeenAt || null,
        currentSession: latestSession
          ? {
              id: latestSession.id,
              pagePath: latestSession.pagePath,
              pageTitle: latestSession.pageTitle || latestSession.contentTitle || latestSession.pagePath,
              contentId: latestSession.contentId,
              contentSlug: latestSession.contentSlug,
              durationSeconds: Number(latestSession.durationSeconds || 0),
              startedAt: latestSession.startedAt,
              lastSeenAt: latestSession.lastSeenAt,
            }
          : null,
      },
      summary: {
        totalSpentInr: Number(totalSpentInr.toFixed(2)),
        successfulPaymentsCount: capturedPayments.length,
        totalContentsViewed: contentHistory.length,
        totalContentReadSeconds,
        totalWebsiteSeconds,
        totalVisitDays: dailyLogs.length,
        firstVisitDate: dailyLogs.length ? dailyLogs[dailyLogs.length - 1].visitDate : null,
        lastVisitDate: dailyLogs.length ? dailyLogs[0].visitDate : null,
      },
      contentHistory,
      spending: {
        totalSpentInr: Number(totalSpentInr.toFixed(2)),
        payments: paymentRows,
      },
      visits: {
        totalVisitDays: dailyLogs.length,
        totalWebsiteSeconds,
        byYear,
        byMonth,
        dailyLogs,
      },
      recentSessions: sessionsRows.slice(0, 30),
    });
  } catch (error) {
    console.error('Admin user dossier error:', error);
    return res.status(500).json({ error: 'Unable to load user tracking dossier.' });
  }
});

// PATCH /api/admin/users/:id (Role change, timed block/suspend with reason, unblock, creator settings)
router.patch('/users/:id', async (req: AuthRequest, res) => {
  try {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Invalid user ID.' });
    }

    const targetUser = await getAdminUserByIdMongo(targetId);
    if (!targetUser) return res.status(404).json({ error: 'User not found.' });

    const actorIsSuperAdmin = isSuperAdminEmail(req.user!.email);
    const targetIsSuperAdmin = isSuperAdminEmail(targetUser.email);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    let blockEmailResult: { sent: boolean; note: string } | null = null;

    if (req.body?.status && ['active', 'suspended', 'blocked'].includes(req.body.status)) {
      const nextStatus = req.body.status as 'active' | 'suspended' | 'blocked';
      if (targetIsSuperAdmin && nextStatus !== 'active') {
        return res.status(403).json({
          error: 'Primary Super Admin cannot be suspended or blocked.',
        });
      }
      if (targetId === req.user!.id && nextStatus !== 'active') {
        return res.status(400).json({ error: 'You cannot suspend or block your own admin account.' });
      }
      if (targetUser.role === 'admin' && !actorIsSuperAdmin) {
        return res.status(403).json({
          error: 'Only the Primary Super Admin can suspend or block another Administrator.',
        });
      }

      updates.status = nextStatus;

      if (nextStatus === 'active') {
        updates.blockedReason = null;
        updates.blockedUntil = null;
        updates.blockedAt = null;
        updates.blockedBy = null;
      } else {
        const reason = String(req.body?.blockedReason || req.body?.reason || '').trim().slice(0, 1000);
        if (reason.length < 3) {
          return res.status(400).json({
            error: 'Please provide a clear reason (at least 3 characters) that will be shown to the user.',
          });
        }

        let blockedUntilDate: Date | null = null;
        const isPermanent = Boolean(req.body?.permanent);

        if (!isPermanent) {
          if (req.body?.blockedUntil) {
            const parsed = new Date(String(req.body.blockedUntil));
            if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
              return res.status(400).json({
                error: 'Custom unblock date & time must be in the future.',
              });
            }
            blockedUntilDate = parsed;
          } else if (req.body?.durationHours !== undefined && req.body?.durationHours !== null && req.body?.durationHours !== '') {
            const hrs = Number(req.body.durationHours);
            if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 87600) {
              return res.status(400).json({
                error: 'Block duration must be between 1 hour and 10 years, or select Permanent.',
              });
            }
            blockedUntilDate = new Date(Date.now() + hrs * 60 * 60 * 1000);
          }
        }

        updates.blockedReason = reason;
        updates.blockedUntil = blockedUntilDate;
        updates.blockedAt = new Date();
        updates.blockedBy = req.user!.id;

        if (req.body?.sendEmail !== false) {
          const mailRes = await sendAccountBlockedEmail({
            toEmail: targetUser.email,
            userName: targetUser.name,
            status: nextStatus,
            reason,
            blockedUntil: blockedUntilDate,
          });
          blockEmailResult = { sent: mailRes.sent, note: mailRes.note };
        }
      }
    }

    if (req.body?.role && ['user', 'creator', 'admin'].includes(req.body.role)) {
      const requestedRole = req.body.role as string;
      if (targetIsSuperAdmin && requestedRole !== 'admin') {
        return res.status(403).json({
          error: 'Primary Super Admin role is locked and cannot be removed or downgraded.',
        });
      }
      const touchesAdminPrivilege = requestedRole === 'admin' || targetUser.role === 'admin';
      if (touchesAdminPrivilege && !actorIsSuperAdmin) {
        return res.status(403).json({
          error: 'Only the Primary Super Admin can grant or revoke Administrator access.',
        });
      }
      updates.role = requestedRole;
    }

    let customCommissionRateBps: number | null = null;
    let updateCustomCommission = false;
    if (req.body?.customCommissionRate !== undefined) {
      updateCustomCommission = true;
      if (req.body.customCommissionRate === null || req.body.customCommissionRate === '') {
        customCommissionRateBps = null;
      } else {
        const rate = Number(req.body.customCommissionRate);
        if (Number.isNaN(rate) || rate < 5 || rate > 20) {
          return res
            .status(400)
            .json({ error: 'Creator commission rate must be between 5% and 20%.' });
        }
        customCommissionRateBps = Math.round(clampCommission(rate) * 100);
      }
    }
    const updateVerified = req.body?.verified !== undefined;

    const roleVal = updates.role as 'user' | 'creator' | 'admin' | undefined;
    const statusVal = updates.status as 'active' | 'suspended' | 'blocked' | undefined;
    const updatedUser = await applyAdminUserUpdateMongo({
      targetId,
      updates: {
        ...(statusVal ? { status: statusVal } : {}),
        ...(roleVal ? { role: roleVal } : {}),
        ...(updates.blockedReason !== undefined
          ? { blockedReason: updates.blockedReason as string | null }
          : {}),
        ...(updates.blockedUntil !== undefined
          ? { blockedUntil: updates.blockedUntil as Date | null }
          : {}),
        ...(updates.blockedAt !== undefined
          ? { blockedAt: updates.blockedAt as Date | null }
          : {}),
        ...(updates.blockedBy !== undefined
          ? { blockedBy: updates.blockedBy as number | null }
          : {}),
      },
      ensureCreatorProfile: req.body?.role === 'creator' || req.body?.role === 'admin',
      customCommissionRateBps,
      updateCustomCommission,
      verified: Boolean(req.body?.verified),
      updateVerified,
    });
    if (!updatedUser) return res.status(404).json({ error: 'User not found.' });
    invalidateUserAuthCache(targetId, targetUser.email);
    if (req.body?.role === 'creator' || req.body?.role === 'admin') {
      await ensureCreatorWalletMongo(targetId);
    }

    await logAudit(
      req.user!.id,
      req.body?.status === 'blocked' || req.body?.status === 'suspended'
        ? `user_${req.body.status}`
        : req.body?.status === 'active'
        ? 'user_unblocked'
        : req.body?.role && req.body.role !== targetUser.role
        ? 'user_role_changed'
        : 'update_user',
      'user',
      targetId,
      {
        targetName: targetUser.name,
        targetEmail: targetUser.email,
        targetPublicUid: targetUser.publicUid,
        targetUsername: targetUser.username,
        previousStatus: targetUser.status,
        status: updatedUser.status,
        previousRole: targetUser.role,
        role: updatedUser.role,
        blockedReason: updatedUser.blockedReason,
        blockedUntil: updatedUser.blockedUntil,
        permanent:
          (updatedUser.status === 'blocked' || updatedUser.status === 'suspended') &&
          !updatedUser.blockedUntil,
        customCommissionRate: req.body?.customCommissionRate,
        verified: req.body?.verified,
        emailSent: blockEmailResult?.sent ?? false,
        emailNote: blockEmailResult?.note ?? null,
      },
      req.ip
    );

    return res.json({
      user: updatedUser,
      emailSent: blockEmailResult?.sent ?? false,
      emailNote: blockEmailResult?.note ?? null,
      message:
        updatedUser.status === 'active'
          ? 'User account updated and active.'
          : `Account ${updatedUser.status}. The user will see your reason when signing in.`,
    });
  } catch (error) {
    console.error('Admin patch user error:', error);
    return res.status(500).json({ error: 'Unable to update user.' });
  }
});

// DELETE /api/admin/users/:id (Permanent DB + Firebase wipe & Gmail reason notification)
router.delete('/users/:id', async (req: AuthRequest, res) => {
  try {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Invalid user ID.' });
    }

    const reason = String(req.body?.reason || '').trim().slice(0, 1000);
    if (reason.length < 5) {
      return res.status(400).json({
        error: 'A clear deletion reason (at least 5 characters) is mandatory and will be emailed to the user.',
      });
    }

    const targetUser = await getAdminUserByIdMongo(targetId);
    if (!targetUser) return res.status(404).json({ error: 'User not found.' });

    const actorIsSuperAdmin = isSuperAdminEmail(req.user!.email);
    const targetIsSuperAdmin = isSuperAdminEmail(targetUser.email);

    if (targetIsSuperAdmin) {
      return res.status(403).json({
        error: 'Primary Super Admin account is permanently locked and cannot be deleted.',
      });
    }
    if (targetId === req.user!.id) {
      return res.status(400).json({ error: 'You cannot permanently delete your own active admin account.' });
    }
    if (targetUser.role === 'admin' && !actorIsSuperAdmin) {
      return res.status(403).json({
        error: 'Only the Primary Super Admin can delete another Administrator account.',
      });
    }

    const deletedAt = new Date();

    // 1. Dispatch deletion reason to user's Gmail/email via configured SMTP
    const mailResult = await sendAccountDeletedEmail({
      toEmail: targetUser.email,
      userName: targetUser.name,
      publicUid: targetUser.publicUid,
      reason,
      deletedAt,
    });

    const deleted = await deleteAdminUserWithCascadesMongo({
      targetId,
      reason,
      deletedBy: req.user!.id,
      emailSent: mailResult.sent,
      emailStatusNote: mailResult.note,
      deletedAt,
    });
    if (!deleted) return res.status(404).json({ error: 'User not found.' });
    invalidateUserAuthCache(targetId, targetUser.email);

    // 4. Also remove Firebase Auth identity if account used Google Sign-In
    if (targetUser.uid && !targetUser.uid.startsWith('local-')) {
      await deleteFirebaseUserSafe(targetUser.uid)
        .then((res) => {
          if (!res.deleted && res.skippedReason) {
            console.warn('Firebase Auth deleteUser skipped:', res.skippedReason);
          }
        })
        .catch((err) => {
          console.warn('Firebase Auth deleteUser skipped/failed:', (err as Error).message);
        });
    }

    await logAudit(
      req.user!.id,
      'delete_user_permanent',
      'user',
      targetId,
      {
        targetName: targetUser.name,
        email: targetUser.email,
        publicUid: targetUser.publicUid,
        targetUsername: targetUser.username,
        targetRole: targetUser.role,
        reason,
        emailSent: mailResult.sent,
        emailNote: mailResult.note,
      },
      req.ip
    );
    invalidateCatalogCache();

    return res.json({
      deleted: true,
      emailSent: mailResult.sent,
      emailConfigured: mailResult.configured,
      emailNote: mailResult.note,
      message: mailResult.sent
        ? `Account (${targetUser.email}) permanently erased from database and deletion reason sent to their Gmail.`
        : `Account (${targetUser.email}) permanently erased from database. (${mailResult.note})`,
    });
  } catch (error) {
    console.error('Admin delete user error:', error);
    return res.status(500).json({ error: 'Unable to permanently delete user account.' });
  }
});

// GET /api/admin/deleted-accounts (Permanent account deletion audit ledger)
router.get('/deleted-accounts', async (_req, res) => {
  try {
    const docs = await listDeletedAccountLogsRawMongo(200);
    const actors = await resolveAdminActorsMap(docs.map((d) => d.deletedBy));
    const logs = docs.map((d) => {
      const actor = d.deletedBy ? actors.get(d.deletedBy) : undefined;
      return {
        id: d.id,
        deletedUserEmail: d.deletedUserEmail,
        deletedUserName: d.deletedUserName,
        deletedPublicUid: d.deletedPublicUid,
        deletedUsername: d.deletedUsername,
        deletedRole: d.deletedRole,
        reason: d.reason,
        emailSent: d.emailSent,
        emailStatusNote: d.emailStatusNote,
        deletedAt: d.deletedAt,
        actorName: actor?.name ?? null,
        actorEmail: actor?.email ?? null,
      };
    });
    return res.json({
      mailerConfigured: isMailerConfigured(),
      logs,
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Deleted accounts audit service');
    }
    console.error('Deleted accounts log error:', error);
    return res.status(500).json({ error: 'Unable to load deleted account records.' });
  }
});

// GET /api/admin/contents
router.get('/contents', async (req, res) => {
  try {
    const statusFilter = String(req.query.status || '').trim();
    const rows = await listAdminContentsMongo(statusFilter);
    return res.json({ contents: rows });
  } catch (error) {
    if (isMongoContentUnavailableError(error)) {
      return res.status(503).json({ error: 'Content moderation service temporarily unavailable.', retryable: true });
    }
    console.error('Admin contents error:', error);
    return res.status(500).json({ error: 'Unable to fetch content list.' });
  }
});

// GET /api/admin/contents/:id/details (Inspect content files, scan status & legal copyright declarations)
router.get('/contents/:id/details', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid content ID.' });
    }
    const details = await getAdminContentDetailsMongo(id);
    if (!details) return res.status(404).json({ error: 'Content not found.' });
    return res.json(details);
  } catch (error) {
    if (isMongoContentUnavailableError(error)) {
      return res.status(503).json({ error: 'Content moderation service temporarily unavailable.', retryable: true });
    }
    console.error('Admin content details error:', error);
    return res.status(500).json({ error: 'Unable to inspect content details.' });
  }
});

// PATCH /api/admin/contents/:id (Approve, reject, remove, feature, custom commission)
router.patch('/contents/:id', async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid content ID.' });
    }
    const statusAction = req.body?.status;
    const validStatus =
      statusAction &&
      ['approved', 'rejected', 'changes_requested', 'removed', 'pending', 'draft'].includes(statusAction)
        ? (statusAction as ContentStatus)
        : undefined;
    const rawRate = req.body?.customCommissionRate;
    const parsedRate =
      rawRate === undefined
        ? undefined
        : rawRate === null || rawRate === ''
        ? null
        : Number(rawRate);
    const updated = await moderateContentAdminMongo({
      contentId: id,
      reviewerId: req.user!.id,
      status: validStatus,
      feedback: String(req.body?.feedback || req.body?.rejectionReason || ''),
      correctionInstructions:
        typeof req.body?.correctionInstructions === 'string'
          ? req.body.correctionInstructions.trim() || null
          : null,
      isFeatured: req.body?.isFeatured !== undefined ? Boolean(req.body.isFeatured) : undefined,
      customCommissionRate: parsedRate,
      ipAddress: req.ip || null,
    });
    invalidateCatalogCache();
    syncContentEmbedding(updated.id).catch(() => {});
    return res.json({ content: updated, message: 'Content status updated.' });
  } catch (error) {
    const httpStatus = (error as { httpStatus?: number })?.httpStatus;
    if (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500) {
      return res.status(httpStatus).json({ error: (error as Error).message });
    }
    if (isMongoContentUnavailableError(error)) {
      return res.status(503).json({ error: 'Content moderation service temporarily unavailable.', retryable: true });
    }
    console.error('Admin patch content error:', error);
    return res.status(500).json({ error: 'Unable to update content item.' });
  }
});

// Category & Subject Management
router.post('/categories', async (req: AuthRequest, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    const isFeatured = req.body?.isFeatured !== false;
    if (name.length < 2) return res.status(400).json({ error: 'Category name is required.' });

    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, '')
      .replace(/\s+/g, '-');

    const created = await createCategoryMongo({ name, slug, description, isFeatured });
    await logAudit(req.user!.id, 'create_category', 'category', created.id, { name }, req.ip);
    invalidateCatalogCache();
    return res.status(201).json({ category: created });
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({
        error: 'Catalog service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    const status = (error as { httpStatus?: number })?.httpStatus;
    if (status && status >= 400 && status < 500) {
      return res.status(status).json({ error: (error as Error).message });
    }
    console.error('Create category error:', error);
    return res.status(500).json({ error: 'Unable to create category (name may already exist).' });
  }
});

router.delete('/categories/:id', async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid category ID.' });
    }
    await deleteCategoryWithCascadesMongo(id);
    await logAudit(
      req.user!.id,
      'delete_category',
      'category',
      id,
      { name: `Category #${id}` },
      req.ip
    );
    invalidateCatalogCache();
    return res.json({ deleted: true });
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({
        error: 'Catalog service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    const status = (error as { httpStatus?: number })?.httpStatus;
    if (status && status >= 400 && status < 500) {
      return res.status(status).json({ error: (error as Error).message });
    }
    console.error('Delete category error:', error);
    return res.status(500).json({ error: 'Unable to delete category.' });
  }
});

router.post('/subjects', async (req: AuthRequest, res) => {
  try {
    const categoryId = Number(req.body?.categoryId);
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    if (!categoryId || name.length < 2) {
      return res.status(400).json({ error: 'Category and subject name are required.' });
    }
    const created = await createSubjectMongo({
      categoryId,
      name,
      slug: slugify(name),
      description,
    });
    await logAudit(req.user!.id, 'create_subject', 'subject', created.id, { name, categoryId }, req.ip);
    invalidateCatalogCache();
    return res.status(201).json({ subject: created });
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({
        error: 'Catalog service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    const status = (error as { httpStatus?: number })?.httpStatus;
    if (status && status >= 400 && status < 500) {
      return res.status(status).json({ error: (error as Error).message });
    }
    console.error('Create subject error:', error);
    return res.status(500).json({ error: 'Unable to create subject.' });
  }
});

router.delete('/subjects/:id', async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid subject ID.' });
    }
    await deleteSubjectWithCascadesMongo(id);
    await logAudit(
      req.user!.id,
      'delete_subject',
      'subject',
      id,
      { name: `Subject #${id}` },
      req.ip
    );
    invalidateCatalogCache();
    return res.json({ deleted: true });
  } catch (error) {
    if (isMongoCatalogUnavailableError(error)) {
      return res.status(503).json({
        error: 'Catalog service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    const status = (error as { httpStatus?: number })?.httpStatus;
    if (status && status >= 400 && status < 500) {
      return res.status(status).json({ error: (error as Error).message });
    }
    console.error('Delete subject error:', error);
    return res.status(500).json({ error: 'Unable to delete subject.' });
  }
});

// GET /api/admin/transactions
router.get('/transactions', async (_req, res) => {
  try {
    const { payments: payDocs, commissions: commDocs } = await listAdminTransactionsRawMongo();
    const buyerIds = [...new Set(payDocs.map((p) => p.userId))];
    const contentIds = [...new Set(payDocs.map((p) => p.contentId))];
    const commByPaymentId = new Map(commDocs.map((c) => [c.paymentId, c]));

    const buyerMap = await resolveAdminActorsMap(buyerIds);
    const contentTitleMap = new Map<number, string>();
    if (contentIds.length > 0) {
      const cDocs = await getMongoCollection<{ id: number; title: string }>(
        MONGO_COLLECTIONS.contents
      )
        .find({ id: { $in: contentIds } }, { projection: { _id: 0, id: 1, title: 1 } })
        .toArray();
      for (const c of cDocs) contentTitleMap.set(c.id, c.title);
    }

    const paymentRows = payDocs.map((p) => {
      const buyer = buyerMap.get(p.userId);
      const comm = commByPaymentId.get(p.id);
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
        buyerName: buyer?.name || `User #${p.userId}`,
        buyerEmail: buyer?.email || '',
        contentTitle: contentTitleMap.get(p.contentId) || `Content #${p.contentId}`,
        commissionRate: comm ? (comm.commissionRateBps / 100).toFixed(2) : null,
        commissionSource: comm?.commissionSource ?? null,
        platformCommissionInr: comm ? paiseToInrString(comm.platformCommissionPaise) : null,
        creatorEarningsInr: comm ? paiseToInrString(comm.creatorEarningsPaise) : null,
        commissionStatus: comm?.status ?? null,
        refundShortfall: (p.metadata?.refundShortfall as Record<string, unknown> | undefined) ?? null,
      };
    });

    return res.json({ payments: paymentRows });
  } catch (error) {
    if (isMongoFinanceUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Finance database');
    }
    console.error('Admin transactions error:', error);
    return res.status(500).json({ error: 'Unable to load payment transactions.' });
  }
});

// POST /api/admin/payments/:id/refund
router.post('/payments/:id/refund', async (req: AuthRequest, res) => {
  try {
    const paymentId = Number(req.params.id);
    const reason = String(req.body?.reason || 'Refund approved by administrator').trim();
    const result = await refundCapturedPayment(paymentId, reason, {
      source: 'admin',
      requestedBy: req.user!.id,
    });
    await logAudit(
      req.user!.id,
      'refund_payment',
      'payment',
      paymentId,
      { reason },
      req.ip,
      { dedupKey: `refund:${paymentId}:admin_audit` }
    );
    return res.json({ ...result, message: 'Refund processed and commission/earnings reversed.' });
  } catch (error: unknown) {
    if (isMongoFinanceUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Finance database');
    }
    if (error instanceof FinanceConflictError) {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    if (error instanceof FinanceNotFoundError) {
      return res.status(404).json({ error: error.message, code: error.code });
    }
    const msg = error instanceof Error ? error.message : 'Refund failed.';
    return res.status(400).json({ error: msg });
  }
});

// GET /api/admin/withdrawals
router.get('/withdrawals', async (_req, res) => {
  try {
    const docs = await listAdminWithdrawalsRawMongo();
    const creatorMap = await resolveAdminActorsMap(docs.map((w) => w.creatorId));
    const rows = docs.map((w) => {
      const c = creatorMap.get(w.creatorId);
      return {
        id: w.id,
        creatorId: w.creatorId,
        creatorName: c?.name || `Creator #${w.creatorId}`,
        creatorEmail: c?.email || '',
        amountInr: paiseToInrString(w.amountPaise),
        payoutMethod: w.payoutMethod,
        payoutDetails: w.payoutDetails,
        status: w.status,
        adminNote: w.adminNote,
        payoutReference: w.payoutReference,
        reviewedAt: w.reviewedAt,
        paidAt: w.paidAt,
        createdAt: w.createdAt,
      };
    });
    return res.json({ withdrawals: rows });
  } catch (error) {
    if (isMongoFinanceUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Finance database');
    }
    console.error('Admin withdrawals error:', error);
    return res.status(500).json({ error: 'Unable to load withdrawal requests.' });
  }
});

// PATCH /api/admin/withdrawals/:id (approve | reject | paid — never auto-paid!)
router.patch('/withdrawals/:id', async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    const action = String(req.body?.action || '').trim(); // 'approve' | 'reject' | 'paid'
    const adminNote = String(req.body?.adminNote || '').trim();
    const payoutReference = String(req.body?.payoutReference || '').trim();

    if (!['approve', 'reject', 'paid'].includes(action)) {
      return res.status(400).json({ error: 'Invalid withdrawal action.' });
    }
    if (action === 'paid' && payoutReference.length < 4) {
      return res.status(400).json({
        error: 'A confirmed UTR / Bank Payout Reference ID is required before marking a withdrawal as Paid.',
      });
    }

    const result = await transitionWithdrawalMongo({
      withdrawalId: id,
      action: action as 'approve' | 'reject' | 'paid',
      adminId: req.user!.id,
      adminNote: adminNote || null,
      payoutReference: payoutReference || null,
      communityAligned: true,
      adminAligned: true,
    });
    const dto = toWithdrawalApiDto(result.withdrawal);
    return res.json({
      withdrawal: dto,
      message: `Withdrawal updated to ${dto.status}.`,
      ...(result.sideEffectsPending ? { sideEffectsPending: true } : {}),
    });
  } catch (error: unknown) {
    if (isMongoFinanceUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Finance database');
    }
    if (error instanceof FinanceConflictError) {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    if (error instanceof FinanceNotFoundError) {
      return res.status(404).json({ error: error.message, code: error.code });
    }
    if (error instanceof FinanceValidationError) {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    const msg = error instanceof Error ? error.message : 'Unable to update withdrawal.';
    return res.status(400).json({ error: msg });
  }
});

// GET /api/admin/reports
router.get('/reports', async (_req, res) => {
  try {
    const rawReports = await listAdminReportsRawMongo();
    if (rawReports.length === 0) return res.json({ reports: [] });
    const userIds = Array.from(new Set(rawReports.map((r) => r.reporterId)));
    const contentIds = Array.from(new Set(rawReports.map((r) => r.contentId)));

    const userMap = new Map<number, { name: string; email: string }>();
    const uCol = getMongoCollection<{ id: number; name: string; email: string }>(
      MONGO_COLLECTIONS.users
    );
    const uDocs = await uCol
      .find({ id: { $in: userIds } }, { projection: { _id: 0, id: 1, name: 1, email: 1 } })
      .toArray();
    for (const d of uDocs) userMap.set(d.id, { name: d.name, email: d.email });

    const contentMap = new Map<
      number,
      { id: number; title: string; slug: string; status: string }
    >();
    const cCol = getMongoCollection<{ id: number; title: string; slug: string; status: string }>(
      MONGO_COLLECTIONS.contents
    );
    const cDocs = await cCol
      .find(
        { id: { $in: contentIds } },
        { projection: { _id: 0, id: 1, title: 1, slug: 1, status: 1 } }
      )
      .toArray();
    for (const d of cDocs) contentMap.set(d.id, d);

    const hydrated = rawReports
      .map((r) => {
        const u = userMap.get(r.reporterId);
        const c = contentMap.get(r.contentId);
        if (!u || !c) return null;
        return {
          id: r.id,
          reportType: r.reportType,
          reason: r.reason,
          details: r.details,
          copyrightProof: r.copyrightProof,
          status: r.status,
          resolutionNote: r.resolutionNote,
          createdAt: r.createdAt,
          reporterName: u.name,
          reporterEmail: u.email,
          contentId: c.id,
          contentTitle: c.title,
          contentSlug: c.slug,
          contentStatus: c.status,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return res.json({ reports: hydrated });
  } catch (error) {
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Admin reports error:', error);
    return res.status(500).json({ error: 'Unable to load reports.' });
  }
});

// PATCH /api/admin/reports/:id
router.patch('/reports/:id', async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    const status = (
      ['open', 'reviewing', 'resolved', 'dismissed'].includes(req.body?.status)
        ? String(req.body.status)
        : 'resolved'
    ) as 'open' | 'reviewing' | 'resolved' | 'dismissed';
    const resolutionNote = String(req.body?.resolutionNote || '').trim();
    const removeContent = Boolean(req.body?.removeContent);

    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid report ID.' });
    }
    const { report: updated } = await resolveAdminReportMongo({
      reportId: id,
      status,
      resolutionNote: resolutionNote || null,
      reviewedBy: req.user!.id,
      removeContent,
      contentAligned: true,
    });
    await logAudit(
      req.user!.id,
      'resolve_report',
      'report',
      id,
      { status, removeContent, resolutionNote, contentId: updated.contentId, reportType: updated.reportType },
      req.ip
    );
    if (removeContent) invalidateCatalogCache();
    return res.json({ report: updated, message: 'Report updated.' });
  } catch (error) {
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    const status = (error as { httpStatus?: number })?.httpStatus;
    if (status && status >= 400 && status < 500) {
      return res.status(status).json({ error: (error as Error).message });
    }
    console.error('Resolve report error:', error);
    return res.status(500).json({ error: 'Unable to update report.' });
  }
});

// POST /api/admin/notifications/broadcast
router.post('/notifications/broadcast', async (req: AuthRequest, res) => {
  try {
    const audience = String(req.body?.audience || 'all'); // 'all' | 'creators' | 'user'
    const targetUserId = req.body?.userId ? Number(req.body.userId) : null;
    const title = String(req.body?.title || '').trim();
    const message = String(req.body?.message || '').trim();

    if (title.length < 3 || message.length < 5) {
      return res.status(400).json({ error: 'Notification title and message are required.' });
    }

    let recipients: { id: number }[] = [];
    if (audience === 'user' && targetUserId) {
      recipients = [{ id: targetUserId }];
    } else {
      const uCol = getMongoCollection<{ id: number; role: string }>(MONGO_COLLECTIONS.users);
      const filter = audience === 'creators' ? { role: 'creator' } : {};
      const docs = await uCol.find(filter, { projection: { _id: 0, id: 1 } }).toArray();
      recipients = docs.map((d) => ({ id: d.id }));
    }

    const { sentCount } = await broadcastNotificationsMongo({
      recipientIds: recipients.map((r) => r.id),
      title,
      message,
    });
    await logAudit(
      req.user!.id,
      'broadcast_notification',
      'notification',
      null,
      { audience, recipientCount: sentCount, title },
      req.ip
    );
    return res.json({ sentCount, message: `Notification sent to ${sentCount} account(s).` });
  } catch (error) {
    if (isMongoCommunityUnavailableError(error)) {
      return res.status(503).json({
        error: 'Community service is temporarily unavailable. Please retry.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    console.error('Broadcast notification error:', error);
    return res.status(500).json({ error: 'Unable to send notification.' });
  }
});

// GET & PUT /api/admin/settings
router.get('/settings', async (_req, res) => {
  try {
    const rows = await listAdminSettingsMongo();
    const map: Record<string, string> = {};
    for (const r of rows) map[r.key] = r.value;
    return res.json({
      settings: map,
      rows,
      mailerConfigured: isMailerConfigured(),
      smtpHost: process.env.SMTP_HOST?.trim() || 'smtp.gmail.com',
      smtpUser: process.env.SMTP_USER?.trim() || null,
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Platform settings service');
    }
    console.error('Get admin settings error:', error);
    return res.status(500).json({ error: 'Unable to load settings.' });
  }
});

router.put('/settings', async (req: AuthRequest, res) => {
  try {
    const updates = req.body?.settings as Record<string, string | number | boolean> | undefined;
    if (!updates || typeof updates !== 'object') {
      return res.status(400).json({ error: 'Settings object is required.' });
    }

    if (updates.default_commission_rate !== undefined) {
      const rate = Number(updates.default_commission_rate);
      if (Number.isNaN(rate) || rate < 5 || rate > 20) {
        return res
          .status(400)
          .json({ error: 'Platform commission percentage must be strictly between 5% and 20%.' });
      }
      updates.default_commission_rate = clampCommission(rate).toString();
    }

    if (updates.min_withdrawal_inr !== undefined) {
      const minW = Number(updates.min_withdrawal_inr);
      if (Number.isNaN(minW) || minW < 10) {
        return res.status(400).json({ error: 'Minimum withdrawal must be at least ₹10.' });
      }
      updates.min_withdrawal_inr = String(minW);
    }

    await upsertAdminSettingsBatchMongo(updates, req.user!.id);

    await logAudit(req.user!.id, 'update_settings', 'admin_settings', null, updates, req.ip);
    invalidateSettingsCache();
    invalidateCatalogCache();
    return res.json({ message: 'Platform settings saved.' });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Platform settings service');
    }
    console.error('Update admin settings error:', error);
    return res.status(500).json({ error: 'Unable to save settings.' });
  }
});

function classifyAdminHistoryCategory(action: string, entityType: string): string {
  if (action === 'user_blocked' || action === 'user_suspended' || action === 'user_unblocked') {
    return 'blocks';
  }
  if (action === 'delete_user_permanent') return 'deletions';
  if (action === 'user_role_changed' || action === 'update_user') return 'users';
  if (
    action === 'moderate_content' ||
    action === 'resolve_report' ||
    action.includes('category') ||
    action.includes('subject') ||
    entityType === 'content' ||
    entityType === 'report'
  ) {
    return 'content';
  }
  if (action.startsWith('withdrawal_') || action === 'refund_payment') return 'finance';
  if (action === 'broadcast_notification' || action === 'update_settings') return 'system';
  return 'other';
}

function summarizeAdminHistoryEntry(row: {
  action: string;
  entityType: string;
  entityId: string | null;
  details: Record<string, unknown> | null;
}) {
  const d = row.details || {};
  const targetLabel =
    String(d.targetName || d.contentTitle || d.name || d.email || d.targetEmail || '').trim() ||
    (row.entityId ? `${row.entityType} #${row.entityId}` : row.entityType);

  switch (row.action) {
    case 'user_blocked':
      return {
        label: 'Blocked Account',
        summary: `${targetLabel} blocked${d.blockedUntil ? ` until ${new Date(String(d.blockedUntil)).toLocaleString('en-IN')}` : ' permanently'}${d.blockedReason ? ` — "${String(d.blockedReason).slice(0, 90)}"` : ''}`,
      };
    case 'user_suspended':
      return {
        label: 'Suspended Account',
        summary: `${targetLabel} suspended${d.blockedUntil ? ` until ${new Date(String(d.blockedUntil)).toLocaleString('en-IN')}` : ' permanently'}${d.blockedReason ? ` — "${String(d.blockedReason).slice(0, 90)}"` : ''}`,
      };
    case 'user_unblocked':
      return {
        label: 'Unblocked Account',
        summary: `${targetLabel} restored to active status`,
      };
    case 'delete_user_permanent':
      return {
        label: 'Permanent Account Delete',
        summary: `${targetLabel} (${String(d.email || '')}) erased from DB${d.reason ? ` — "${String(d.reason).slice(0, 90)}"` : ''}`,
      };
    case 'user_role_changed':
      return {
        label: 'Role Changed',
        summary: `${targetLabel}: ${String(d.previousRole || 'user')} → ${String(d.role || 'user')}`,
      };
    case 'update_user':
      return {
        label: 'Updated User Account',
        summary: `${targetLabel} (${String(d.role || '')}${d.status ? `, ${String(d.status)}` : ''})`,
      };
    case 'moderate_content':
      return {
        label: 'Content Moderation',
        summary: `${targetLabel}${d.status ? ` → ${String(d.status)}` : ''}${d.isFeatured !== undefined ? ` (Featured: ${d.isFeatured ? 'Yes' : 'No'})` : ''}`,
      };
    case 'resolve_report':
      return {
        label: 'Report Action',
        summary: `Report #${row.entityId || ''} → ${String(d.status || 'resolved')}${d.removeContent ? ' (Content Removed)' : ''}`,
      };
    case 'withdrawal_approve':
    case 'withdrawal_reject':
    case 'withdrawal_paid':
      return {
        label: `Withdrawal ${row.action.replace('withdrawal_', '').toUpperCase()}`,
        summary: `Withdrawal #${row.entityId || ''}${d.payoutReference ? ` · Ref: ${String(d.payoutReference)}` : ''}${d.adminNote ? ` · ${String(d.adminNote).slice(0, 80)}` : ''}`,
      };
    case 'refund_payment':
      return {
        label: 'Payment Refunded',
        summary: `Payment #${row.entityId || ''}${d.reason ? ` — ${String(d.reason).slice(0, 90)}` : ''}`,
      };
    case 'broadcast_notification':
      return {
        label: 'Broadcast Sent',
        summary: `"${String(d.title || 'Announcement')}" to ${String(d.audience || 'all')} (${Number(d.recipientCount || 0)} accounts)`,
      };
    case 'update_settings':
      return {
        label: 'Settings Updated',
        summary: `Changed keys: ${Object.keys(d).join(', ') || 'platform settings'}`,
      };
    default:
      return {
        label: row.action.replace(/_/g, ' '),
        summary: targetLabel,
      };
  }
}

// GET /api/admin/history (Structured Admin Action History with Category & Search Filtering)
router.get('/history', async (req: AuthRequest, res) => {
  try {
    const categoryFilter = String(req.query.category || 'all').trim().toLowerCase();
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(250, Math.max(20, Number(req.query.limit) || 150));

    const docs = await listAuditLogsRawMongo(limit);
    const actors = await resolveAdminActorsMap(docs.map((d) => d.actorId));
    const rows = docs.map((d) => {
      const actor = d.actorId ? actors.get(d.actorId) : undefined;
      return {
        id: d.id,
        action: d.action,
        entityType: d.entityType,
        entityId: d.entityId,
        details: d.details,
        ipAddress: d.ipAddress,
        createdAt: d.createdAt,
        actorId: d.actorId,
        actorName: actor?.name ?? null,
        actorEmail: actor?.email ?? null,
      };
    });

    const enriched = rows
      .map((r) => {
        const detailsObj = (r.details && typeof r.details === 'object' ? r.details : {}) as Record<string, unknown>;
        const category = classifyAdminHistoryCategory(r.action, r.entityType);
        const { label, summary } = summarizeAdminHistoryEntry({
          action: r.action,
          entityType: r.entityType,
          entityId: r.entityId,
          details: detailsObj,
        });
        return {
          ...r,
          details: detailsObj,
          category,
          actionLabel: label,
          summary,
        };
      })
      .filter((item) => {
        if (categoryFilter && categoryFilter !== 'all' && item.category !== categoryFilter) {
          return false;
        }
        if (q) {
          const hay = [
            item.action,
            item.actionLabel,
            item.summary,
            item.entityType,
            item.entityId || '',
            item.actorName || '',
            item.actorEmail || '',
            JSON.stringify(item.details || {}),
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        }
        return true;
      });

    const counts = {
      all: rows.length,
      blocks: rows.filter((r) => classifyAdminHistoryCategory(r.action, r.entityType) === 'blocks').length,
      deletions: rows.filter((r) => classifyAdminHistoryCategory(r.action, r.entityType) === 'deletions').length,
      users: rows.filter((r) => classifyAdminHistoryCategory(r.action, r.entityType) === 'users').length,
      content: rows.filter((r) => classifyAdminHistoryCategory(r.action, r.entityType) === 'content').length,
      finance: rows.filter((r) => classifyAdminHistoryCategory(r.action, r.entityType) === 'finance').length,
      system: rows.filter((r) => classifyAdminHistoryCategory(r.action, r.entityType) === 'system').length,
    };

    return res.json({ history: enriched, counts });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Admin history service');
    }
    console.error('Admin history error:', error);
    return res.status(500).json({ error: 'Unable to load admin history.' });
  }
});

// GET /api/admin/history/:id (Single Action Full Detail + Chronological Entity History Timeline)
router.get('/history/:id', async (req: AuthRequest, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid history record ID.' });
    }

    const doc = await getAuditLogByIdRawMongo(id);
    const entry = doc
      ? await (async () => {
          const actors = await resolveAdminActorsMap([doc.actorId]);
          const actor = doc.actorId ? actors.get(doc.actorId) : undefined;
          return {
            id: doc.id,
            action: doc.action,
            entityType: doc.entityType,
            entityId: doc.entityId,
            details: doc.details,
            ipAddress: doc.ipAddress,
            createdAt: doc.createdAt,
            actorId: doc.actorId,
            actorName: actor?.name ?? null,
            actorEmail: actor?.email ?? null,
          };
        })()
      : undefined;

    if (!entry) {
      return res.status(404).json({ error: 'History entry not found.' });
    }

    const detailsObj = (entry.details && typeof entry.details === 'object' ? entry.details : {}) as Record<string, unknown>;
    const summaryInfo = summarizeAdminHistoryEntry({
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      details: detailsObj,
    });

    // Fetch all admin history entries for the same entity (entityType + entityId)
    let entityHistory: Array<{
      id: number;
      action: string;
      actionLabel: string;
      summary: string;
      details: Record<string, unknown>;
      createdAt: Date;
      actorName: string | null;
      actorEmail: string | null;
    }> = [];

    if (entry.entityId) {
      const relatedDocs = await listEntityAuditLogsRawMongo(entry.entityType, entry.entityId!, {
        limit: 40,
        sortOrder: 'desc',
      });
      const relatedActors = await resolveAdminActorsMap(relatedDocs.map((d) => d.actorId));
      const relatedRows = relatedDocs.map((d) => {
        const actor = d.actorId ? relatedActors.get(d.actorId) : undefined;
        return {
          id: d.id,
          action: d.action,
          entityType: d.entityType,
          entityId: d.entityId,
          details: d.details,
          createdAt: d.createdAt,
          actorName: actor?.name ?? null,
          actorEmail: actor?.email ?? null,
        };
      });

      entityHistory = relatedRows.map((r) => {
        const dObj = (r.details && typeof r.details === 'object' ? r.details : {}) as Record<string, unknown>;
        const s = summarizeAdminHistoryEntry({
          action: r.action,
          entityType: r.entityType,
          entityId: r.entityId,
          details: dObj,
        });
        return {
          id: r.id,
          action: r.action,
          actionLabel: s.label,
          summary: s.summary,
          details: dObj,
          createdAt: r.createdAt,
          actorName: r.actorName,
          actorEmail: r.actorEmail,
        };
      });
    }

    // Also pull live snapshot of the target user or content if still exists in DB (never exposing Super Admin private info)
    let entitySnapshot: Record<string, unknown> | null = null;
    if (entry.entityType === 'user' && entry.entityId && /^\d+$/.test(entry.entityId)) {
      const targetUserId = Number(entry.entityId);
      const u = await getAdminHistoryUserSnapshotMongo(targetUserId);
      if (u && !isSuperAdminEmail(u.email)) {
        entitySnapshot = { exists: true, ...u };
      } else if (!u) {
        entitySnapshot = { exists: false, note: 'Account has been permanently deleted from database.' };
      }
    } else if (entry.entityType === 'content' && entry.entityId && /^\d+$/.test(entry.entityId)) {
      const targetContentId = Number(entry.entityId);
      const c = await getAdminHistoryContentSnapshotMongo(targetContentId);
      if (c) entitySnapshot = { exists: true, ...c };
      else entitySnapshot = { exists: false, note: 'Content item no longer exists in database.' };
    }

    return res.json({
      entry: {
        ...entry,
        details: detailsObj,
        category: classifyAdminHistoryCategory(entry.action, entry.entityType),
        actionLabel: summaryInfo.label,
        summary: summaryInfo.summary,
      },
      entitySnapshot,
      entityHistory,
    });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Admin history detail service');
    }
    console.error('Admin history detail error:', error);
    return res.status(500).json({ error: 'Unable to load history details.' });
  }
});

// GET /api/admin/audit-logs
router.get('/audit-logs', async (_req, res) => {
  try {
    const docs = await listAuditLogsRawMongo(100);
    const actors = await resolveAdminActorsMap(docs.map((d) => d.actorId));
    const logs = docs.map((d) => {
      const actor = d.actorId ? actors.get(d.actorId) : undefined;
      return {
        id: d.id,
        action: d.action,
        entityType: d.entityType,
        entityId: d.entityId,
        details: d.details,
        ipAddress: d.ipAddress,
        createdAt: d.createdAt,
        actorName: actor?.name ?? null,
        actorEmail: actor?.email ?? null,
      };
    });
    return res.json({ logs });
  } catch (error) {
    if (isMongoAdminUnavailableError(error)) {
      return sendAdminBackendUnavailable(res, 'Audit logs service');
    }
    console.error('Audit logs error:', error);
    return res.status(500).json({ error: 'Unable to load audit logs.' });
  }
});

export default router;
