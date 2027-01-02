import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  getMonitoringEnvState,
  getRecentRingLogs,
  getRepoProductionConfig,
  parseMonitoringRange,
  rangeToSinceDate,
  recordBrowserVitalsSample,
  recordMonitoringLog,
  redactDiagnosticText,
  sampleProcessAndHostResources,
} from '../lib/monitoring.ts';
import { getJobQueueStats } from '../lib/jobs.ts';
import { getMailStatus } from '../lib/mailer.ts';
import { getObjectStorageConfig } from '../lib/media.ts';
import { getPaymentGatewayConfig } from '../lib/payments.ts';
import { requireAdmin, requireAuth, type AuthRequest } from '../middleware/auth.ts';
import { getSuperAdminEmails } from '../lib/security.ts';
import { checkMongoHealth, type MongoHealthReport } from '../db/mongo/health.ts';
import {
  acknowledgeMonitoringAlertMongo,
  getMonitoringCapacityStatsMongo,
  getMonitoringNetworkMongo,
  getMonitoringOverviewMongo,
  getMonitoringPerformanceMongo,
  getMonitoringResourcesMongo,
  getMonitoringServicesSummaryMongo,
  getMonitoringStorageStatsMongo,
  getMonitoringUsersMongo,
  isMongoMonitoringUnavailableError,
  listMonitoringAlertsMongo,
  listMonitoringLogsMongo,
  resolveMonitoringAlertMongo,
  updateMonitoringAlertRuleMongo,
  type MonitoringRepoDeps,
} from '../db/mongo/repositories/monitoring.ts';

function handleMongoMonitoringError(
  res: { status: (code: number) => { json: (body: unknown) => unknown } },
  err: unknown,
  fallbackMessage: string
) {
  if (isMongoMonitoringUnavailableError(err)) {
    return res.status(503).json({
      error: 'Monitoring database backend is temporarily unavailable.',
      code: 'DB_BACKEND_UNAVAILABLE',
      retryable: true,
    });
  }
  return res.status(500).json({ error: fallbackMessage });
}

function buildMongoCollectionMetadata(
  envState: ReturnType<typeof getMonitoringEnvState>,
  options?: { collectionStartedAt?: string | null; hoursCollected?: number }
) {
  const hoursCollected = Number.isFinite(options?.hoursCollected)
    ? Math.max(0, Math.round(Number(options!.hoursCollected) * 10) / 10)
    : 0;
  return {
    environment: envState,
    collectionStartedAt: options?.collectionStartedAt ?? null,
    hoursCollected,
    has24hBaseline: hoursCollected >= 24,
    lastUpdatedAt: new Date().toISOString(),
  };
}

function buildSafeStorageConfigSummary() {
  const cfg = getObjectStorageConfig();
  if (!cfg) {
    return {
      configured: false,
      bucket: null,
      region: null,
      endpointHost: null,
      cdnConfigured: false,
    };
  }
  let endpointHost: string | null = null;
  try {
    endpointHost = new URL(cfg.endpoint).hostname || null;
  } catch {
    endpointHost = null;
  }
  return {
    configured: true,
    bucket: cfg.bucket,
    region: cfg.region,
    endpointHost,
    cdnConfigured: Boolean(cfg.publicCdnUrl),
  };
}

function buildSafeMailStatusSummary() {
  const m = getMailStatus();
  const activeProviders = Object.entries(m.providers)
    .filter(([, enabled]) => Boolean(enabled))
    .map(([name]) => name);
  return {
    configured: Boolean(m.configured),
    providers: m.providers,
    activeProviders,
    isRender: Boolean(m.isRender),
    lastDeliveryErrorCode: m.lastDeliveryErrorCode || null,
  };
}

function buildSafePaymentSummary() {
  const p = getPaymentGatewayConfig();
  return {
    provider: p.provider,
    mode: p.mode,
    configured: Boolean(p.configured),
    webhookConfigured: Boolean(p.webhookConfigured),
    sandboxAllowed: Boolean(p.sandboxAllowed),
    checkoutAvailable: Boolean(p.checkoutAvailable),
  };
}

