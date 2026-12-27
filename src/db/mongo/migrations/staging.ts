import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { MongoClient, type Db, type MongoClientOptions } from 'mongodb';
import { ALL_MONGO_COLLECTION_NAMES } from '../collections.ts';
import { classifyMongoError, validateMongoUri } from '../config.ts';
import { MONGO_INDEX_DEFINITIONS } from '../indexes.ts';
import { MONGO_VALIDATORS } from '../validators.ts';
import { KNOWN_PROD_PG_DB_ID, redactMigrationText } from './config.ts';
import { validateMappingRegistry } from './mapping.ts';
import type { DryRunResult, MigrationStatusVerdict } from './types.ts';

/**
 * Phase 5C — Isolated Staging Separation, Read-Only MongoDB Compatibility Probe,
 * Document Size & Capacity Analysis, and Backup/Rollback Documentation Models.
 *
 * - Strictly read-only. Never writes documents, collections, or indexes.
 * - Never exposes connection strings, credentials, or raw secrets.
 * - Never trusts a database name merely containing "staging" as proof of isolation.
 */

export const MONGO_MAX_BSON_BYTES = 16 * 1024 * 1024;
export const MONGO_WARN_BSON_BYTES = 12 * 1024 * 1024;

export interface StagingIsolationCheckResult {
  isolated: boolean;
  status: 'PASS' | 'BLOCKED';
  usesDedicatedMigrationVars: boolean;
  reasons: string[];
  checks: {
    noProductionNodeEnv: boolean;
    noProductionMonitoringEnv: boolean;
    noRenderProductionFlag: boolean;
    dedicatedSourcePgConfigured: boolean;
    dedicatedTargetMongoConfigured: boolean;
    distinctFromAppRuntimeUrls: boolean;
    distinctMongoDbName: boolean;
    noKnownProdPgId: boolean;
    noProdOrLiveDbName: boolean;
    allAppBackendsDefaultPostgres: boolean;
  };
}

