/**
 * Complete MongoDB Implementation Plan for the 12 Remaining PG-Only Monitoring Endpoints.
 *
 * `GET /api/admin/monitoring/database` and `GET /api/admin/monitoring/logs` are already
 * MongoDB-capable in `src/routes/monitoring.ts`. The 12 endpoints below currently return
 * HTTP 503 `MONITORING_OPERATION_PG_ONLY` when `DB_MONITORING_BACKEND=mongodb`.
 */

export interface MonitoringEndpointParitySpec {
  id: number;
  method: 'GET' | 'PATCH' | 'POST';
  path: string;
  currentMongoStatus: 'PG_ONLY_503' | 'MONGO_READY';
  mongoCollections: string[];
  implementationStrategy: string;
  privacyOrSecurityInvariant: string;
  requiredTests: string[];
}

export const MONITORING_PG_ONLY_PARITY_PLAN: readonly MonitoringEndpointParitySpec[] = [
  {
    id: 1,
    method: 'GET',
    path: '/api/admin/monitoring/overview',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: [
      'monitoring_system_snapshots',
      'monitoring_telemetry_rollups',
      'monitoring_alert_events',
      'monitoring_logs',
    ],
    implementationStrategy:
      'Replace PG snapshot/rollup queries with indexed Mongo queries filtered by `{ environment, recordedAt/bucketHour >= since }`, computing KPI cards, open alert counts, and recent error summary in memory/aggregation.',
    privacyOrSecurityInvariant: 'Admin-only; never expose raw credentials, URIs, or Super Admin activity.',
    requiredTests: ['Range filter (1h/24h/7d)', 'Environment scoping', 'Empty-collection safe defaults'],
  },
  {
    id: 2,
    method: 'GET',
    path: '/api/admin/monitoring/resources',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_system_snapshots'],
    implementationStrategy:
      'Query `monitoring_system_snapshots` sorted ascending by `recordedAt` for CPU, RSS/heap memory, event loop lag, and active handles time-series charts.',
    privacyOrSecurityInvariant: 'Admin-only; redact host-level secrets from metadata.',
    requiredTests: ['Time-series ordering', 'Missing snapshot fallback', 'Environment isolation'],
  },
  {
    id: 3,
    method: 'GET',
    path: '/api/admin/monitoring/users',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_user_daily_usage', 'users', 'user_daily_visits'],
    implementationStrategy:
      'Aggregate `monitoring_user_daily_usage` by `userId` within the requested date range, `$lookup` minimal safe user projection (excluding `passwordHash` and Super Admin rows), then filter/sort/paginate.',
    privacyOrSecurityInvariant: 'Strict Primary Super Admin privacy shield — exclude Super Admin userId from attribution.',
    requiredTests: ['Super Admin excluded', 'Search/status filter & pagination', 'Sort asc/desc stability'],
  },
  {
    id: 4,
    method: 'GET',
    path: '/api/admin/monitoring/performance',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_telemetry_rollups'],
    implementationStrategy:
      'Aggregate `monitoring_telemetry_rollups` by `(kind, routeKey, method)` summing counters and merging `histogramJson` latency buckets to calculate p50/p95/p99 and error rates.',
    privacyOrSecurityInvariant: 'Verified normalized route keys only (no raw query strings or tokens).',
    requiredTests: ['API vs hard_load vs spa_transition grouping', 'Zero-request safe division', 'Histogram percentile accuracy'],
  },
  {
    id: 5,
    method: 'GET',
    path: '/api/admin/monitoring/storage',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['content_files', 'monitoring_system_snapshots'],
    implementationStrategy:
      'Reuse S3/Tigris probe logic (DB-agnostic) and replace PG `content_files` total size/count SQL with Mongo `$group` aggregation over `content_files.sizeBytes`.',
    privacyOrSecurityInvariant: 'Never return S3 secret keys, access key IDs, or signed private URLs.',
    requiredTests: ['Empty content_files aggregation', 'Missing S3 env graceful response', 'Quota percentage clamp'],
  },
  {
    id: 6,
    method: 'GET',
    path: '/api/admin/monitoring/network',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_telemetry_rollups', 'monitoring_system_snapshots'],
    implementationStrategy:
      'Query `monitoring_telemetry_rollups` and snapshots by `environment` and `range` to produce inbound/outbound bandwidth trends and top route byte consumers.',
    privacyOrSecurityInvariant: 'Aggregate route-level metrics only; no client IP exposure.',
    requiredTests: ['Range scoping', 'Environment isolation', 'Zero-traffic baseline'],
  },
  {
    id: 7,
    method: 'GET',
    path: '/api/admin/monitoring/services',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_logs', 'monitoring_alert_events'],
    implementationStrategy:
      'Run live Mongo health probe (`checkMongoHealth`), existing non-DB service probes (storage/email/payment config), and recent error counts from `monitoring_logs` / open `monitoring_alert_events`.',
    privacyOrSecurityInvariant: 'Boolean/latency/category health only; never print API keys or connection strings.',
    requiredTests: ['Mongo degraded state reported as warning/down', 'No secret leakage in probe messages'],
  },
  {
    id: 8,
    method: 'GET',
    path: '/api/admin/monitoring/capacity',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_system_snapshots', 'content_files', 'contents', 'users'],
    implementationStrategy:
      'Combine Mongo `dbStats` (storage/index/dataSize), `countDocuments()` on core collections, `content_files` byte sum, and snapshot growth slope for forecast days remaining.',
    privacyOrSecurityInvariant: 'Admin-only; handle Atlas M0 512 MB cap cleanly when hosting quota env is unset.',
    requiredTests: ['Linear growth forecast edge cases', 'Zero-growth no Infinity/NaN', 'dbStats permission fallback'],
  },
  {
    id: 9,
    method: 'GET',
    path: '/api/admin/monitoring/alerts',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_alert_rules', 'monitoring_alert_events'],
    implementationStrategy:
      'Port `ensureAlertRulesSeededMongo(env)` using idempotent upserts keyed on `(environment, ruleKey)`, query rules sorted by `id`, query latest 200 events sorted by `createdAt desc`, return status filter + counts.',
    privacyOrSecurityInvariant: 'Strict `MONITORING_ENV` validation; fail closed with empty state when invalid.',
    requiredTests: ['Idempotent default rule seeding', 'Status filter & counts accuracy', 'Invalid env returns empty lists'],
  },
  {
    id: 10,
    method: 'PATCH',
    path: '/api/admin/monitoring/alerts/rules/:ruleKey',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_alert_rules', 'audit_logs'],
    implementationStrategy:
      'Validate finite thresholds (`0 <= warning <= critical <= 1_000_000`), `findOneAndUpdate` on `{ environment, ruleKey }`, and write audit record via Mongo `audit_logs` repository with sequence ID.',
    privacyOrSecurityInvariant: 'Admin-only; reject cross-environment updates; preserve immutable audit trail.',
    requiredTests: ['404 on unknown ruleKey', '400 when critical < warning', '409 on invalid MONITORING_ENV', 'Audit log written'],
  },
  {
    id: 11,
    method: 'POST',
    path: '/api/admin/monitoring/alerts/:id/acknowledge',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_alert_events', 'audit_logs'],
    implementationStrategy:
      'Fetch event by `{ id, environment }`, reject 404 or 400 if already `resolved`, update `{ status: "acknowledged", acknowledgedBy, acknowledgedAt }`, and append Mongo `audit_logs` entry.',
    privacyOrSecurityInvariant: 'Admin-only; enforce environment isolation and status transition guard.',
    requiredTests: ['400 on resolved alert', '404 on cross-env ID', 'Valid transition + audit entry'],
  },
  {
    id: 12,
    method: 'POST',
    path: '/api/admin/monitoring/alerts/:id/resolve',
    currentMongoStatus: 'PG_ONLY_503',
    mongoCollections: ['monitoring_alert_events', 'audit_logs'],
    implementationStrategy:
      'Fetch event by `{ id, environment }`, update `{ status: "resolved", resolvedBy, resolvedAt }`, and append Mongo `audit_logs` entry.',
    privacyOrSecurityInvariant: 'Admin-only; enforce environment isolation.',
    requiredTests: ['400 on invalid ID', '404 on unknown/cross-env ID', 'Valid transition + audit entry'],
  },
];

export const MONITORING_MONGO_READY_ENDPOINTS = [
  { method: 'GET' as const, path: '/api/admin/monitoring/database' },
  { method: 'GET' as const, path: '/api/admin/monitoring/logs' },
];

export function getMonitoringParitySummary() {
  return {
    totalAdminEndpoints:
      MONITORING_MONGO_READY_ENDPOINTS.length + MONITORING_PG_ONLY_PARITY_PLAN.length,
    mongoReadyCount: MONITORING_MONGO_READY_ENDPOINTS.length,
    pgOnlyCount: MONITORING_PG_ONLY_PARITY_PLAN.length,
    targetPhase: 'Phase 5E (before Phase 6 PG removal)',
    endpoints: MONITORING_PG_ONLY_PARITY_PLAN,
  };
}
