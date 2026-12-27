import type { Db } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { getNextSequenceId } from '../counters.ts';
import type {
  ContentDoc,
  ContentFileDoc,
  MonitoringAlertEventDoc,
  MonitoringAlertRuleDoc,
  MonitoringLogDoc,
  MonitoringSystemSnapshotDoc,
  MonitoringTelemetryRollupDoc,
  MonitoringUserDailyUsageDoc,
  UserActivitySessionDoc,
  UserDailyVisitDoc,
  UserDoc,
} from '../types.ts';
import { recordAuditLogMongo } from './admin.ts';
import { isMongoAuthUnavailableError } from './auth.ts';
import { seedMongoAlertRulesIdempotent } from '../bootstrap.ts';

/**
 * MongoDB Monitoring & Activity Repository (STEP 4 — Sub-Phase 4E)
 *
 * Reuses existing collections:
 * - `user_daily_visits`
 * - `user_activity_sessions`
 * - `monitoring_logs`
 * - `contents` (optional existence check during heartbeat)
 *
 * Separates user activity tracking, application monitoring logs, and minimal public health checks.
 * Preserves the Primary Super Admin privacy shield and never exposes sensitive diagnostics publicly.
 */

const IST_OFFSET_MS = 330 * 60 * 1000;
const SESSION_CONTINUE_WINDOW_MS = 5 * 60 * 1000;

export interface MonitoringRepoDeps {
  db?: Db;
}

export class MonitoringUnavailableError extends Error {
  readonly httpStatus = 503;
  readonly code = 'DB_BACKEND_UNAVAILABLE';
  readonly retryable = true;
  constructor(message = 'Monitoring database backend is temporarily unavailable.') {
    super(message);
    this.name = 'MonitoringUnavailableError';
  }
}

export function isMongoMonitoringUnavailableError(err: unknown): boolean {
  if (err instanceof MonitoringUnavailableError) return true;
  return isMongoAuthUnavailableError(err);
}

function getDb(deps: MonitoringRepoDeps): Db {
  return deps.db ?? getMongoDb();
}

function getIstCalendarParts(now: Date) {
  const shifted = new Date(now.getTime() + IST_OFFSET_MS);
  const visitYear = shifted.getUTCFullYear();
  const visitMonth = shifted.getUTCMonth() + 1;
  const visitDay = shifted.getUTCDate();
  const visitDate = `${visitYear}-${String(visitMonth).padStart(2, '0')}-${String(visitDay).padStart(2, '0')}`;
  return { visitDate, visitYear, visitMonth, visitDay };
}

export async function recordUserActivityHeartbeatMongo(
  params: {
    userId: number;
    isSuperAdmin: boolean;
    pagePath: string;
    pageTitle: string | null;
    deltaSeconds: number;
    isNewPage: boolean;
    sessionId: number | null;
    contentId: number | null;
    now?: Date;
  },
  deps: MonitoringRepoDeps = {}
): Promise<{ ok: true; tracked: boolean; sessionId: number | null }> {
  // STRICT SUPER ADMIN PRIVACY SHIELD
  if (params.isSuperAdmin) {
    return { ok: true, tracked: false, sessionId: null };
  }

  const db = getDb(deps);
  const now = params.now ?? new Date();
  const cal = getIstCalendarParts(now);
  const deltaSeconds = Number.isFinite(params.deltaSeconds)
    ? Math.max(0, Math.min(60, Math.round(params.deltaSeconds)))
    : 0;
  const safePath = String(params.pagePath || '/').trim().slice(0, 240) || '/';
  const safeTitle = params.pageTitle ? String(params.pageTitle).trim().slice(0, 200) : null;

  let validContentId: number | null = null;
  if (params.contentId && Number.isInteger(params.contentId) && params.contentId > 0) {
    const cCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
    const exists = await cCol.findOne({ id: params.contentId }, { projection: { id: 1 } });
    if (exists) validContentId = exists.id;
  }

  // 1. Atomic upsert of daily visit calendar record
  const dailyCol = getMongoCollection<UserDailyVisitDoc>(MONGO_COLLECTIONS.userDailyVisits, db);
  const existingDaily = await dailyCol.findOne({
    userId: params.userId,
    visitDate: cal.visitDate,
  });
  const dailyId =
    existingDaily?.id ?? (await getNextSequenceId(MONGO_COLLECTIONS.userDailyVisits, { db }));

  await dailyCol.updateOne(
    { userId: params.userId, visitDate: cal.visitDate },
    {
      $inc: {
        pageViews: existingDaily ? (params.isNewPage ? 1 : 0) : 1,
        totalSeconds: deltaSeconds,
      },
      $set: {
        lastSeenAt: now,
      },
      $setOnInsert: {
        id: dailyId,
        userId: params.userId,
        visitDate: cal.visitDate,
        visitYear: cal.visitYear,
        visitMonth: cal.visitMonth,
        visitDay: cal.visitDay,
        firstSeenAt: now,
      },
    },
    { upsert: true }
  );

  // 2. Continue existing session owned by THIS user within 5-minute window, else create new session
  const sessCol = getMongoCollection<UserActivitySessionDoc>(MONGO_COLLECTIONS.userActivitySessions, db);
  let activeSessionId: number | null = null;

  if (params.sessionId && Number.isInteger(params.sessionId) && !params.isNewPage) {
    const existingSession = await sessCol.findOne({
      id: params.sessionId,
      userId: params.userId,
      pagePath: safePath,
    });
    const lastMs = existingSession
      ? new Date(existingSession.lastSeenAt).getTime()
      : 0;
    if (existingSession && now.getTime() - lastMs <= SESSION_CONTINUE_WINDOW_MS) {
      await sessCol.updateOne(
        { id: existingSession.id, userId: params.userId },
        {
          $inc: { durationSeconds: deltaSeconds },
          $set: {
            pageTitle: safeTitle || existingSession.pageTitle,
            contentId: validContentId ?? existingSession.contentId,
            lastSeenAt: now,
          },
        }
      );
      activeSessionId = existingSession.id;
    }
  }

  if (!activeSessionId) {
    const nextId = await getNextSequenceId(MONGO_COLLECTIONS.userActivitySessions, { db });
    await sessCol.insertOne({
      id: nextId,
      userId: params.userId,
      contentId: validContentId,
      pagePath: safePath,
      pageTitle: safeTitle,
      durationSeconds: deltaSeconds,
      visitDate: cal.visitDate,
      startedAt: now,
      lastSeenAt: now,
    });
    activeSessionId = nextId;
  }

  return { ok: true, tracked: true, sessionId: activeSessionId };
}

