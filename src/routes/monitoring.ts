import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  auditLogs,
  monitoringAlertEvents,
  monitoringAlertRules,
  monitoringLogs,
} from '../db/schema.ts';
import {
  ensureAlertRulesSeeded,
  getCapacityAndForecastData,
  getCollectionMetadata,
  getMonitoringEnvState,
  getNetworkBandwidthData,
  getOverviewDashboardData,
  getPerformanceDashboardData,
  getRecentRingLogs,
  getResourcesDashboardData,
  getServicesHealthMatrix,
  getUserResourceAttributionData,
  parseMonitoringRange,
  probeDatabaseDiagnostics,
  probeTigrisStorageDiagnostics,
  recordBrowserVitalsSample,
  recordMonitoringLog,
  redactDiagnosticText,
} from '../lib/monitoring.ts';
import { requireAdmin, requireAuth, type AuthRequest } from '../middleware/auth.ts';

async function logMonitoringAudit(
  actorId: number,
  action: string,
  entityType: string,
  entityId: string | number | null,
  details: Record<string, unknown>,
  ipAddress?: string
) {
  await db.insert(auditLogs).values({
    actorId,
    action,
    entityType,
    entityId: entityId !== null ? String(entityId) : null,
    details,
    ipAddress: ipAddress || null,
  });
}

// ===== ADMIN MONITORING API ROUTER (/api/admin/monitoring/*) =====
export const monitoringAdminRouter = Router();
monitoringAdminRouter.use(requireAuth, requireAdmin);

monitoringAdminRouter.get('/overview', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const data = await getOverviewDashboardData(range);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Unable to load monitoring overview.' });
  }
});

monitoringAdminRouter.get('/resources', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const data = await getResourcesDashboardData(range);
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Unable to load server resource telemetry.' });
  }
});

monitoringAdminRouter.get('/users', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const search = String(req.query.search || '').slice(0, 80);
    const statusFilter = String(req.query.status || 'all').slice(0, 20);
    const sortBy = String(req.query.sort || 'status').slice(0, 20);
    const sortDir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const page = Math.max(1, Math.min(500, Number(req.query.page || 1) || 1));
    const pageSize = Math.max(10, Math.min(50, Number(req.query.pageSize || 20) || 20));

    const data = await getUserResourceAttributionData({
      range,
      search,
      statusFilter,
      sortBy,
      sortDir,
      page,
      pageSize,
    });
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Unable to load user resource attribution.' });
  }
});

monitoringAdminRouter.get('/performance', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const data = await getPerformanceDashboardData(range);
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Unable to load page and API performance telemetry.' });
  }
});

monitoringAdminRouter.get('/database', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = await getCollectionMetadata(envState);
    const database = await probeDatabaseDiagnostics();
    res.json({ ...meta, database });
  } catch {
    res.status(500).json({ error: 'Unable to inspect PostgreSQL diagnostics.' });
  }
});

monitoringAdminRouter.get('/storage', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = await getCollectionMetadata(envState);
    const storage = await probeTigrisStorageDiagnostics();
    res.json({ ...meta, storage });
  } catch {
    res.status(500).json({ error: 'Unable to inspect Tigris object storage telemetry.' });
  }
});

monitoringAdminRouter.get('/network', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const data = await getNetworkBandwidthData(range);
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Unable to load network bandwidth telemetry.' });
  }
});

monitoringAdminRouter.get('/services', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = await getCollectionMetadata(envState);
    const matrix = await getServicesHealthMatrix();
    res.json({ ...meta, ...matrix });
  } catch {
    res.status(500).json({ error: 'Unable to run subsystem health matrix.' });
  }
});

monitoringAdminRouter.get('/capacity', async (_req, res) => {
  try {
    const data = await getCapacityAndForecastData();
    res.json(data);
  } catch {
    res.status(500).json({ error: 'Unable to calculate infrastructure capacity forecast.' });
  }
});