function computeSeriesWindowStats(series: Array<{ recordedAt?: string }>) {
  if (!Array.isArray(series) || series.length === 0) {
    return { collectionStartedAt: null, hoursCollected: 0 };
  }
  const firstMs = new Date(String(series[0]?.recordedAt || '')).getTime();
  const lastMs = new Date(String(series[series.length - 1]?.recordedAt || '')).getTime();
  if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs)) {
    return { collectionStartedAt: null, hoursCollected: 0 };
  }
  const hours = Math.max(0, (lastMs - firstMs) / (60 * 60 * 1000));
  return {
    collectionStartedAt: new Date(firstMs).toISOString(),
    hoursCollected: Math.round(hours * 10) / 10,
  };
}

export async function handleMongoMonitoringLogsQuery(params: {
  query: Record<string, unknown>;
  envState: ReturnType<typeof getMonitoringEnvState>;
  deps?: MonitoringRepoDeps;
  listLogsFn?: typeof listMonitoringLogsMongo;
}) {
  const { query, envState } = params;
  const meta = buildMongoCollectionMetadata(envState);
  const severity = String(query.severity || 'all').toLowerCase().trim();
  const service = String(query.service || 'all').trim();
  const category = String(query.category || 'all').trim();
  const q = String(query.q || '').trim().toLowerCase().slice(0, 80);
  const fromParam = String(query.from || '').trim();
  const toParam = String(query.to || '').trim();
  const page = Math.max(1, Math.min(200, Number(query.page || 1) || 1));
  const pageSize = Math.max(10, Math.min(100, Number(query.pageSize || 30) || 30));

  const validSeverity =
    severity !== 'all' && ['info', 'warn', 'error', 'critical'].includes(severity)
      ? (severity as 'info' | 'warn' | 'error' | 'critical')
      : undefined;

  let since: Date | undefined;
  if (fromParam) {
    const d = new Date(fromParam);
    if (!Number.isNaN(d.getTime())) since = d;
  }

  let until: Date | undefined;
  if (toParam) {
    const d = new Date(toParam);
    if (!Number.isNaN(d.getTime())) {
      d.setHours(23, 59, 59, 999);
      until = d;
    }
  }

  const listFn = params.listLogsFn ?? listMonitoringLogsMongo;
  const rawDocs = await listFn(
    {
      severity: validSeverity,
      category: category !== 'all' ? category : undefined,
      since,
      limit: 250,
    },
    params.deps
  );

  const envScoped = envState.valid && envState.environment
    ? rawDocs.filter((doc) => doc.environment === envState.environment)
    : rawDocs;

  const services = Array.from(new Set(envScoped.map((d) => d.service))).sort().slice(0, 40);
  const categories = Array.from(new Set(envScoped.map((d) => d.category))).sort().slice(0, 40);

  const filtered = envScoped.filter((doc) => {
    if (service !== 'all' && doc.service !== service) return false;
    if (until && new Date(doc.createdAt).getTime() > until.getTime()) return false;
    if (q) {
      const msg = String(doc.message || '').toLowerCase();
      const code = String(doc.code || '').toLowerCase();
      const svc = String(doc.service || '').toLowerCase();
      if (!msg.includes(q) && !code.includes(q) && !svc.includes(q)) return false;
    }
    return true;
  });

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.max(1, Math.min(totalPages, page));
  const start = (safePage - 1) * pageSize;

  return {
    ...meta,
    source: 'MongoDB allowlisted diagnostic logs (redacted)',
    pagination: { page: safePage, pageSize, totalItems, totalPages },
    services,
    categories,
    logs: filtered.slice(start, start + pageSize).map((r) => ({
      ...r,
      message: redactDiagnosticText(r.message, 400),
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    })),
  };
}