export async function listUserDailyVisitsMongo(
  userId: number,
  limit = 90,
  deps: MonitoringRepoDeps = {}
): Promise<UserDailyVisitDoc[]> {
  const db = getDb(deps);
  const col = getMongoCollection<UserDailyVisitDoc>(MONGO_COLLECTIONS.userDailyVisits, db);
  return col
    .find({ userId })
    .sort({ visitDate: -1 })
    .limit(Math.max(1, Math.min(365, limit)))
    .toArray();
}

export async function listUserActivitySessionsMongo(
  userId: number,
  limit = 50,
  deps: MonitoringRepoDeps = {}
): Promise<UserActivitySessionDoc[]> {
  const db = getDb(deps);
  const col = getMongoCollection<UserActivitySessionDoc>(MONGO_COLLECTIONS.userActivitySessions, db);
  return col
    .find({ userId })
    .sort({ lastSeenAt: -1 })
    .limit(Math.max(1, Math.min(200, limit)))
    .toArray();
}

export async function recordMonitoringLogMongo(
  params: {
    environment: string;
    severity: 'info' | 'warn' | 'error' | 'critical';
    service?: string;
    category: string;
    code?: string | null;
    message: string;
    metaJson?: Record<string, unknown> | null;
    now?: Date;
  },
  deps: MonitoringRepoDeps = {}
): Promise<{ id: number }> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringLogDoc>(MONGO_COLLECTIONS.monitoringLogs, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.monitoringLogs, { db });
  const now = params.now ?? new Date();
  await col.insertOne({
    id,
    environment: String(params.environment || 'development').slice(0, 32),
    severity: params.severity,
    service: String(params.service || 'scholarpress-api').slice(0, 64),
    category: String(params.category || 'app').slice(0, 48),
    code: params.code ? String(params.code).slice(0, 80) : null,
    message: String(params.message || '').slice(0, 500),
    metaJson: params.metaJson ?? null,
    createdAt: now,
  });
  return { id };
}

export async function listMonitoringLogsMongo(
  params: {
    severity?: 'info' | 'warn' | 'error' | 'critical';
    category?: string;
    since?: Date;
    limit?: number;
  } = {},
  deps: MonitoringRepoDeps = {}
): Promise<MonitoringLogDoc[]> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringLogDoc>(MONGO_COLLECTIONS.monitoringLogs, db);
  const filter: Record<string, unknown> = {};
  if (params.severity) filter.severity = params.severity;
  if (params.category) filter.category = params.category;
  if (params.since) filter.createdAt = { $gte: params.since };
  return col
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(Math.max(1, Math.min(250, params.limit ?? 100)))
    .toArray();
}

export interface PublicHealthReport {
  httpStatus: 200 | 503;
  body: {
    ok: boolean;
    service: 'scholarpress-api';
    status: 'healthy' | 'degraded';
    uptimeSec: number;
    requestId: string;
    db?: {
      ok: boolean;
      engine: 'mongodb';
      latencyMs: number | null;
      mongoOk: boolean;
    };
  };
}

/**
 * Builds a minimal, secret-free public health response.
 * Never leaks connection strings, database names, credentials, or internal stack traces.
 */
export function buildPublicHealthReport(params: {
  checkDb: boolean;
  uptimeSec: number;
  requestId: string;
  mongoProbe?: { reachable: boolean; latencyMs?: number | null };
}): PublicHealthReport {
  if (!params.checkDb) {
    return {
      httpStatus: 200,
      body: {
        ok: true,
        service: 'scholarpress-api',
        status: 'healthy',
        uptimeSec: Math.round(params.uptimeSec),
        requestId: params.requestId,
      },
    };
  }

  const mongoOk = Boolean(params.mongoProbe?.reachable);
  const latencyMs = params.mongoProbe?.latencyMs ?? null;

  return {
    httpStatus: mongoOk ? 200 : 503,
    body: {
      ok: mongoOk,
      service: 'scholarpress-api',
      status: mongoOk ? 'healthy' : 'degraded',
      uptimeSec: Math.round(params.uptimeSec),
      requestId: params.requestId,
      db: {
        ok: mongoOk,
        engine: 'mongodb',
        latencyMs: typeof latencyMs === 'number' ? Math.round(latencyMs) : null,
        mongoOk,
      },
    },
  };
}

// ===== Admin Monitoring Full MongoDB Parity (All 12 Previously PG-Only Endpoints) =====

function computePercentileFromBuckets(buckets: number[] | null | undefined, pct = 0.95): number | null {
  if (!Array.isArray(buckets) || buckets.length < 12) return null;
  const bounds = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, Infinity];
  const total = buckets.reduce((acc, v) => acc + Math.max(0, Number(v || 0)), 0);
  if (total < 2) return null;
  const target = pct * total;
  let cum = 0;
  for (let i = 0; i < 12; i += 1) {
    const c = Math.max(0, Number(buckets[i] || 0));
    cum += c;
    if (cum >= target) {
      if (i === 11) return null;
      const prev = i === 0 ? 0 : bounds[i - 1];
      const upper = bounds[i];
      const frac = c > 0 ? Math.max(0, Math.min(1, (target - (cum - c)) / c)) : 0;
      return Math.round((prev + frac * (upper - prev)) * 10) / 10;
    }
  }
  return null;
}

export async function listMonitoringAlertsMongo(
  env: 'preview' | 'production',
  statusFilter = 'all',
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  await seedMongoAlertRulesIdempotent(db, env);

  const rulesCol = getMongoCollection<MonitoringAlertRuleDoc>(MONGO_COLLECTIONS.monitoringAlertRules, db);
  const eventsCol = getMongoCollection<MonitoringAlertEventDoc>(MONGO_COLLECTIONS.monitoringAlertEvents, db);

  const rules = await rulesCol.find({ environment: env }).sort({ id: 1 }).toArray();
  const allEvents = await eventsCol
    .find({ environment: env })
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();

  const counts = {
    open: allEvents.filter((e) => e.status === 'open').length,
    acknowledged: allEvents.filter((e) => e.status === 'acknowledged').length,
    resolved: allEvents.filter((e) => e.status === 'resolved').length,
  };
  const filtered =
    statusFilter === 'all' ? allEvents : allEvents.filter((e) => e.status === statusFilter);

  return { rules, events: filtered, counts };
}

export async function updateMonitoringAlertRuleMongo(
  params: {
    env: 'preview' | 'production';
    ruleKey: string;
    warningThreshold?: number;
    criticalThreshold?: number;
    enabled?: boolean;
    actorId: number;
    ipAddress?: string;
  },
  deps: MonitoringRepoDeps = {}
): Promise<
  | { ok: true; rule: MonitoringAlertRuleDoc }
  | { ok: false; status: 400 | 404; error: string }