monitoringAdminRouter.get('/alerts', async (req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = await getCollectionMetadata(envState);
    const statusFilter = String(req.query.status || 'all').toLowerCase();

    if (!envState.valid || !envState.environment) {
      return res.json({
        ...meta,
        rules: [],
        events: [],
        counts: { open: 0, acknowledged: 0, resolved: 0 },
      });
    }

    const env = envState.environment;
    await ensureAlertRulesSeeded(env);

    const rules = await db
      .select()
      .from(monitoringAlertRules)
      .where(eq(monitoringAlertRules.environment, env))
      .orderBy(monitoringAlertRules.id);

    const allEvents = await db
      .select()
      .from(monitoringAlertEvents)
      .where(eq(monitoringAlertEvents.environment, env))
      .orderBy(desc(monitoringAlertEvents.createdAt))
      .limit(200);

    const counts = {
      open: allEvents.filter((e) => e.status === 'open').length,
      acknowledged: allEvents.filter((e) => e.status === 'acknowledged').length,
      resolved: allEvents.filter((e) => e.status === 'resolved').length,
    };

    const events =
      statusFilter === 'all'
        ? allEvents
        : allEvents.filter((e) => e.status === statusFilter);

    res.json({
      ...meta,
      rules: rules.map((r) => ({
        ...r,
        warningThreshold: Number(r.warningThreshold),
        criticalThreshold: Number(r.criticalThreshold),
      })),
      events: events.map((ev) => ({
        ...ev,
        metricValue: ev.metricValue !== null ? Number(ev.metricValue) : null,
        thresholdValue: ev.thresholdValue !== null ? Number(ev.thresholdValue) : null,
      })),
      counts,
    });
  } catch {
    res.status(500).json({ error: 'Unable to load monitoring alert rules and events.' });
  }
});

monitoringAdminRouter.patch('/alerts/rules/:ruleKey', async (req: AuthRequest, res) => {
  try {
    const envState = getMonitoringEnvState();
    if (!envState.valid || !envState.environment) {
      return res.status(409).json({
        error: envState.warning || 'MONITORING_ENV must be set to preview or production.',
      });
    }
    const env = envState.environment;
    const ruleKey = String(req.params.ruleKey || '').trim().slice(0, 64);
    if (!ruleKey) {
      return res.status(400).json({ error: 'Rule key is required.' });
    }

    const [existing] = await db
      .select()
      .from(monitoringAlertRules)
      .where(
        and(eq(monitoringAlertRules.environment, env), eq(monitoringAlertRules.ruleKey, ruleKey))
      )
      .limit(1);

    if (!existing) {
      return res.status(404).json({ error: 'Alert rule not found for this environment.' });
    }

    const warningVal =
      req.body?.warningThreshold !== undefined
        ? Number(req.body.warningThreshold)
        : Number(existing.warningThreshold);
    const criticalVal =
      req.body?.criticalThreshold !== undefined
        ? Number(req.body.criticalThreshold)
        : Number(existing.criticalThreshold);
    const enabledVal =
      typeof req.body?.enabled === 'boolean' ? req.body.enabled : existing.enabled;

    if (!Number.isFinite(warningVal) || warningVal < 0 || warningVal > 1_000_000) {
      return res.status(400).json({ error: 'Warning threshold must be a finite number >= 0.' });
    }
    if (!Number.isFinite(criticalVal) || criticalVal < warningVal || criticalVal > 1_000_000) {
      return res.status(400).json({
        error: 'Critical threshold must be >= warning threshold.',
      });
    }

    const [updated] = await db
      .update(monitoringAlertRules)
      .set({
        warningThreshold: warningVal.toFixed(2),
        criticalThreshold: criticalVal.toFixed(2),
        enabled: enabledVal,
        updatedBy: req.user!.id,
        updatedAt: new Date(),
      })
      .where(eq(monitoringAlertRules.id, existing.id))
      .returning();

    await logMonitoringAudit(
      req.user!.id,
      'monitoring_alert_rule_updated',
      'monitoring_alert_rule',
      updated.id,
      {
        environment: env,
        ruleKey,
        warningThreshold: warningVal,
        criticalThreshold: criticalVal,
        enabled: enabledVal,
      },
      req.ip
    );

    res.json({
      message: 'Alert threshold rule updated.',
      rule: {
        ...updated,
        warningThreshold: Number(updated.warningThreshold),
        criticalThreshold: Number(updated.criticalThreshold),
      },
    });
  } catch {
    res.status(500).json({ error: 'Unable to update alert rule.' });
  }
});

monitoringAdminRouter.post('/alerts/:id/acknowledge', async (req: AuthRequest, res) => {
  try {
    const envState = getMonitoringEnvState();
    if (!envState.valid || !envState.environment) {
      return res.status(409).json({ error: envState.warning || 'MONITORING_ENV invalid.' });
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid alert ID.' });
    }

    const [existing] = await db
      .select()
      .from(monitoringAlertEvents)
      .where(
        and(
          eq(monitoringAlertEvents.id, id),
          eq(monitoringAlertEvents.environment, envState.environment)
        )
      )
      .limit(1);

    if (!existing) {
      return res.status(404).json({ error: 'Alert event not found for this environment.' });
    }
    if (existing.status === 'resolved') {
      return res.status(400).json({ error: 'Resolved alerts cannot be acknowledged.' });
    }

    const [updated] = await db
      .update(monitoringAlertEvents)
      .set({
        status: 'acknowledged',
        acknowledgedBy: req.user!.id,
        acknowledgedAt: new Date(),
      })
      .where(eq(monitoringAlertEvents.id, id))
      .returning();

    await logMonitoringAudit(
      req.user!.id,
      'monitoring_alert_acknowledged',
      'monitoring_alert_event',
      id,
      { environment: envState.environment, ruleKey: existing.ruleKey },
      req.ip
    );

    res.json({ message: 'Alert acknowledged.', event: updated });
  } catch {
    res.status(500).json({ error: 'Unable to acknowledge alert.' });
  }
});