export function buildRedactedMongoDatabaseDiagnostics(report: MongoHealthReport) {
  return {
    backend: 'mongodb' as const,
    configured: Boolean(report.configured),
    connected: Boolean(report.connected),
    reachable: Boolean(report.reachable),
    databaseName: report.databaseName,
    latencyMs: report.latencyMs,
    ...(report.errorCategory ? { errorCategory: report.errorCategory } : {}),
    ...(report.message ? { message: redactDiagnosticText(report.message, 240) } : {}),
  };
}

// ===== ADMIN MONITORING API ROUTER (/api/admin/monitoring/*) =====
export const monitoringAdminRouter = Router();
monitoringAdminRouter.use(requireAuth, requireAdmin);

monitoringAdminRouter.get('/overview', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const envState = getMonitoringEnvState();
    const since = rangeToSinceDate(range);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const [data, mongoReport] = await Promise.all([
      getMonitoringOverviewMongo(env, since),
      checkMongoHealth({ connectIfNeeded: false }),
    ]);
    const windowStats = computeSeriesWindowStats(data.series);
    const meta = buildMongoCollectionMetadata(envState, windowStats);
    const liveSample = sampleProcessAndHostResources();
    return res.json({
      ...meta,
      range,
      ...data,
      liveRuntime: {
        collectedAt: liveSample.collectedAt,
        nodeProcess: liveSample.nodeProcess,
        hostContainer: liveSample.hostContainer,
        jobs: getJobQueueStats(),
      },
      mongoHealth: buildRedactedMongoDatabaseDiagnostics(mongoReport),
      mailStatus: buildSafeMailStatusSummary(),
      storageConfig: buildSafeStorageConfigSummary(),
      repoProductionConfig: getRepoProductionConfig(),
    });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to load monitoring overview.');
  }
});

monitoringAdminRouter.get('/resources', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const envState = getMonitoringEnvState();
    const since = rangeToSinceDate(range);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const data = await getMonitoringResourcesMongo(env, since);
    const windowStats = computeSeriesWindowStats(data.samples);
    const meta = buildMongoCollectionMetadata(envState, windowStats);
    return res.json({
      ...meta,
      range,
      ...data,
      current: sampleProcessAndHostResources(),
      jobs: getJobQueueStats(),
      repoProductionConfig: getRepoProductionConfig(),
    });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to load server resource telemetry.');
  }
});

monitoringAdminRouter.get('/users', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const sinceDate = rangeToSinceDate(range).toISOString().slice(0, 10);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const search = String(req.query.search || '').slice(0, 80);
    const statusFilter = String(req.query.status || 'all').slice(0, 20);
    const sortBy = String(req.query.sort || 'status').slice(0, 20);
    const sortDir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
    const page = Math.max(1, Math.min(500, Number(req.query.page || 1) || 1));
    const pageSize = Math.max(10, Math.min(50, Number(req.query.pageSize || 20) || 20));
    const data = await getMonitoringUsersMongo({
      env,
      sinceDate,
      superAdminEmails: getSuperAdminEmails(),
      search,
      statusFilter,
      sortBy,
      sortDir,
      page,
      pageSize,
    });
    const summary = data.users.reduce(
      (acc, u) => {
        acc.apiRequests += Number(u.apiRequests || 0);
        acc.errorRequests += Number(u.errorRequests || 0);
        acc.bytesIn += Number(u.bytesIn || 0);
        acc.bytesOut += Number(u.bytesOut || 0);
        return acc;
      },
      { trackedUsers: data.pagination.totalItems, apiRequests: 0, errorRequests: 0, bytesIn: 0, bytesOut: 0 }
    );
    return res.json({ ...meta, range, ...data, summary });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to load user resource attribution.');
  }
});