> {
  const db = getDb(deps);
  await seedMongoAlertRulesIdempotent(db, params.env);
  const rulesCol = getMongoCollection<MonitoringAlertRuleDoc>(MONGO_COLLECTIONS.monitoringAlertRules, db);

  const existing = await rulesCol.findOne({ environment: params.env, ruleKey: params.ruleKey });
  if (!existing) {
    return { ok: false, status: 404, error: 'Alert rule not found for this environment.' };
  }

  const warningVal =
    params.warningThreshold !== undefined ? Number(params.warningThreshold) : existing.warningThreshold;
  const criticalVal =
    params.criticalThreshold !== undefined ? Number(params.criticalThreshold) : existing.criticalThreshold;
  const enabledVal = typeof params.enabled === 'boolean' ? params.enabled : existing.enabled;

  if (!Number.isFinite(warningVal) || warningVal < 0 || warningVal > 1_000_000) {
    return { ok: false, status: 400, error: 'Warning threshold must be a finite number >= 0.' };
  }
  if (!Number.isFinite(criticalVal) || criticalVal < warningVal || criticalVal > 1_000_000) {
    return { ok: false, status: 400, error: 'Critical threshold must be >= warning threshold.' };
  }

  const now = new Date();
  await rulesCol.updateOne(
    { id: existing.id, environment: params.env },
    {
      $set: {
        warningThreshold: Math.round(warningVal * 100) / 100,
        criticalThreshold: Math.round(criticalVal * 100) / 100,
        enabled: enabledVal,
        updatedBy: params.actorId,
        updatedAt: now,
      },
    }
  );
  const updated = (await rulesCol.findOne({ id: existing.id }))!;

  await recordAuditLogMongo(
    {
      actorId: params.actorId,
      action: 'monitoring_alert_rule_updated',
      entityType: 'monitoring_alert_rule',
      entityId: String(updated.id),
      details: {
        environment: params.env,
        ruleKey: params.ruleKey,
        warningThreshold: updated.warningThreshold,
        criticalThreshold: updated.criticalThreshold,
        enabled: updated.enabled,
      },
      ipAddress: params.ipAddress ?? null,
    },
    { db }
  );

  return { ok: true, rule: updated };
}

export async function acknowledgeMonitoringAlertMongo(
  params: { env: 'preview' | 'production'; id: number; actorId: number; ipAddress?: string },
  deps: MonitoringRepoDeps = {}
): Promise<
  | { ok: true; event: MonitoringAlertEventDoc }
  | { ok: false; status: 400 | 404; error: string }
> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringAlertEventDoc>(MONGO_COLLECTIONS.monitoringAlertEvents, db);
  const existing = await col.findOne({ id: params.id, environment: params.env });
  if (!existing) {
    return { ok: false, status: 404, error: 'Alert event not found for this environment.' };
  }
  if (existing.status === 'resolved') {
    return { ok: false, status: 400, error: 'Resolved alerts cannot be acknowledged.' };
  }

  const now = new Date();
  await col.updateOne(
    { id: params.id, environment: params.env },
    { $set: { status: 'acknowledged', acknowledgedBy: params.actorId, acknowledgedAt: now } }
  );
  const updated = (await col.findOne({ id: params.id }))!;

  await recordAuditLogMongo(
    {
      actorId: params.actorId,
      action: 'monitoring_alert_acknowledged',
      entityType: 'monitoring_alert_event',
      entityId: String(params.id),
      details: { environment: params.env, ruleKey: existing.ruleKey },
      ipAddress: params.ipAddress ?? null,
    },
    { db }
  );

  return { ok: true, event: updated };
}

export async function resolveMonitoringAlertMongo(
  params: { env: 'preview' | 'production'; id: number; actorId: number; ipAddress?: string },
  deps: MonitoringRepoDeps = {}
): Promise<
  | { ok: true; event: MonitoringAlertEventDoc }
  | { ok: false; status: 404; error: string }
> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringAlertEventDoc>(MONGO_COLLECTIONS.monitoringAlertEvents, db);
  const existing = await col.findOne({ id: params.id, environment: params.env });
  if (!existing) {
    return { ok: false, status: 404, error: 'Alert event not found for this environment.' };
  }

  const now = new Date();
  await col.updateOne(
    { id: params.id, environment: params.env },
    { $set: { status: 'resolved', resolvedBy: params.actorId, resolvedAt: now } }
  );
  const updated = (await col.findOne({ id: params.id }))!;

  await recordAuditLogMongo(
    {
      actorId: params.actorId,
      action: 'monitoring_alert_resolved',
      entityType: 'monitoring_alert_event',
      entityId: String(params.id),
      details: { environment: params.env, ruleKey: existing.ruleKey },
      ipAddress: params.ipAddress ?? null,
    },
    { db }
  );

  return { ok: true, event: updated };
}

export async function getMonitoringOverviewMongo(
  env: string | null,
  since: Date,
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const snapCol = getMongoCollection<MonitoringSystemSnapshotDoc>(MONGO_COLLECTIONS.monitoringSystemSnapshots, db);
  const alertCol = getMongoCollection<MonitoringAlertEventDoc>(MONGO_COLLECTIONS.monitoringAlertEvents, db);
  const logCol = getMongoCollection<MonitoringLogDoc>(MONGO_COLLECTIONS.monitoringLogs, db);

  const envFilter = env ? { environment: env } : {};
  const [snapshots, openAlerts, recentErrors] = await Promise.all([
    snapCol
      .find({ ...envFilter, recordedAt: { $gte: since } })
      .sort({ recordedAt: 1 })
      .toArray(),
    alertCol.find({ ...envFilter, status: 'open' }).toArray(),
    logCol
      .find({ ...envFilter, severity: { $in: ['error', 'critical'] }, createdAt: { $gte: since } })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray(),
  ]);

  const latest = snapshots.length > 0 ? snapshots[snapshots.length - 1] : null;
  const avgLatencyValues = snapshots.map((s) => s.apiAvgMs).filter((v): v is number => typeof v === 'number');
  const avgApiMs =
    avgLatencyValues.length > 0
      ? Math.round((avgLatencyValues.reduce((a, b) => a + b, 0) / avgLatencyValues.length) * 10) / 10
      : null;

  return {
    backend: 'mongodb' as const,
    snapshotCount: snapshots.length,
    latestSnapshot: latest,
    summary: {
      processCpuPct: latest?.processCpuPct ?? null,
      heapUsedBytes: latest?.processHeapUsedBytes ?? null,
      apiReqPerMin: latest?.apiReqPerMin ?? 0,
      apiAvgMs: avgApiMs,
      apiP95Ms: latest?.apiP95Ms ?? null,
      activeUsersCount: latest?.activeUsersCount ?? 0,
      openAlertsCount: openAlerts.length,
      recentErrorCount: recentErrors.length,
    },
    series: snapshots.map((s) => ({
      recordedAt: s.recordedAt instanceof Date ? s.recordedAt.toISOString() : String(s.recordedAt),
      processCpuPct: s.processCpuPct,
      processHeapUsedBytes: s.processHeapUsedBytes,
      eventLoopP95Ms: s.eventLoopP95Ms,
      apiReqPerMin: s.apiReqPerMin,
      apiErrorCount: s.apiErrorCount,
      apiP95Ms: s.apiP95Ms,
    })),
    recentErrors: recentErrors.map((e) => ({
      id: e.id,
      severity: e.severity,
      service: e.service,
      category: e.category,
      code: e.code,
      message: e.message,
      createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : String(e.createdAt),
    })),
  };
}