function extractDbNameFromPgUrl(url: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.pathname.replace(/^\/+/, '').trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

function extractHostFromUri(uri: string): string | null {
  if (!uri) return null;
  try {
    const parsed = new URL(uri);
    return parsed.host.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function validateStagingIsolation(options: {
  env?: NodeJS.ProcessEnv;
  knownProdPgUrl?: string;
  knownProdMongoUri?: string;
  knownProdMongoDbName?: string;
} = {}): StagingIsolationCheckResult {
  const env = options.env ?? process.env;
  const reasons: string[] = [];

  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const monitoringEnv = String(env.MONITORING_ENV || '').trim().toLowerCase();
  const renderFlag = String(env.RENDER || '').trim().toLowerCase();

  const noProductionNodeEnv = nodeEnv !== 'production';
  if (!noProductionNodeEnv) reasons.push('NODE_ENV is set to production.');

  const noProductionMonitoringEnv = monitoringEnv !== 'production' && monitoringEnv !== 'prod';
  if (!noProductionMonitoringEnv) reasons.push(`MONITORING_ENV is "${monitoringEnv}".`);

  const noRenderProductionFlag = renderFlag !== 'true';
  if (!noRenderProductionFlag) reasons.push('RENDER=true environment detected.');

  // Require dedicated migration vars — never silently reuse runtime DATABASE_URL / MONGODB_URI.
  const srcPg = String(env.MIGRATION_SOURCE_PG_URL || '').trim();
  const dstMongo = String(env.MIGRATION_TARGET_MONGO_URI || '').trim();
  const dstMongoDb = String(env.MIGRATION_TARGET_MONGO_DB || '').trim().toLowerCase();
  const appPg = String(env.DATABASE_URL || '').trim();
  const appMongo = String(env.MONGODB_URI || '').trim();
  const appMongoDb = String(env.MONGODB_DB_NAME || '').trim().toLowerCase();

  const dedicatedSourcePgConfigured = Boolean(srcPg && !/STAGING_POSTGRES_READ_ONLY_URL/i.test(srcPg));
  const dedicatedTargetMongoConfigured = Boolean(dstMongo && !/STAGING_MONGODB_URI/i.test(dstMongo) && dstMongoDb);
  const usesDedicatedMigrationVars = dedicatedSourcePgConfigured || dedicatedTargetMongoConfigured;

  if (!dedicatedSourcePgConfigured) {
    reasons.push('Dedicated MIGRATION_SOURCE_PG_URL is not configured (refusing automatic reuse of runtime DATABASE_URL).');
  }
  if (!dedicatedTargetMongoConfigured) {
    reasons.push('Dedicated MIGRATION_TARGET_MONGO_URI / MIGRATION_TARGET_MONGO_DB is not configured (refusing automatic reuse of runtime MONGODB_URI).');
  }

  let distinctFromAppRuntimeUrls = true;
  if (srcPg && appPg && srcPg === appPg && nodeEnv !== 'test') {
    distinctFromAppRuntimeUrls = false;
    reasons.push('MIGRATION_SOURCE_PG_URL matches runtime DATABASE_URL; credential separation cannot be proven.');
  }
  if (dstMongo && appMongo && dstMongo === appMongo && nodeEnv !== 'test') {
    distinctFromAppRuntimeUrls = false;
    reasons.push('MIGRATION_TARGET_MONGO_URI matches runtime MONGODB_URI; cluster separation cannot be proven.');
  }
  if (options.knownProdPgUrl && srcPg) {
    if (srcPg === options.knownProdPgUrl) {
      distinctFromAppRuntimeUrls = false;
      reasons.push('MIGRATION_SOURCE_PG_URL matches known Production PostgreSQL URL.');
    }
    const pHost = extractHostFromUri(options.knownProdPgUrl);
    const sHost = extractHostFromUri(srcPg);
    if (pHost && sHost && pHost === sHost) {
      distinctFromAppRuntimeUrls = false;
      reasons.push('MIGRATION_SOURCE_PG_URL shares the same host as Production PostgreSQL.');
    }
  }
  if (options.knownProdMongoUri && dstMongo) {
    if (dstMongo === options.knownProdMongoUri) {
      distinctFromAppRuntimeUrls = false;
      reasons.push('MIGRATION_TARGET_MONGO_URI matches known Production MongoDB URI.');
    }
    const pHost = extractHostFromUri(options.knownProdMongoUri);
    const dHost = extractHostFromUri(dstMongo);
    if (pHost && dHost && pHost === dHost) {
      distinctFromAppRuntimeUrls = false;
      reasons.push('MIGRATION_TARGET_MONGO_URI shares the same host as Production MongoDB.');
    }
  }

  let distinctMongoDbName = true;
  if (options.knownProdMongoDbName && dstMongoDb && dstMongoDb === options.knownProdMongoDbName.trim().toLowerCase()) {
    distinctMongoDbName = false;
    reasons.push('Target MongoDB database name matches Production database name.');
  }
  if (appMongoDb && dstMongoDb && appMongoDb === dstMongoDb && nodeEnv !== 'test') {
    distinctMongoDbName = false;
    reasons.push('MIGRATION_TARGET_MONGO_DB matches runtime MONGODB_DB_NAME.');
  }

  const combinedPgUrls = [srcPg, appPg, options.knownProdPgUrl ? '' : ''].filter(Boolean);
  const noKnownProdPgId = combinedPgUrls.every((u) => !u.includes(KNOWN_PROD_PG_DB_ID));
  if (!noKnownProdPgId) {
    reasons.push('Known Production PostgreSQL database identifier detected.');
  }

  const srcPgDbName = extractDbNameFromPgUrl(srcPg);
  const hasProdDbToken = (name: string | null) => Boolean(name && (name.includes('prod') || name.includes('live')));
  const noProdOrLiveDbName = !hasProdDbToken(dstMongoDb) && !hasProdDbToken(srcPgDbName);
  if (!noProdOrLiveDbName) {
    reasons.push('Target or source database name contains "prod" or "live".');
  }

  // Verify none of the 10 backend flags switched off postgres during Phase 5C
  const backendFlags = [
    'DB_AUTH_BACKEND',
    'DB_CATALOG_BACKEND',
    'DB_CONTENT_BACKEND',
    'DB_SEARCH_BACKEND',
    'DB_COMMUNITY_BACKEND',
    'DB_ADMIN_BACKEND',
    'DB_FINANCE_BACKEND',
    'DB_ANALYTICS_BACKEND',
    'DB_DISCOVERY_BACKEND',
    'DB_MONITORING_BACKEND',
  ];
  const nonPgFlags = backendFlags.filter((k) => {
    const v = String(env[k] || '').trim().toLowerCase();
    return v !== '' && v !== 'postgres' && v !== 'pg';
  });
  const allAppBackendsDefaultPostgres = nonPgFlags.length === 0;
  if (!allAppBackendsDefaultPostgres) {
    reasons.push(`Application backend flag(s) not set to postgres during Phase 5C: ${nonPgFlags.join(', ')}`);
  }

  // Also reject ambiguous NODE_ENV if empty in non-local staging check
  if (nodeEnv === 'prod' || nodeEnv === 'live') {
    reasons.push(`Ambiguous/production-like NODE_ENV="${nodeEnv}" is refused.`);
  }

  const isolated = reasons.length === 0;
  return {
    isolated,
    status: isolated ? 'PASS' : 'BLOCKED',
    usesDedicatedMigrationVars,
    reasons,
    checks: {
      noProductionNodeEnv,
      noProductionMonitoringEnv,
      noRenderProductionFlag,
      dedicatedSourcePgConfigured,
      dedicatedTargetMongoConfigured,
      distinctFromAppRuntimeUrls,
      distinctMongoDbName,
      noKnownProdPgId,
      noProdOrLiveDbName,
      allAppBackendsDefaultPostgres,
    },
  };
}

export interface MongoCompatibilityReport {
  totalCollectionsRegistered: number;
  mappedDomainCollections: number;
  infrastructureOnlyCollections: readonly string[];
  missingMappings: string[];
  duplicateMappings: string[];
  validatorCount: number;
  totalIndexes: number;
  uniqueIndexes: number;
  ttlIndexes: number;
  partialIndexes: number;
  unsupportedIndexOptions: string[];
  liveProbeExecuted: boolean;
  readOnlyGuaranteed: true;
  writesPerformed: false;
  serverVersion: string;
  topology: string;
  databaseName: string;
  visibleCollectionsCount: number | null;
  transactionCapability: 'READ_ONLY_METADATA_CHECKED' | 'NOT TESTED';
  writeTransactionTestStatus: 'NOT TESTED';
  latencyMs: number | null;
  status: MigrationStatusVerdict;
  errorMessage?: string;
}

/**
 * Inspects local schema/validator/index compatibility AND optionally runs strictly
 * read-only metadata commands (`ping`, `buildInfo`, `hello`, `listCollections`) on
 * an explicitly injected isolated staging MongoDB Db handle.
 */
export async function inspectMongoStagingReadOnly(options?: {
  db?: Db;
  databaseName?: string;
}): Promise<MongoCompatibilityReport> {
  const registry = validateMappingRegistry();
  const unsupportedIndexOptions: string[] = [];

  for (const spec of MONGO_INDEX_DEFINITIONS) {
    if (!spec.name || !spec.keys || Object.keys(spec.keys).length === 0) {
      unsupportedIndexOptions.push(`${spec.collection}.${spec.name || 'unnamed'}`);
    }
    if (spec.expireAfterSeconds !== undefined && (spec.expireAfterSeconds < 0 || !Number.isFinite(spec.expireAfterSeconds))) {
      unsupportedIndexOptions.push(`${spec.collection}.${spec.name}:invalid_ttl`);
    }
  }

  const base: MongoCompatibilityReport = {
    totalCollectionsRegistered: ALL_MONGO_COLLECTION_NAMES.length,
    mappedDomainCollections: registry.mappedDomainTables,
    infrastructureOnlyCollections: registry.infrastructureOnlyCollections,
    missingMappings: registry.missingMappings,
    duplicateMappings: [...registry.duplicatePgTables, ...registry.duplicateMongoCollections],
    validatorCount: Object.keys(MONGO_VALIDATORS).length,
    totalIndexes: MONGO_INDEX_DEFINITIONS.length,
    uniqueIndexes: MONGO_INDEX_DEFINITIONS.filter((i) => i.unique).length,
    ttlIndexes: MONGO_INDEX_DEFINITIONS.filter((i) => typeof i.expireAfterSeconds === 'number').length,
    partialIndexes: MONGO_INDEX_DEFINITIONS.filter((i) => Boolean(i.partialFilterExpression)).length,
    unsupportedIndexOptions,
    liveProbeExecuted: false,
    readOnlyGuaranteed: true,
    writesPerformed: false,
    serverVersion: 'NOT CONNECTED',
    topology: 'NOT CONNECTED',
    databaseName: options?.databaseName ?? 'NOT CONFIGURED',
    visibleCollectionsCount: null,
    transactionCapability: 'NOT TESTED',
    writeTransactionTestStatus: 'NOT TESTED',
    latencyMs: null,
    status:
      registry.ok && unsupportedIndexOptions.length === 0 ? 'PASS' : 'BLOCKER',
  };

  if (!options?.db) {
    return base;
  }

  const t0 = performance.now();
  try {
    await options.db.command({ ping: 1 });
    const buildInfo = (await options.db.command({ buildInfo: 1 })) as { version?: string };
    const hello = (await options.db.command({ hello: 1 })) as {
      setName?: string;
      msg?: string;
      logicalSessionTimeoutMinutes?: number;
    };
    const collections = await options.db.listCollections({}, { nameOnly: true }).toArray();

    return {
      ...base,
      liveProbeExecuted: true,
      serverVersion: String(buildInfo?.version || 'UNKNOWN'),
      topology: hello?.setName
        ? `replica-set:${hello.setName}`
        : hello?.msg === 'isdbgrid'
        ? 'sharded-cluster'
        : 'standalone',
      databaseName: options.db.databaseName || base.databaseName,
      visibleCollectionsCount: collections.length,
      transactionCapability:
        typeof hello?.logicalSessionTimeoutMinutes === 'number' && (hello.setName || hello.msg === 'isdbgrid')
          ? 'READ_ONLY_METADATA_CHECKED'
          : 'NOT TESTED',
      writeTransactionTestStatus: 'NOT TESTED',
      latencyMs: Math.round(performance.now() - t0),
      status:
        registry.ok && unsupportedIndexOptions.length === 0 ? 'PASS' : 'BLOCKER',
    };
  } catch (err) {
    return {
      ...base,
      liveProbeExecuted: true,
      latencyMs: Math.round(performance.now() - t0),
      status: 'BLOCKER',
      errorMessage: redactMigrationText(err),
    };
  }
}

export interface CapacityAnalysisReport {
  isEstimate: true;
  estimatedCollectionBytes: number;
  estimatedIndexOverheadBytes: number;
  estimatedTotalStorageBytes: number;
  estimatedWorkingMemoryBytes: number;
  estimatedTotalBatches: number;
  largestCollections: Array<{ collection: string; rows: number; bytes: number; avgBytes: number }>;
  documentsApproachingBsonLimit: Array<{ table: string; bytes: number }>;
  documentsExceedingBsonLimit: Array<{ table: string; bytes: number }>;
  clusterStorageCapacityBytes: number | null;
  storageSufficient: boolean | null;
  estimatedDurationNote: string;
  status: MigrationStatusVerdict;
  blockers: string[];
  warnings: string[];
}

export function analyzeStagingCapacity(
  dryRun: DryRunResult,
  options?: {
    clusterStorageCapacityBytes?: number | null;
    largestRowBytesByTable?: Record<string, number>;
    indexOverheadMultiplier?: number;
  }
): CapacityAnalysisReport {
  const multiplier = options?.indexOverheadMultiplier ?? 0.35;
  const estimatedCollectionBytes = dryRun.totalEstimatedBytes;
  const estimatedIndexOverheadBytes = Math.round(estimatedCollectionBytes * multiplier);
  const estimatedTotalStorageBytes = estimatedCollectionBytes + estimatedIndexOverheadBytes;

  const largestCollections = [...dryRun.tableSummaries]
    .sort((a, b) => b.estimatedTotalBytes - a.estimatedTotalBytes)
    .slice(0, 10)
    .map((t) => ({
      collection: t.mongoCollection,
      rows: t.validRows,
      bytes: t.estimatedTotalBytes,
      avgBytes: t.estimatedAvgDocBytes,
    }));

  const estimatedTotalBatches = dryRun.tableSummaries.reduce((sum, t) => sum + t.estimatedBatches, 0);
  const estimatedWorkingMemoryBytes = Math.max(
    16 * 1024 * 1024,
    dryRun.batchSize *
      Math.max(
        512,
        ...dryRun.tableSummaries.map((t) => t.estimatedAvgDocBytes || 0)
      ) *
      4
  );

  const documentsApproachingBsonLimit: Array<{ table: string; bytes: number }> = [];
  const documentsExceedingBsonLimit: Array<{ table: string; bytes: number }> = [];
  const blockers: string[] = [];
  const warnings: string[] = [];

  for (const [table, bytes] of Object.entries(options?.largestRowBytesByTable ?? {})) {
    if (bytes >= MONGO_MAX_BSON_BYTES) {
      documentsExceedingBsonLimit.push({ table, bytes });
      blockers.push(`Table "${table}" contains a document (${bytes} bytes) exceeding MongoDB's 16 MiB BSON limit.`);
    } else if (bytes >= MONGO_WARN_BSON_BYTES) {
      documentsApproachingBsonLimit.push({ table, bytes });
      warnings.push(`Table "${table}" contains a document (${bytes} bytes) approaching MongoDB's 16 MiB BSON limit.`);
    }
  }

  const capacityBytes = options?.clusterStorageCapacityBytes ?? null;
  let storageSufficient: boolean | null = null;
  if (capacityBytes !== null && capacityBytes > 0) {
    storageSufficient = estimatedTotalStorageBytes <= capacityBytes * 0.8;
    if (!storageSufficient) {
      blockers.push(
        `Estimated total storage (${estimatedTotalStorageBytes} bytes) exceeds 80% safe threshold of available staging capacity (${capacityBytes} bytes).`
      );
    }
  } else {
    warnings.push('Staging cluster storage capacity is UNKNOWN (no live staging cluster inspected).');
  }

  const status: MigrationStatusVerdict = !dryRun.sourceAvailable
    ? 'SOURCE DATA NOT AVAILABLE'
    : blockers.length > 0
    ? 'BLOCKER'
    : warnings.length > 0
    ? 'WARNING'
    : 'PASS';

  return {
    isEstimate: true,
    estimatedCollectionBytes,
    estimatedIndexOverheadBytes,
    estimatedTotalStorageBytes,
    estimatedWorkingMemoryBytes,
    estimatedTotalBatches,
    largestCollections,
    documentsApproachingBsonLimit,
    documentsExceedingBsonLimit,
    clusterStorageCapacityBytes: capacityBytes,
    storageSufficient,
    estimatedDurationNote:
      'ESTIMATE ONLY — No live staging benchmark executed. Actual duration depends on network RTT, Atlas tier IOPS, batch size, and index build latency.',
    status,
    blockers,
    warnings,
  };
}

export function buildBackupAndRollbackPlan() {
  return {
    sourceBackupPlan: {
      recommendedFormat: 'pg_dump -Fc (custom format, schema + data + sequences)',
      requiredMetadata: [
        'SHA-256 checksum',
        'PostgreSQL major/minor version',
        'Schema version / git commit',
        'Database timezone',
        'Export UTC timestamp',
        'Row counts per table (45 tables)',
      ],
      operatorCommandTemplate:
        'pg_dump -Fc --no-owner --no-acl -f scholarpress_staging_snapshot.dump "$STAGING_PG_READ_ONLY_URL" && sha256sum scholarpress_staging_snapshot.dump',
    },
    stagingMongoBackupPlan: {
      status: 'PENDING_STAGING_PROVISIONING',
      notes: [
        'Atlas M0 free tier does NOT include automated continuous cloud backups or point-in-time recovery.',
        'Use manual mongodump/export before any destructive staging test or provision a backup-capable tier for PITR.',
      ],
    },
    restoreTestPlan: {
      status: 'NOT TESTED (requires separate approval and isolated target)',
      steps: [
        'Restore pg_dump -Fc into a brand-new empty isolated PostgreSQL instance.',
        'Verify all 45 tables, sequence floors, and checksums without overwriting any existing DB.',
      ],
    },
    rollbackStages: {
      beforeMongoWrites: 'PostgreSQL remains sole source of truth; zero cutover has occurred. Rollback is a no-op.',
      duringStagingMigration:
        'Halt batch runner, keep source snapshot and checkpoint ledger intact, do not flip any DB_*_BACKEND flag away from postgres.',
      afterFutureCutover:
        'Automatic reverse synchronization from MongoDB to PostgreSQL does NOT exist. Switching DB_*_BACKEND flags back to postgres after MongoDB accepts writes risks losing new users, content, payments, purchases, refunds, wallet ledger entries, withdrawals, comments, likes, and analytics events. Any post-cutover rollback requires an approved write freeze and manual forward-reconciliation runbook.',
    },
    automaticReverseSyncExists: false,
  };
}

export const EXPECTED_STAGING_MONGO_DB = 'scholarpress_staging';
export const DEFAULT_STAGING_ENV_FILE = '.env.staging.local';

export interface LoadStagingEnvResult {
  loaded: boolean;
  keysLoadedCount: number;
}

/**
 * Safely loads optional local staging env vars (default `.env.staging.local`)
 * without overwriting already-set shell environment variables and without
 * printing any variable values, URIs, or credentials.
 */
export function loadStagingEnvFileIfPresent(options?: {
  filePath?: string;
  env?: NodeJS.ProcessEnv;
}): LoadStagingEnvResult {
  const filePath = options?.filePath ?? path.resolve(process.cwd(), DEFAULT_STAGING_ENV_FILE);
  const env = options?.env ?? process.env;

  if (!fs.existsSync(filePath)) {
    return { loaded: false, keysLoadedCount: 0 };
  }

  const parsed = dotenv.parse(fs.readFileSync(filePath, 'utf8'));
  let keysLoadedCount = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined) {
      env[key] = value;
      keysLoadedCount += 1;
    }
  }
  return { loaded: true, keysLoadedCount };
}

const OVERBROAD_ADMIN_ROLES = new Set([
  'root',
  'dbAdminAnyDatabase',
  'readWriteAnyDatabase',
  'userAdminAnyDatabase',
  'clusterAdmin',
  'atlasAdmin',
]);

export interface StagingMongoConnectionValidationResult {
  status: 'VERIFIED' | 'BLOCKED' | 'FAILED';
  configured: boolean;
  connected: boolean;
  readOnlyGuaranteed: true;
  writesPerformed: false;
  targetHost: string | null;
  targetDatabase: string | null;
  serverVersion: string | null;
  topology: string | null;
  visibleCollectionsCount: number | null;
  transactionMetadataReady: boolean | null;
  authenticatedRoles: Array<{ role: string; db: string }>;
  roleWarnings: string[];
  errorCategory: string | null;
  message: string;
}

function extractSafeHostname(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    return parsed.hostname ? parsed.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Strictly read-only MongoDB Atlas staging validation.
 * - Uses ONLY `MIGRATION_TARGET_MONGO_URI` and `MIGRATION_TARGET_MONGO_DB`.
 * - Never falls back to `MONGODB_URI` or `DATABASE_URL`.
 * - Never prints credentials, usernames, passwords, or full URIs.
 * - Refuses Production indicators, placeholder URIs, and enabled Mongo backend flags.
 * - Runs read-only metadata commands only (`ping`, `buildInfo`, `hello`, `connectionStatus`, `listCollections`).
 */
export async function validateStagingMongoTargetConnection(options?: {
  env?: NodeJS.ProcessEnv;
  clientFactory?: (uri: string, opts: MongoClientOptions) => MongoClient;
  timeoutMs?: number;
}): Promise<StagingMongoConnectionValidationResult> {
  const env = options?.env ?? process.env;
  const rawUri = String(env.MIGRATION_TARGET_MONGO_URI || '').trim();
  const dbName = String(env.MIGRATION_TARGET_MONGO_DB || '').trim();

  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const monitoringEnv = String(env.MONITORING_ENV || '').trim().toLowerCase();
  const renderFlag = String(env.RENDER || '').trim().toLowerCase();

  const failBlocked = (msg: string, errorCategory = 'SAFETY_GATE_BLOCKED', targetDatabase: string | null = dbName || null): StagingMongoConnectionValidationResult => ({
    status: 'BLOCKED',
    configured: Boolean(rawUri),
    connected: false,
    readOnlyGuaranteed: true,
    writesPerformed: false,
    targetHost: null,
    targetDatabase,
    serverVersion: null,
    topology: null,
    visibleCollectionsCount: null,
    transactionMetadataReady: null,
    authenticatedRoles: [],
    roleWarnings: [],
    errorCategory,
    message: redactMigrationText(msg),
  });

  if (nodeEnv === 'production' || nodeEnv === 'prod' || nodeEnv === 'live') {
    return failBlocked(`Refusing staging validation under NODE_ENV="${nodeEnv}".`);
  }
  if (monitoringEnv === 'production' || monitoringEnv === 'prod') {
    return failBlocked(`Refusing staging validation under MONITORING_ENV="${monitoringEnv}".`);
  }
  if (renderFlag === 'true') {
    return failBlocked('Refusing staging validation when RENDER=true.');
  }

  const globalBackend = String(env.DB_BACKEND || '').trim().toLowerCase();
  if (globalBackend !== '' && globalBackend !== 'postgres' && globalBackend !== 'pg') {
    return failBlocked(
      `Refusing staging validation while global DB_BACKEND override is non-postgres: "${globalBackend}".`
    );
  }

  const backendFlags = [
    'DB_AUTH_BACKEND',
    'DB_CATALOG_BACKEND',
    'DB_CONTENT_BACKEND',
    'DB_SEARCH_BACKEND',
    'DB_COMMUNITY_BACKEND',
    'DB_ADMIN_BACKEND',
    'DB_FINANCE_BACKEND',
    'DB_ANALYTICS_BACKEND',
    'DB_DISCOVERY_BACKEND',
    'DB_MONITORING_BACKEND',
  ];
  const nonPgFlags = backendFlags.filter((k) => {
    const v = String(env[k] || '').trim().toLowerCase();
    return v !== '' && v !== 'postgres' && v !== 'pg';
  });
  if (nonPgFlags.length > 0) {
    return failBlocked(
      `Refusing staging validation while application backend flag(s) are non-postgres: ${nonPgFlags.join(', ')}`
    );
  }

  if (!rawUri) {
    return failBlocked(
      'MIGRATION_TARGET_MONGO_URI is not set. Refusing fallback to runtime MONGODB_URI.',
      'NOT_CONFIGURED'
    );
  }
  if (/STAGING_MONGODB_URI|<|>/i.test(rawUri)) {
    return failBlocked(
      'MIGRATION_TARGET_MONGO_URI still contains a placeholder value. Replace it locally in Git-ignored .env.staging.local after rotating your password.',
      'INVALID_URI'
    );
  }

  const uriCheck = validateMongoUri(rawUri);
  if (!uriCheck.valid) {
    return failBlocked(uriCheck.reason || 'Invalid MIGRATION_TARGET_MONGO_URI format.', 'INVALID_URI');
  }

  const runtimeMongoUri = String(env.MONGODB_URI || '').trim();
  if (runtimeMongoUri && rawUri === runtimeMongoUri && nodeEnv !== 'test') {
    return failBlocked(
      'MIGRATION_TARGET_MONGO_URI matches runtime MONGODB_URI; isolated staging separation cannot be proven.'
    );
  }

  if (!dbName) {
    return failBlocked('MIGRATION_TARGET_MONGO_DB is not set.', 'NOT_CONFIGURED');
  }
  const dbLower = dbName.toLowerCase();
  if (dbLower.includes('prod') || dbLower.includes('live')) {
    return failBlocked(`Target database name "${dbName}" indicates production/live.`);
  }
  if (dbName !== EXPECTED_STAGING_MONGO_DB) {
    return failBlocked(
      `Target database name "${dbName}" does not match expected isolated staging database "${EXPECTED_STAGING_MONGO_DB}".`
    );
  }

  const targetHost = extractSafeHostname(rawUri);
  const timeoutMs = Math.max(1_000, Math.min(15_000, options?.timeoutMs ?? 8_000));
  const factory = options?.clientFactory ?? ((uri, opts) => new MongoClient(uri, opts));
  const client = factory(rawUri, {
    maxPoolSize: 2,
    minPoolSize: 0,
    serverSelectionTimeoutMS: timeoutMs,
    connectTimeoutMS: timeoutMs,
    socketTimeoutMS: timeoutMs,
    retryWrites: false,
    readPreference: 'primary',
    appName: 'scholarpress-staging-readonly-check',
  });

  try {
    await client.connect();
    const db = client.db(dbName);
    await db.command({ ping: 1 });
    const buildInfo = (await db.command({ buildInfo: 1 })) as { version?: string };
    const hello = (await db.command({ hello: 1 })) as {
      setName?: string;
      msg?: string;
      logicalSessionTimeoutMinutes?: number;
    };
    const connStatus = (await db.command({
      connectionStatus: 1,
      showPrivileges: false,
    })) as { authInfo?: { authenticatedUserRoles?: Array<{ role?: string; db?: string }> } };
    const collections = await db.listCollections({}, { nameOnly: true }).toArray();

    const authenticatedRoles = (connStatus?.authInfo?.authenticatedUserRoles ?? []).map((r) => ({
      role: String(r.role || 'unknown'),
      db: String(r.db || 'unknown'),
    }));

    const roleWarnings: string[] = [];
    for (const r of authenticatedRoles) {
      if (OVERBROAD_ADMIN_ROLES.has(r.role)) {
        roleWarnings.push(`Overly broad role detected: "${r.role}" on "${r.db}".`);
      }
      if (r.db !== dbName && r.db !== 'admin') {
        roleWarnings.push(`Role "${r.role}" scoped to unexpected database "${r.db}".`);
      }
    }

    const topology = hello?.setName
      ? `replica-set:${hello.setName}`
      : hello?.msg === 'isdbgrid'
      ? 'sharded-cluster'
      : 'standalone';
    const transactionMetadataReady = Boolean(
      typeof hello?.logicalSessionTimeoutMinutes === 'number' &&
        (hello.setName || hello.msg === 'isdbgrid')
    );

    return {
      status: 'VERIFIED',
      configured: true,
      connected: true,
      readOnlyGuaranteed: true,
      writesPerformed: false,
      targetHost,
      targetDatabase: db.databaseName || dbName,
      serverVersion: String(buildInfo?.version || 'UNKNOWN'),
      topology,
      visibleCollectionsCount: collections.length,
      transactionMetadataReady,
      authenticatedRoles,
      roleWarnings,
      errorCategory: null,
      message:
        roleWarnings.length > 0
          ? 'Read-only staging connection verified with role scope warnings.'
          : 'Read-only staging connection verified successfully.',
    };
  } catch (err) {
    const classified = classifyMongoError(err);
    return {
      status: 'FAILED',
      configured: true,
      connected: false,
      readOnlyGuaranteed: true,
      writesPerformed: false,
      targetHost,
      targetDatabase: dbName,
      serverVersion: null,
      topology: null,
      visibleCollectionsCount: null,
      transactionMetadataReady: null,
      authenticatedRoles: [],
      roleWarnings: [],
      errorCategory: classified.category,
      message: redactMigrationText(classified.safeMessage),
    };
  } finally {
    try {
      await client.close();
    } catch {
      // Safe no-op during cleanup
    }
  }
}