monitoringAdminRouter.get('/performance', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const since = rangeToSinceDate(range);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const data = await getMonitoringPerformanceMongo(env, since);
    const allRoutes = [...(data.apiRoutes || []), ...(data.pageRoutes || [])];
    const totalHits = allRoutes.reduce((acc, r) => acc + Number(r.hitCount || 0), 0);
    const totalErrors = allRoutes.reduce((acc, r) => acc + Number(r.error4xx || 0) + Number(r.error5xx || 0), 0);
    const weightedAvgSum = allRoutes.reduce((acc, r) => acc + Number(r.avgMs || 0) * Number(r.hitCount || 0), 0);
    return res.json({
      ...meta,
      range,
      ...data,
      summary: {
        apiRoutesCount: (data.apiRoutes || []).length,
        pageRoutesCount: (data.pageRoutes || []).length,
        totalHits,
        totalErrors,
        errorRatePct: totalHits > 0 ? Math.round((totalErrors / totalHits) * 10000) / 100 : null,
        avgLatencyMs: totalHits > 0 ? Math.round((weightedAvgSum / totalHits) * 10) / 10 : null,
      },
    });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to load page and API performance telemetry.');
  }
});

monitoringAdminRouter.get('/database', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const report = await checkMongoHealth({ connectIfNeeded: false });
    return res.json({
      ...meta,
      database: buildRedactedMongoDatabaseDiagnostics(report),
      repoProductionConfig: getRepoProductionConfig(),
    });
  } catch (err) {
    if (isMongoMonitoringUnavailableError(err)) {
      return res.status(503).json({
        error: 'Monitoring database backend is temporarily unavailable.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    return res.status(500).json({ error: 'Unable to inspect MongoDB diagnostics.' });
  }
});

monitoringAdminRouter.get('/storage', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const storage = await getMonitoringStorageStatsMongo();
    const liveSample = sampleProcessAndHostResources();
    return res.json({
      ...meta,
      storage,
      config: buildSafeStorageConfigSummary(),
      localDisk: liveSample.disk,
    });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to inspect object storage telemetry.');
  }
});

monitoringAdminRouter.get('/network', async (req, res) => {
  try {
    const range = parseMonitoringRange(req.query.range);
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const since = rangeToSinceDate(range);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const data = await getMonitoringNetworkMongo(env, since);
    const totalHits = (data.topRoutes || []).reduce((acc, r) => acc + Number(r.hitCount || 0), 0);
    return res.json({ ...meta, range, ...data, totalHits });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to load network bandwidth telemetry.');
  }
});