export async function getMonitoringResourcesMongo(
  env: string | null,
  since: Date,
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const snapCol = getMongoCollection<MonitoringSystemSnapshotDoc>(MONGO_COLLECTIONS.monitoringSystemSnapshots, db);
  const envFilter = env ? { environment: env } : {};
  const snapshots = await snapCol
    .find({ ...envFilter, recordedAt: { $gte: since } })
    .sort({ recordedAt: 1 })
    .toArray();

  return {
    backend: 'mongodb' as const,
    samples: snapshots.map((s) => ({
      recordedAt: s.recordedAt instanceof Date ? s.recordedAt.toISOString() : String(s.recordedAt),
      processCpuPct: s.processCpuPct,
      processRssBytes: s.processRssBytes,
      processHeapUsedBytes: s.processHeapUsedBytes,
      processHeapTotalBytes: s.processHeapTotalBytes,
      processHeapLimitBytes: s.processHeapLimitBytes,
      eventLoopP95Ms: s.eventLoopP95Ms,
      containerMemUsedBytes: s.containerMemUsedBytes,
      containerMemLimitBytes: s.containerMemLimitBytes,
    })),
  };
}

export async function getMonitoringUsersMongo(
  params: {
    env: string | null;
    sinceDate: string;
    superAdminEmails: string[];
    search?: string;
    statusFilter?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  },
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const usageCol = getMongoCollection<MonitoringUserDailyUsageDoc>(MONGO_COLLECTIONS.monitoringUserDailyUsage, db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);

  const filter: Record<string, unknown> = { usageDate: { $gte: params.sinceDate } };
  if (params.env) filter.environment = params.env;

  const usageRows = await usageCol.find(filter).toArray();
  const byUser = new Map<
    number,
    { apiRequests: number; errorRequests: number; bytesIn: number; bytesOut: number; handlerDurationMs: number }
  >();
  for (const r of usageRows) {
    const prev = byUser.get(r.userId) ?? {
      apiRequests: 0,
      errorRequests: 0,
      bytesIn: 0,
      bytesOut: 0,
      handlerDurationMs: 0,
    };
    prev.apiRequests += r.apiRequests || 0;
    prev.errorRequests += r.errorRequests || 0;
    prev.bytesIn += r.bytesIn || 0;
    prev.bytesOut += r.bytesOut || 0;
    prev.handlerDurationMs += r.handlerDurationMs || 0;
    byUser.set(r.userId, prev);
  }

  const userIds = Array.from(byUser.keys());
  const userDocs =
    userIds.length > 0
      ? await usersCol.find({ id: { $in: userIds } }, { projection: { passwordHash: 0 } }).toArray()
      : [];
  const superAdminSet = new Set(params.superAdminEmails.map((e) => e.trim().toLowerCase()));
  const userById = new Map(userDocs.map((u) => [u.id, u]));

  const q = String(params.search || '').trim().toLowerCase();
  const statusFilter = String(params.statusFilter || 'all').toLowerCase();

  let items = userIds
    .map((userId) => {
      const user = userById.get(userId);
      // STRICT PRIMARY SUPER ADMIN PRIVACY SHIELD
      if (!user || superAdminSet.has(String(user.email || '').trim().toLowerCase())) {
        return null;
      }
      const agg = byUser.get(userId)!;
      return {
        userId,
        name: user.name,
        username: user.username,
        role: user.role,
        status: user.status,
        ...agg,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (q) {
        const nameMatch = item.name.toLowerCase().includes(q);
        const handleMatch = (item.username || '').toLowerCase().includes(q);
        if (!nameMatch && !handleMatch) return false;
      }
      return true;
    });

  const dir = params.sortDir === 'asc' ? 1 : -1;
  items = items.sort((a, b) => {
    switch (params.sortBy) {
      case 'requests':
        return (a.apiRequests - b.apiRequests) * dir;
      case 'errors':
        return (a.errorRequests - b.errorRequests) * dir;
      case 'bandwidth':
        return (a.bytesIn + a.bytesOut - (b.bytesIn + b.bytesOut)) * dir;
      default:
        return (a.apiRequests - b.apiRequests) * dir;
    }
  });

  const pageSize = Math.max(10, Math.min(50, params.pageSize ?? 20));
  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, params.page ?? 1));
  const start = (safePage - 1) * pageSize;

  return {
    backend: 'mongodb' as const,
    pagination: { page: safePage, pageSize, totalItems, totalPages },
    users: items.slice(start, start + pageSize),
  };
}