monitoringAdminRouter.post('/alerts/:id/resolve', async (req: AuthRequest, res) => {
  try {
    const envState = getMonitoringEnvState();
    if (!envState.valid || !envState.environment) {
      return res.status(409).json({ error: envState.warning || 'MONITORING_ENV invalid.' });
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid alert ID.' });
    }

    const [existing] = await db
      .select()
      .from(monitoringAlertEvents)
      .where(
        and(
          eq(monitoringAlertEvents.id, id),
          eq(monitoringAlertEvents.environment, envState.environment)
        )
      )
      .limit(1);

    if (!existing) {
      return res.status(404).json({ error: 'Alert event not found for this environment.' });
    }

    const [updated] = await db
      .update(monitoringAlertEvents)
      .set({
        status: 'resolved',
        resolvedBy: req.user!.id,
        resolvedAt: new Date(),
      })
      .where(eq(monitoringAlertEvents.id, id))
      .returning();

    await logMonitoringAudit(
      req.user!.id,
      'monitoring_alert_resolved',
      'monitoring_alert_event',
      id,
      { environment: envState.environment, ruleKey: existing.ruleKey },
      req.ip
    );

    res.json({ message: 'Alert marked as resolved.', event: updated });
  } catch {
    res.status(500).json({ error: 'Unable to resolve alert.' });
  }
});