monitoringAdminRouter.get('/services', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const [matrix, mongoReport] = await Promise.all([
      getMonitoringServicesSummaryMongo(env),
      checkMongoHealth({ connectIfNeeded: false }),
    ]);
    const jobs = getJobQueueStats();
    const mail = buildSafeMailStatusSummary();
    const storageCfg = buildSafeStorageConfigSummary();
    const payCfg = buildSafePaymentSummary();

    const baseServices = (matrix.services || []).map((svc) => {
      if (svc.name === 'MongoDB Atlas') {
        const dbHealthy = mongoReport.connected && mongoReport.reachable;
        return {
          name: svc.name,
          status: dbHealthy ? 'Healthy' : mongoReport.configured ? 'Degraded' : 'Not Configured',
          latencyMs: mongoReport.latencyMs ?? null,
          summary: dbHealthy
            ? `Connected to ${mongoReport.databaseName || 'MongoDB'}`
            : mongoReport.errorCategory || 'Connection unavailable',
          recentErrors: svc.recentErrors ?? 0,
        };
      }
      if (svc.name === 'Express API') {
        return {
          name: svc.name,
          status: svc.status,
          latencyMs: null,
          summary: `${svc.recentErrors ?? 0} error log(s) in last hour`,
          recentErrors: svc.recentErrors ?? 0,
        };
      }
      return {
        name: svc.name,
        status: svc.status,
        latencyMs: null,
        summary: `${svc.openAlerts ?? 0} open alert(s)`,
        openAlerts: svc.openAlerts ?? 0,
      };
    });

    const enrichedServices = [
      ...baseServices,
      {
        name: 'Background Jobs',
        status: jobs.queuedJobs > 100 ? 'Degraded' : 'Healthy',
        latencyMs: null,
        summary: `${jobs.activeJobs} active · ${jobs.queuedJobs} queued · ${jobs.pendingViewTargets} view target(s) buffered`,
      },
      {
        name: 'Email Delivery (OTP / Reset)',
        status: mail.configured ? 'Configured' : 'Not Configured',
        latencyMs: null,
        summary: mail.configured
          ? `Active provider(s): ${mail.activeProviders.join(', ') || 'configured'}${mail.lastDeliveryErrorCode ? ` · Last error: ${mail.lastDeliveryErrorCode}` : ''}`
          : 'No email API/SMTP credentials configured (BREVO_API_KEY, RESEND_API_KEY, or SMTP)',
      },
      {
        name: 'Object Storage (S3 / R2)',
        status: storageCfg.configured ? 'Configured' : 'Not Configured',
        latencyMs: null,
        summary: storageCfg.configured
          ? `Bucket ${storageCfg.bucket} (${storageCfg.region || 'auto'})`
          : 'External object storage credentials not configured',
      },
      {
        name: 'Payment Gateway (Razorpay)',
        status: payCfg.checkoutAvailable ? 'Operational' : 'Not Configured',
        latencyMs: null,
        summary: `Mode: ${payCfg.mode} · Webhook: ${payCfg.webhookConfigured ? 'configured' : 'not configured'}`,
      },
    ];

    const overallStatus = enrichedServices.some((s) => s.status === 'Down')
      ? 'Outage Detected'
      : enrichedServices.some((s) => s.status === 'Degraded')
      ? 'Degraded'
      : 'Healthy';

    return res.json({
      ...meta,
      backend: matrix.backend,
      checkedAt: matrix.checkedAt,
      overallStatus,
      services: enrichedServices,
      jobs,
    });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to run subsystem health matrix.');
  }
});

monitoringAdminRouter.get('/capacity', async (_req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const env = envState.valid && envState.environment ? envState.environment : null;
    const data = await getMonitoringCapacityStatsMongo(env);
    const liveSample = sampleProcessAndHostResources();
    return res.json({
      ...meta,
      ...data,
      localDisk: liveSample.disk.filesystem,
      repoProductionConfig: getRepoProductionConfig(),
    });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to calculate infrastructure capacity forecast.');
  }
});

monitoringAdminRouter.get('/alerts', async (req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const meta = buildMongoCollectionMetadata(envState);
    const statusFilter = String(req.query.status || 'all').toLowerCase();
    if (!envState.valid || !envState.environment) {
      return res.json({
        ...meta,
        rules: [],
        events: [],
        counts: { open: 0, acknowledged: 0, resolved: 0 },
      });
    }
    const data = await listMonitoringAlertsMongo(envState.environment, statusFilter);
    return res.json({ ...meta, ...data });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to load monitoring alert rules and events.');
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
    const ruleKey = String(req.params.ruleKey || '').trim().slice(0, 64);
    if (!ruleKey) {
      return res.status(400).json({ error: 'Rule key is required.' });
    }
    const result = await updateMonitoringAlertRuleMongo({
      env: envState.environment,
      ruleKey,
      warningThreshold:
        req.body?.warningThreshold !== undefined ? Number(req.body.warningThreshold) : undefined,
      criticalThreshold:
        req.body?.criticalThreshold !== undefined ? Number(req.body.criticalThreshold) : undefined,
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
      actorId: req.user!.id,
      ipAddress: req.ip,
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ message: 'Alert threshold rule updated.', rule: result.rule });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to update alert rule.');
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
    const result = await acknowledgeMonitoringAlertMongo({
      env: envState.environment,
      id,
      actorId: req.user!.id,
      ipAddress: req.ip,
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ message: 'Alert acknowledged.', event: result.event });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to acknowledge alert.');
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
    const result = await resolveMonitoringAlertMongo({
      env: envState.environment,
      id,
      actorId: req.user!.id,
      ipAddress: req.ip,
    });
    if (!result.ok) {
      return res.status(result.status).json({ error: result.error });
    }
    return res.json({ message: 'Alert marked as resolved.', event: result.event });
  } catch (err) {
    return handleMongoMonitoringError(res, err, 'Unable to resolve alert.');
  }
});