export async function getMonitoringPerformanceMongo(
  env: string | null,
  since: Date,
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringTelemetryRollupDoc>(MONGO_COLLECTIONS.monitoringTelemetryRollups, db);
  const envFilter = env ? { environment: env } : {};
  const rollups = await col.find({ ...envFilter, bucketHour: { $gte: since } }).toArray();

  const grouped = new Map<
    string,
    {
      kind: string;
      routeKey: string;
      method: string;
      hitCount: number;
      error4xx: number;
      error5xx: number;
      timeoutCount: number;
      latencySumMs: number;
      latencyMaxMs: number;
      buckets: number[];
    }
  >();

  for (const r of rollups) {
    const key = `${r.kind}|${r.method}|${r.routeKey}`;
    const entry = grouped.get(key) ?? {
      kind: r.kind,
      routeKey: r.routeKey,
      method: r.method,
      hitCount: 0,
      error4xx: 0,
      error5xx: 0,
      timeoutCount: 0,
      latencySumMs: 0,
      latencyMaxMs: 0,
      buckets: new Array(12).fill(0),
    };
    entry.hitCount += r.hitCount || 0;
    entry.error4xx += r.error4xx || 0;
    entry.error5xx += r.error5xx || 0;
    entry.timeoutCount += r.timeoutCount || 0;
    entry.latencySumMs += r.latencySumMs || 0;
    entry.latencyMaxMs = Math.max(entry.latencyMaxMs, r.latencyMaxMs || 0);
    if (Array.isArray(r.latencyBuckets)) {
      for (let i = 0; i < 12; i += 1) {
        entry.buckets[i] += Number(r.latencyBuckets[i] || 0);
      }
    }
    grouped.set(key, entry);
  }

  const routes = Array.from(grouped.values())
    .map((e) => ({
      kind: e.kind,
      routeKey: e.routeKey,
      method: e.method,
      hitCount: e.hitCount,
      error4xx: e.error4xx,
      error5xx: e.error5xx,
      errorRatePct: e.hitCount > 0 ? Math.round(((e.error4xx + e.error5xx) / e.hitCount) * 10000) / 100 : 0,
      avgMs: e.hitCount > 0 ? Math.round((e.latencySumMs / e.hitCount) * 10) / 10 : 0,
      p95Ms: computePercentileFromBuckets(e.buckets, 0.95),
      maxMs: e.latencyMaxMs,
    }))
    .sort((a, b) => b.hitCount - a.hitCount);

  return {
    backend: 'mongodb' as const,
    apiRoutes: routes.filter((r) => r.kind === 'api'),
    pageRoutes: routes.filter((r) => r.kind === 'page_hard' || r.kind === 'page_spa'),
  };
}

export async function getMonitoringStorageStatsMongo(deps: MonitoringRepoDeps = {}) {
  const db = getDb(deps);
  const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);
  const files = await filesCol.find({}, { projection: { sizeBytes: 1, storageProvider: 1 } }).toArray();
  let totalFiles = 0;
  let totalBytes = 0;
  const byProvider: Record<string, { files: number; bytes: number }> = {};

  for (const f of files) {
    totalFiles += 1;
    const sz = Number(f.sizeBytes ?? 0);
    const safeBytes = Number.isFinite(sz) && sz > 0 ? sz : 0;
    totalBytes += safeBytes;
    const provider = String(f.storageProvider || 'local');
    byProvider[provider] = byProvider[provider] ?? { files: 0, bytes: 0 };
    byProvider[provider].files += 1;
    byProvider[provider].bytes += safeBytes;
  }

  return { backend: 'mongodb' as const, totalFiles, totalBytes, byProvider };
}

export async function getMonitoringNetworkMongo(
  env: string | null,
  since: Date,
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringTelemetryRollupDoc>(MONGO_COLLECTIONS.monitoringTelemetryRollups, db);
  const envFilter = env ? { environment: env } : {};
  const rollups = await col.find({ ...envFilter, bucketHour: { $gte: since } }).toArray();

  let totalBytesIn = 0;
  let totalBytesOut = 0;
  const byRoute = new Map<string, { routeKey: string; bytesIn: number; bytesOut: number; hitCount: number }>();

  for (const r of rollups) {
    const bIn = Number(r.bytesIn || 0);
    const bOut = Number(r.bytesOut || 0);
    totalBytesIn += bIn;
    totalBytesOut += bOut;
    const entry = byRoute.get(r.routeKey) ?? { routeKey: r.routeKey, bytesIn: 0, bytesOut: 0, hitCount: 0 };
    entry.bytesIn += bIn;
    entry.bytesOut += bOut;
    entry.hitCount += Number(r.hitCount || 0);
    byRoute.set(r.routeKey, entry);
  }

  const topRoutes = Array.from(byRoute.values())
    .sort((a, b) => b.bytesIn + b.bytesOut - (a.bytesIn + a.bytesOut))
    .slice(0, 20);

  return { backend: 'mongodb' as const, totalBytesIn, totalBytesOut, topRoutes };
}

export async function getMonitoringServicesSummaryMongo(
  env: string | null,
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const logCol = getMongoCollection<MonitoringLogDoc>(MONGO_COLLECTIONS.monitoringLogs, db);
  const alertCol = getMongoCollection<MonitoringAlertEventDoc>(MONGO_COLLECTIONS.monitoringAlertEvents, db);
  const since1h = new Date(Date.now() - 60 * 60 * 1000);
  const envFilter = env ? { environment: env } : {};

  const [recentErrors, openAlerts] = await Promise.all([
    logCol
      .find({ ...envFilter, severity: { $in: ['error', 'critical'] }, createdAt: { $gte: since1h } })
      .toArray(),
    alertCol.find({ ...envFilter, status: 'open' }).toArray(),
  ]);

  return {
    backend: 'mongodb' as const,
    checkedAt: new Date().toISOString(),
    overallStatus: openAlerts.some((a) => a.severity === 'critical')
      ? 'Degraded'
      : 'Healthy',
    services: [
      {
        name: 'MongoDB Atlas',
        status: 'Healthy',
        recentErrors: recentErrors.filter((e) => e.service.includes('mongo')).length,
      },
      {
        name: 'Express API',
        status: recentErrors.length >= 20 ? 'Degraded' : 'Healthy',
        recentErrors: recentErrors.length,
      },
      {
        name: 'Alert Engine',
        status: openAlerts.length > 0 ? 'Degraded' : 'Healthy',
        openAlerts: openAlerts.length,
      },
    ],
  };
}

export async function getMonitoringCapacityStatsMongo(
  env: string | null,
  deps: MonitoringRepoDeps = {}
) {
  const db = getDb(deps);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const storage = await getMonitoringStorageStatsMongo(deps);
  const snapCol = getMongoCollection<MonitoringSystemSnapshotDoc>(MONGO_COLLECTIONS.monitoringSystemSnapshots, db);
  const envFilter = env ? { environment: env } : {};

  const [usersCount, contentsCount, snapshots] = await Promise.all([
    usersCol.countDocuments({}),
    contentsCol.countDocuments({ deletedAt: null }),
    snapCol.find(envFilter).sort({ recordedAt: 1 }).limit(168).toArray(),
  ]);

  let growthBytesPerDay: number | null = null;
  if (snapshots.length >= 2) {
    const first = snapshots[0];
    const last = snapshots[snapshots.length - 1];
    const days = Math.max(
      1 / 24,
      (new Date(last.recordedAt).getTime() - new Date(first.recordedAt).getTime()) / (24 * 60 * 60 * 1000)
    );
    const delta = Number(last.dbSizeBytes || 0) - Number(first.dbSizeBytes || 0);
    if (Number.isFinite(delta) && delta >= 0) {
      growthBytesPerDay = Math.round(delta / days);
    }
  }

  return {
    backend: 'mongodb' as const,
    usersCount,
    contentsCount,
    trackedObjectStorageBytes: storage.totalBytes,
    trackedFilesCount: storage.totalFiles,
    growthBytesPerDay,
    estimatedDaysToAtlasM0Cap:
      growthBytesPerDay && growthBytesPerDay > 0
        ? Math.max(0, Math.round((512 * 1024 * 1024) / growthBytesPerDay))
        : null,
  };
}