monitoringAdminRouter.get('/logs', async (req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = await getCollectionMetadata(envState);

    const severity = String(req.query.severity || 'all').toLowerCase().trim();
    const service = String(req.query.service || 'all').trim();
    const category = String(req.query.category || 'all').trim();
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
    const fromParam = String(req.query.from || '').trim();
    const toParam = String(req.query.to || '').trim();
    const page = Math.max(1, Math.min(200, Number(req.query.page || 1) || 1));
    const pageSize = Math.max(10, Math.min(100, Number(req.query.pageSize || 30) || 30));

    if (!envState.valid || !envState.environment) {
      const ring = getRecentRingLogs().filter((entry) => {
        if (severity !== 'all' && entry.severity !== severity) return false;
        if (service !== 'all' && entry.service !== service) return false;
        if (category !== 'all' && entry.category !== category) return false;
        if (q && !entry.message.toLowerCase().includes(q) && !(entry.code || '').toLowerCase().includes(q)) {
          return false;
        }
        return true;
      });
      return res.json({
        ...meta,
        source: 'In-memory diagnostic ring buffer (DB paused)',
        pagination: { page: 1, pageSize, totalItems: ring.length, totalPages: 1 },
        services: Array.from(new Set(getRecentRingLogs().map((r) => r.service))),
        categories: Array.from(new Set(getRecentRingLogs().map((r) => r.category))),
        logs: ring.slice(0, pageSize),
      });
    }

    const env = envState.environment;
    const conditions = [eq(monitoringLogs.environment, env)];
    if (severity !== 'all' && ['info', 'warn', 'error', 'critical'].includes(severity)) {
      conditions.push(eq(monitoringLogs.severity, severity));
    }
    if (service !== 'all') {
      conditions.push(eq(monitoringLogs.service, service));
    }
    if (category !== 'all') {
      conditions.push(eq(monitoringLogs.category, category));
    }
    if (fromParam) {
      const d = new Date(fromParam);
      if (!Number.isNaN(d.getTime())) conditions.push(gte(monitoringLogs.createdAt, d));
    }
    if (toParam) {
      const d = new Date(toParam);
      if (!Number.isNaN(d.getTime())) {
        d.setHours(23, 59, 59, 999);
        conditions.push(lte(monitoringLogs.createdAt, d));
      }
    }
    if (q) {
      const pattern = `%${q}%`;
      conditions.push(
        sql`(lower(${monitoringLogs.message}) LIKE ${pattern} OR lower(COALESCE(${monitoringLogs.code}, '')) LIKE ${pattern} OR lower(${monitoringLogs.service}) LIKE ${pattern})`
      );
    }

    const whereClause = and(...conditions);
    const [cntRow] = await db
      .select({ cnt: sql<number>`COUNT(*)::int` })
      .from(monitoringLogs)
      .where(whereClause);

    const totalItems = Number(cntRow?.cnt || 0);
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const safePage = Math.max(1, Math.min(totalPages, page));

    const rows = await db
      .select()
      .from(monitoringLogs)
      .where(whereClause)
      .orderBy(desc(monitoringLogs.createdAt), desc(monitoringLogs.id))
      .limit(pageSize)
      .offset((safePage - 1) * pageSize);

    const facetsRes = await db.execute(sql`
      SELECT
        ARRAY(SELECT DISTINCT service FROM monitoring_logs WHERE environment = ${env} ORDER BY service LIMIT 40) AS services,
        ARRAY(SELECT DISTINCT category FROM monitoring_logs WHERE environment = ${env} ORDER BY category LIMIT 40) AS categories
    `);
    const facetRow = (facetsRes.rows?.[0] || {}) as Record<string, unknown>;

    res.json({
      ...meta,
      source: 'PostgreSQL allowlisted diagnostic logs (redacted)',
      pagination: { page: safePage, pageSize, totalItems, totalPages },
      services: Array.isArray(facetRow.services) ? facetRow.services : [],
      categories: Array.isArray(facetRow.categories) ? facetRow.categories : [],
      logs: rows.map((r) => ({
        ...r,
        message: redactDiagnosticText(r.message, 400),
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch {
    res.status(500).json({ error: 'Unable to load diagnostic logs.' });
  }
});

// ===== PUBLIC BROWSER WEB VITALS TELEMETRY ROUTER (/api/telemetry/vitals) =====
const VERIFIED_EXACT_CLIENT_ROUTES = new Set([
  '/',
  '/explore',
  '/notes',
  '/study-materials',
  '/pdf-library',
  '/articles',
  '/videos',
  '/poems-stories',
  '/categories',
  '/creators',
  '/about',
  '/contact',
  '/terms',
  '/privacy',
  '/copyright',
  '/login',
  '/signup',
  '/verify-otp',
  '/verify-email',
  '/forgot-password',
  '/reset-password',
  '/complete-profile',
  '/become-creator',
  '/dashboard',
  '/creator',
  '/admin',
]);

export function normalizeVerifiedClientRoute(rawPath: string): string | null {
  const clean = String(rawPath || '').split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  if (VERIFIED_EXACT_CLIENT_ROUTES.has(clean)) return clean;
  if (clean.startsWith('/creator-profile/') && clean.length > '/creator-profile/'.length) {
    return '/creator-profile/:id';
  }
  if (clean.startsWith('/content/') && clean.length > '/content/'.length) {
    return '/content/:slug';
  }
  if (clean.startsWith('/dashboard/')) return '/dashboard';
  if (clean.startsWith('/creator/')) return '/creator';
  if (clean.startsWith('/admin/')) return '/admin';
  return null;
}

function clampVitalMs(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 120_000) return null;
  return Math.round(n);
}

const vitalsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Telemetry rate limit reached.' },
});

export const monitoringVitalsRouter = Router();

monitoringVitalsRouter.post('/vitals', vitalsLimiter, (req, res) => {
  try {
    const body = req.body || {};
    const type = String(body.type || '').trim();
    if (type !== 'hard_load' && type !== 'spa_transition') {
      return res.status(400).json({ error: 'Invalid telemetry event type.' });
    }

    const normalizedRoute = normalizeVerifiedClientRoute(String(body.route || ''));
    if (!normalizedRoute) {
      return res.status(400).json({ error: 'Unrecognized client route.' });
    }

    if (type === 'spa_transition') {
      const spaRenderMs = clampVitalMs(body.spaRenderMs);
      if (spaRenderMs === null) {
        return res.status(400).json({ error: 'spaRenderMs is required for SPA transitions.' });
      }
      recordBrowserVitalsSample({
        kind: 'page_spa',
        routeKey: normalizedRoute,
        ttfbMs: null,
        fcpMs: null,
        lcpMs: null,
        inpMs: null,
        loadMs: null,
        spaRenderMs,
      });
      return res.json({ ok: true });
    }

    recordBrowserVitalsSample({
      kind: 'page_hard',
      routeKey: normalizedRoute,
      ttfbMs: clampVitalMs(body.ttfbMs),
      fcpMs: clampVitalMs(body.fcpMs),
      lcpMs: clampVitalMs(body.lcpMs),
      inpMs: clampVitalMs(body.inpMs),
      loadMs: clampVitalMs(body.loadMs),
      spaRenderMs: null,
    });
    return res.json({ ok: true });
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'vitals_ingest',
      message: `Vitals ingest error: ${err instanceof Error ? err.message : 'invalid payload'}`,
    });
    return res.status(400).json({ error: 'Invalid vitals payload.' });
  }
});