monitoringAdminRouter.get('/logs', async (req, res) => {
  try {
    const envState = getMonitoringEnvState();
    const payload = await handleMongoMonitoringLogsQuery({
      query: req.query as Record<string, unknown>,
      envState,
    });
    const inMemoryLogs = payload.logs.length === 0 ? getRecentRingLogs().slice(0, 30) : [];
    return res.json({ ...payload, inMemoryLogs });
  } catch (err) {
    if (isMongoMonitoringUnavailableError(err)) {
      return res.status(503).json({
        error: 'Monitoring database backend is temporarily unavailable.',
        code: 'DB_BACKEND_UNAVAILABLE',
        retryable: true,
      });
    }
    return res.status(500).json({ error: 'Unable to load diagnostic logs.' });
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

const chunkErrorLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Diagnostic rate limit reached.' },
});

const ALLOWED_CHUNK_PHASES = new Set([
  'load_failed',
  'retry_recovered',
  'auto_reload',
  'manual_reload',
  'offline_failure',
  'vite_preload_error',
  'unhandled_rejection',
]);

monitoringVitalsRouter.post('/chunk-error', chunkErrorLimiter, (req, res) => {
  try {
    const body = req.body || {};
    const phaseRaw = String(body.phase || '').trim();
    const phase = ALLOWED_CHUNK_PHASES.has(phaseRaw) ? phaseRaw : 'load_failed';
    const moduleName = String(body.moduleName || 'unknown')
      .replace(/[^A-Za-z0-9._:-]/g, '')
      .slice(0, 60) || 'unknown';
    const rawAssetPath = typeof body.assetPath === 'string' ? body.assetPath.split('?')[0].split('#')[0] : '';
    const safeAssetPath = /^\/assets\/[A-Za-z0-9._/-]+\.(?:js|mjs|css)$/i.test(rawAssetPath)
      ? rawAssetPath.slice(0, 180)
      : null;
    const httpStatus =
      Number.isInteger(body.httpStatus) && body.httpStatus >= 100 && body.httpStatus <= 599
        ? body.httpStatus
        : null;
    const contentType =
      typeof body.contentType === 'string'
        ? body.contentType.replace(/[^A-Za-z0-9/+.;= -]/g, '').slice(0, 80) || null
        : null;
    const buildId = String(body.buildId || 'unknown')
      .replace(/[^A-Za-z0-9._-]/g, '')
      .slice(0, 40) || 'unknown';
    const remoteBuildId =
      typeof body.remoteBuildId === 'string'
        ? body.remoteBuildId.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40) || null
        : null;
    const online = typeof body.online === 'boolean' ? body.online : true;
    const attempt =
      Number.isInteger(body.attempt) && body.attempt >= 1 && body.attempt <= 10 ? body.attempt : 1;
    const recovered = Boolean(body.recovered);
    const route = normalizeVerifiedClientRoute(String(body.route || '/')) || '/';
    const errorKind = String(body.errorKind || 'chunk_load_error')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 40) || 'chunk_load_error';

    recordMonitoringLog({
      severity: recovered ? 'info' : 'warn',
      service: 'frontend',
      category: 'chunk_load',
      code: errorKind.toUpperCase(),
      message: `Dynamic module ${phase} (${moduleName}) route=${route} build=${buildId}${remoteBuildId ? ` remote=${remoteBuildId}` : ''}${safeAssetPath ? ` asset=${safeAssetPath}` : ''}${httpStatus ? ` status=${httpStatus}` : ''}${contentType ? ` type=${contentType}` : ''} online=${online} attempt=${attempt}`,
    });

    return res.json({ ok: true });
  } catch {
    return res.status(400).json({ error: 'Invalid chunk diagnostic payload.' });
  }
});