// ===== BACKGROUND MONITORING WRITES & RETENTION (MONGODB PARITY) =====

export interface TelemetryRollupWriteInput {
  environment: string;
  bucketHour: Date;
  kind: string;
  routeKey: string;
  method: string;
  hitCount: number;
  error4xx: number;
  error5xx: number;
  timeoutCount: number;
  latencySumMs: number;
  latencyMaxMs: number;
  latencyBuckets: number[];
  bytesIn: number;
  bytesOut: number;
  vitalsTtfbSamples: number;
  vitalsTtfbSumMs: number;
  vitalsFcpSamples: number;
  vitalsFcpSumMs: number;
  vitalsLcpSamples: number;
  vitalsLcpSumMs: number;
  vitalsInpSamples: number;
  vitalsInpSumMs: number;
  vitalsLoadSamples: number;
  vitalsLoadSumMs: number;
}

export async function upsertTelemetryRollupMongo(
  input: TelemetryRollupWriteInput,
  deps: MonitoringRepoDeps = {}
): Promise<{ id: number; merged: boolean }> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringTelemetryRollupDoc>(
    MONGO_COLLECTIONS.monitoringTelemetryRollups,
    db
  );

  const filter = {
    environment: input.environment,
    bucketHour: input.bucketHour,
    kind: input.kind,
    routeKey: input.routeKey,
    method: input.method,
  };

  const normalizedIncoming = new Array<number>(12).fill(0);
  for (let i = 0; i < 12; i += 1) {
    const n = Number(input.latencyBuckets?.[i] || 0);
    normalizedIncoming[i] = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  }

  const existing = await col.findOne(filter);
  if (!existing) {
    const id = await getNextSequenceId(MONGO_COLLECTIONS.monitoringTelemetryRollups, { db });
    await col.insertOne({
      id,
      environment: input.environment,
      bucketHour: input.bucketHour,
      kind: input.kind,
      routeKey: input.routeKey,
      method: input.method,
      hitCount: input.hitCount,
      error4xx: input.error4xx,
      error5xx: input.error5xx,
      timeoutCount: input.timeoutCount,
      latencySumMs: input.latencySumMs,
      latencyMaxMs: input.latencyMaxMs,
      latencyBuckets: normalizedIncoming,
      bytesIn: input.bytesIn,
      bytesOut: input.bytesOut,
      vitalsTtfbSamples: input.vitalsTtfbSamples,
      vitalsTtfbSumMs: input.vitalsTtfbSumMs,
      vitalsFcpSamples: input.vitalsFcpSamples,
      vitalsFcpSumMs: input.vitalsFcpSumMs,
      vitalsLcpSamples: input.vitalsLcpSamples,
      vitalsLcpSumMs: input.vitalsLcpSumMs,
      vitalsInpSamples: input.vitalsInpSamples,
      vitalsInpSumMs: input.vitalsInpSumMs,
      vitalsLoadSamples: input.vitalsLoadSamples,
      vitalsLoadSumMs: input.vitalsLoadSumMs,
    });
    return { id, merged: false };
  }

  const mergedBuckets = new Array<number>(12).fill(0);
  for (let i = 0; i < 12; i += 1) {
    const prev = Number(existing.latencyBuckets?.[i] || 0);
    mergedBuckets[i] = (Number.isFinite(prev) && prev > 0 ? prev : 0) + normalizedIncoming[i];
  }

  await col.updateOne(filter, {
    $inc: {
      hitCount: input.hitCount,
      error4xx: input.error4xx,
      error5xx: input.error5xx,
      timeoutCount: input.timeoutCount,
      latencySumMs: input.latencySumMs,
      bytesIn: input.bytesIn,
      bytesOut: input.bytesOut,
      vitalsTtfbSamples: input.vitalsTtfbSamples,
      vitalsTtfbSumMs: input.vitalsTtfbSumMs,
      vitalsFcpSamples: input.vitalsFcpSamples,
      vitalsFcpSumMs: input.vitalsFcpSumMs,
      vitalsLcpSamples: input.vitalsLcpSamples,
      vitalsLcpSumMs: input.vitalsLcpSumMs,
      vitalsInpSamples: input.vitalsInpSamples,
      vitalsInpSumMs: input.vitalsInpSumMs,
      vitalsLoadSamples: input.vitalsLoadSamples,
      vitalsLoadSumMs: input.vitalsLoadSumMs,
    },
    $max: {
      latencyMaxMs: input.latencyMaxMs,
    },
    $set: {
      latencyBuckets: mergedBuckets,
    },
  });

  return { id: existing.id, merged: true };
}

export interface UserDailyUsageWriteInput {
  environment: string;
  userId: number;
  usageDate: string;
  apiRequests: number;
  errorRequests: number;
  bytesIn: number;
  bytesOut: number;
  handlerDurationMs: number;
  now?: Date;
}

export async function upsertUserDailyUsageMongo(
  input: UserDailyUsageWriteInput,
  deps: MonitoringRepoDeps = {}
): Promise<{ id: number; merged: boolean }> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringUserDailyUsageDoc>(
    MONGO_COLLECTIONS.monitoringUserDailyUsage,
    db
  );
  const now = input.now ?? new Date();
  const filter = {
    environment: input.environment,
    userId: input.userId,
    usageDate: input.usageDate,
  };

  const existing = await col.findOne(filter);
  if (existing) {
    await col.updateOne(filter, {
      $inc: {
        apiRequests: input.apiRequests,
        errorRequests: input.errorRequests,
        bytesIn: input.bytesIn,
        bytesOut: input.bytesOut,
        handlerDurationMs: input.handlerDurationMs,
      },
      $set: { updatedAt: now },
    });
    return { id: existing.id, merged: true };
  }

  const id = await getNextSequenceId(MONGO_COLLECTIONS.monitoringUserDailyUsage, { db });
  await col.updateOne(
    filter,
    {
      $setOnInsert: {
        id,
        environment: input.environment,
        userId: input.userId,
        usageDate: input.usageDate,
      },
      $inc: {
        apiRequests: input.apiRequests,
        errorRequests: input.errorRequests,
        bytesIn: input.bytesIn,
        bytesOut: input.bytesOut,
        handlerDurationMs: input.handlerDurationMs,
      },
      $set: { updatedAt: now },
    },
    { upsert: true }
  );
  return { id, merged: false };
}

export async function getSnapshotTelemetryContextMongo(
  params: {
    superAdminEmails: string[];
    now?: Date;
  },
  deps: MonitoringRepoDeps = {}
): Promise<{
  activeUsersCount: number;
  dbSizeBytes: number | null;
  dbActiveConns: number | null;
  tigrisTrackedBytes: number | null;
}> {
  const db = getDb(deps);
  const now = params.now ?? new Date();
  const fiveMinsAgo = new Date(now.getTime() - 5 * 60 * 1000);
  const superAdminSet = new Set(params.superAdminEmails.map((e) => e.trim().toLowerCase()));

  let activeUsersCount = 0;
  try {
    const sessCol = getMongoCollection<UserActivitySessionDoc>(
      MONGO_COLLECTIONS.userActivitySessions,
      db
    );
    const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
    const recentSessions = await sessCol
      .find({ lastSeenAt: { $gte: fiveMinsAgo } }, { projection: { userId: 1 } })
      .toArray();
    const candidateIds = Array.from(
      new Set(recentSessions.map((s) => Number(s.userId)).filter((id) => Number.isInteger(id) && id > 0))
    );
    if (candidateIds.length > 0) {
      const userDocs = await usersCol
        .find({ id: { $in: candidateIds } }, { projection: { id: 1, email: 1 } })
        .toArray();
      activeUsersCount = userDocs.filter(
        (u) => !superAdminSet.has(String(u.email || '').trim().toLowerCase())
      ).length;
    }
  } catch {
    activeUsersCount = 0;
  }

  let dbSizeBytes: number | null = null;
  let dbActiveConns: number | null = null;
  try {
    const stats = await db.command({ dbStats: 1 });
    const sz = Number(stats?.dataSize ?? 0) + Number(stats?.indexSize ?? 0);
    if (Number.isFinite(sz) && sz >= 0) dbSizeBytes = Math.round(sz);
    if (Number.isFinite(Number(stats?.collections))) {
      dbActiveConns = null;
    }
  } catch {
    dbSizeBytes = null;
    dbActiveConns = null;
  }

  let tigrisTrackedBytes: number | null = null;
  try {
    const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);
    const files = await filesCol
      .find(
        { storageProvider: { $in: ['s3', 'tigris'] } },
        { projection: { sizeBytes: 1 } }
      )
      .toArray();
    let total = 0;
    for (const f of files) {
      const sz = Number(f.sizeBytes ?? 0);
      if (Number.isFinite(sz) && sz > 0) total += sz;
    }
    tigrisTrackedBytes = total;
  } catch {
    tigrisTrackedBytes = null;
  }

  return { activeUsersCount, dbSizeBytes, dbActiveConns, tigrisTrackedBytes };
}

export async function recordSystemSnapshotMongo(
  input: Omit<MonitoringSystemSnapshotDoc, 'id'>,
  deps: MonitoringRepoDeps = {}
): Promise<{ id: number }> {
  const db = getDb(deps);
  const col = getMongoCollection<MonitoringSystemSnapshotDoc>(
    MONGO_COLLECTIONS.monitoringSystemSnapshots,
    db
  );
  const id = await getNextSequenceId(MONGO_COLLECTIONS.monitoringSystemSnapshots, { db });
  await col.insertOne({ id, ...input });
  return { id };
}

export interface AlertEvaluationOutcome {
  triggered: Array<{ ruleKey: string; service: string; title: string; severity: 'warning' | 'critical'; value: number; threshold: number; unit: string }>;
  escalated: Array<{ ruleKey: string; value: number; threshold: number; unit: string }>;
  resolved: Array<{ ruleKey: string; eventId: number }>;
}

export async function evaluateAlertRulesMongo(
  env: 'preview' | 'production',
  metricsMap: Record<string, number | null>,
  deps: MonitoringRepoDeps & { now?: Date } = {}
): Promise<AlertEvaluationOutcome> {
  const db = getDb(deps);
  const now = deps.now ?? new Date();
  await seedMongoAlertRulesIdempotent(db, env);

  const rulesCol = getMongoCollection<MonitoringAlertRuleDoc>(MONGO_COLLECTIONS.monitoringAlertRules, db);
  const eventsCol = getMongoCollection<MonitoringAlertEventDoc>(MONGO_COLLECTIONS.monitoringAlertEvents, db);

  const [rules, activeEvents] = await Promise.all([
    rulesCol.find({ environment: env }).toArray(),
    eventsCol.find({ environment: env, status: { $in: ['open', 'acknowledged'] } }).toArray(),
  ]);

  const outcome: AlertEvaluationOutcome = { triggered: [], escalated: [], resolved: [] };

  for (const rule of rules) {
    if (!rule.enabled) continue;
    const metricVal = metricsMap[rule.metricKey];
    if (metricVal === null || metricVal === undefined || !Number.isFinite(metricVal)) continue;

    const warnThresh = Number(rule.warningThreshold);
    const critThresh = Number(rule.criticalThreshold);

    let breachedSeverity: 'critical' | 'warning' | null = null;
    let breachedThreshold = warnThresh;
    if (metricVal >= critThresh) {
      breachedSeverity = 'critical';
      breachedThreshold = critThresh;
    } else if (metricVal >= warnThresh) {
      breachedSeverity = 'warning';
      breachedThreshold = warnThresh;
    }

    const activeEvent = activeEvents.find((ev) => ev.ruleKey === rule.ruleKey);
    if (breachedSeverity) {
      if (!activeEvent) {
        const id = await getNextSequenceId(MONGO_COLLECTIONS.monitoringAlertEvents, { db });
        await eventsCol.insertOne({
          id,
          environment: env,
          ruleKey: rule.ruleKey,
          severity: breachedSeverity,
          status: 'open',
          service: rule.service,
          title: rule.title,
          message: `${rule.title}: ${metricVal}${rule.unit} exceeded ${breachedSeverity} threshold (${breachedThreshold}${rule.unit}).`,
          metricValue: Math.round(metricVal * 100) / 100,
          thresholdValue: Math.round(breachedThreshold * 100) / 100,
          acknowledgedBy: null,
          acknowledgedAt: null,
          resolvedBy: null,
          resolvedAt: null,
          createdAt: now,
        });
        outcome.triggered.push({
          ruleKey: rule.ruleKey,
          service: rule.service,
          title: rule.title,
          severity: breachedSeverity,
          value: metricVal,
          threshold: breachedThreshold,
          unit: rule.unit,
        });
      } else if (activeEvent.severity === 'warning' && breachedSeverity === 'critical') {
        await eventsCol.updateOne(
          { id: activeEvent.id, environment: env },
          {
            $set: {
              severity: 'critical',
              metricValue: Math.round(metricVal * 100) / 100,
              thresholdValue: Math.round(breachedThreshold * 100) / 100,
              message: `${rule.title} escalated to CRITICAL: ${metricVal}${rule.unit} (threshold ${breachedThreshold}${rule.unit}).`,
            },
          }
        );
        outcome.escalated.push({
          ruleKey: rule.ruleKey,
          value: metricVal,
          threshold: breachedThreshold,
          unit: rule.unit,
        });
      }
    } else if (activeEvent && activeEvent.status === 'open') {
      await eventsCol.updateOne(
        { id: activeEvent.id, environment: env },
        { $set: { status: 'resolved', resolvedAt: now } }
      );
      outcome.resolved.push({ ruleKey: rule.ruleKey, eventId: activeEvent.id });
    }
  }

  return outcome;
}

export async function runMonitoringRetentionCleanupMongo(
  env: 'preview' | 'production',
  options?: {
    now?: Date;
    istCutoffDate30d?: string;
    batchSize?: number;
    maxBatches?: number;
    budgetMs?: number;
    maxLogsToKeep?: number;
  },
  deps: MonitoringRepoDeps = {}
): Promise<{
  deleted: { snapshots: number; rollups: number; userDaily: number; alerts: number; logs: number };
  expSnapsRemaining: number;
  totalLogs: number;
  backlogDetected: boolean;
  shouldThrottleInfoLogs: boolean;
}> {
  const db = getDb(deps);
  const now = options?.now ?? new Date();
  const batchSize = Math.max(1, Math.min(500, options?.batchSize ?? 500));
  const maxBatches = Math.max(1, Math.min(10, options?.maxBatches ?? 10));
  const budgetMs = Math.max(100, options?.budgetMs ?? 1200);
  const maxLogsToKeep = Math.max(1, options?.maxLogsToKeep ?? 5000);
  const cycleStart = Date.now();

  const d7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const d14 = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
  const d30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const cutoffDate30d =
    options?.istCutoffDate30d ?? getIstCalendarParts(d30).visitDate;

  const deleted = { snapshots: 0, rollups: 0, userDaily: 0, alerts: 0, logs: 0 };

  const pruneCollection = async (
    collectionName: string,
    filter: Record<string, unknown>,
    sortField: string
  ): Promise<number> => {
    const col = db.collection<{ id: number }>(collectionName);
    let total = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      if (Date.now() - cycleStart > budgetMs) break;
      const docs = await col
        .find(filter, { projection: { id: 1 } })
        .sort({ [sortField]: 1 })
        .limit(batchSize)
        .toArray();
      if (docs.length === 0) break;
      const ids = docs.map((d) => d.id);
      const res = await col.deleteMany({ id: { $in: ids }, environment: env });
      total += Number(res.deletedCount || 0);
      if (docs.length < batchSize) break;
    }
    return total;
  };

  deleted.snapshots = await pruneCollection(
    MONGO_COLLECTIONS.monitoringSystemSnapshots,
    { environment: env, recordedAt: { $lt: d7 } },
    'recordedAt'
  );

  if (Date.now() - cycleStart < budgetMs) {
    deleted.rollups = await pruneCollection(
      MONGO_COLLECTIONS.monitoringTelemetryRollups,
      { environment: env, bucketHour: { $lt: d30 } },
      'bucketHour'
    );
  }

  if (Date.now() - cycleStart < budgetMs) {
    deleted.userDaily = await pruneCollection(
      MONGO_COLLECTIONS.monitoringUserDailyUsage,
      { environment: env, usageDate: { $lt: cutoffDate30d } },
      'usageDate'
    );
  }

  if (Date.now() - cycleStart < budgetMs) {
    deleted.alerts = await pruneCollection(
      MONGO_COLLECTIONS.monitoringAlertEvents,
      { environment: env, status: 'resolved', resolvedAt: { $lt: d30 } },
      'resolvedAt'
    );
  }

  if (Date.now() - cycleStart < budgetMs) {
    const logsCol = getMongoCollection<MonitoringLogDoc>(MONGO_COLLECTIONS.monitoringLogs, db);
    // 1. Delete expired logs (>14 days)
    deleted.logs += await pruneCollection(
      MONGO_COLLECTIONS.monitoringLogs,
      { environment: env, createdAt: { $lt: d14 } },
      'createdAt'
    );
    // 2. Enforce newest-N cap per environment if still over maxLogsToKeep
    const totalNow = await logsCol.countDocuments({ environment: env });
    if (totalNow > maxLogsToKeep && Date.now() - cycleStart < budgetMs) {
      const keepNewest = await logsCol
        .find({ environment: env }, { projection: { id: 1 } })
        .sort({ createdAt: -1, id: -1 })
        .limit(maxLogsToKeep)
        .toArray();
      const keepIds = new Set(keepNewest.map((d) => d.id));
      const allLogs = await logsCol
        .find({ environment: env }, { projection: { id: 1 } })
        .sort({ createdAt: 1, id: 1 })
        .toArray();
      const excessIds = allLogs.map((d) => d.id).filter((id) => !keepIds.has(id));
      for (let i = 0; i < excessIds.length; i += batchSize) {
        if (Date.now() - cycleStart > budgetMs) break;
        const slice = excessIds.slice(i, i + batchSize);
        const delRes = await logsCol.deleteMany({ environment: env, id: { $in: slice } });
        deleted.logs += Number(delRes.deletedCount || 0);
      }
    }
  }

  const snapCol = getMongoCollection<MonitoringSystemSnapshotDoc>(
    MONGO_COLLECTIONS.monitoringSystemSnapshots,
    db
  );
  const logsCol = getMongoCollection<MonitoringLogDoc>(MONGO_COLLECTIONS.monitoringLogs, db);
  const [expSnapsRemaining, totalLogs] = await Promise.all([
    snapCol.countDocuments({ environment: env, recordedAt: { $lt: d7 } }),
    logsCol.countDocuments({ environment: env }),
  ]);

  const shouldThrottleInfoLogs = totalLogs > 10_000;
  const backlogDetected = expSnapsRemaining > 2500 || totalLogs > 7500;

  return {
    deleted,
    expSnapsRemaining,
    totalLogs,
    backlogDetected,
    shouldThrottleInfoLogs,
  };
}


