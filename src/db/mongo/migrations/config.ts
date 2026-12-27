import { redactMongoSecrets } from '../config.ts';

/**
 * Production Safety Gate for Offline Migration Tooling (Phase 5B).
 *
 * Non-negotiable rules:
 * - Refuses to target Production PostgreSQL or Production MongoDB Atlas.
 * - Does NOT automatically consume application runtime credentials for live execution.
 * - Provides NO silent bypass environment variable.
 * - All diagnostic messages are strictly redacted.
 */

export const KNOWN_PROD_PG_DB_ID = 'dpg-dbuogom7bikc73aipjkg';

export interface MigrationSafetyCheckResult {
  allowed: boolean;
  mode: 'offline-dry-run' | 'isolated-staging-blocked' | 'production-blocked';
  reasons: string[];
  redactedHints: string[];
}

export class MigrationSafetyError extends Error {
  readonly check: MigrationSafetyCheckResult;
  constructor(check: MigrationSafetyCheckResult) {
    super(
      `Migration safety gate refused execution (${check.mode}): ${check.reasons.join(' | ')}`
    );
    this.name = 'MigrationSafetyError';
    this.check = check;
  }
}

export function redactMigrationText(value: unknown): string {
  const raw = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value ?? '');
  return redactMongoSecrets(raw)
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://[REDACTED]')
    .replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[REDACTED]')
    .replace(/(password|secret|token|bearer|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
}

/**
 * Validates environment strictly for offline migration tooling or future isolated staging checks.
 * Live writes remain hard-blocked in Phase 5B regardless of flags.
 */
export function validateMigrationEnvironment(options: {
  env?: NodeJS.ProcessEnv;
  targetMode?: 'dry-run' | 'live-write' | 'staging-readonly-validate';
  sourcePgUrl?: string;
  targetMongoUri?: string;
  targetMongoDbName?: string;
} = {}): MigrationSafetyCheckResult {
  const env = options.env ?? process.env;
  const targetMode = options.targetMode ?? 'dry-run';
  const reasons: string[] = [];
  const redactedHints: string[] = [];

  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const monitoringEnv = String(env.MONITORING_ENV || '').trim().toLowerCase();
  const renderFlag = String(env.RENDER || '').trim().toLowerCase();

  if (nodeEnv === 'production' || nodeEnv === 'prod' || nodeEnv === 'live') {
    reasons.push(`NODE_ENV is set to "${nodeEnv}".`);
  }
  if (monitoringEnv === 'production' || monitoringEnv === 'prod') {
    reasons.push(`MONITORING_ENV is set to "${monitoringEnv}".`);
  }
  if (renderFlag === 'true') {
    reasons.push('RENDER=true environment detected.');
  }

  // Only inspect explicitly supplied target URLs or env vars for refusal — never print them.
  const pgUrl = String(options.sourcePgUrl ?? env.MIGRATION_SOURCE_PG_URL ?? env.DATABASE_URL ?? '');
  if (pgUrl && pgUrl.includes(KNOWN_PROD_PG_DB_ID)) {
    reasons.push('Known Production PostgreSQL database identifier detected.');
  }
  if (pgUrl && /prod(?:uction)?/i.test(pgUrl)) {
    redactedHints.push('Source PostgreSQL URL contains a prod/production token (redacted).');
    reasons.push('PostgreSQL target appears to be a production database.');
  }

  const dedicatedMongoUri = String(env.MIGRATION_TARGET_MONGO_URI || '').trim();
  const dedicatedMongoDb = String(env.MIGRATION_TARGET_MONGO_DB || '').trim();
  const runtimeMongoUri = String(env.MONGODB_URI || '').trim();
  const runtimeMongoDb = String(env.MONGODB_DB_NAME || '').trim().toLowerCase();

  const mongoUri = String(options.targetMongoUri ?? env.MIGRATION_TARGET_MONGO_URI ?? env.MONGODB_URI ?? '').trim();
  const mongoDbRaw = String(
    options.targetMongoDbName ?? env.MIGRATION_TARGET_MONGO_DB ?? env.MONGODB_DB_NAME ?? ''
  ).trim();
  const mongoDbName = mongoDbRaw.toLowerCase();

  const isStagingReadOnlyMode = targetMode === 'staging-readonly-validate';
  const hasDedicatedStagingTarget = Boolean(
    (options.targetMongoUri ?? dedicatedMongoUri) &&
      (options.targetMongoDbName ?? dedicatedMongoDb)
  );
  const runtimeUriMatchesDedicatedTarget = Boolean(
    runtimeMongoUri &&
      (options.targetMongoUri ?? dedicatedMongoUri) &&
      (options.targetMongoUri ?? dedicatedMongoUri) === runtimeMongoUri
  );

  if (isStagingReadOnlyMode) {
    if (dedicatedMongoUri && runtimeMongoUri && dedicatedMongoUri === runtimeMongoUri && nodeEnv !== 'test') {
      reasons.push('MIGRATION_TARGET_MONGO_URI matches runtime MONGODB_URI; isolated staging separation cannot be proven.');
    }
    if (dedicatedMongoDb && runtimeMongoDb && dedicatedMongoDb.toLowerCase() === runtimeMongoDb && nodeEnv !== 'test') {
      reasons.push('MIGRATION_TARGET_MONGO_DB matches runtime MONGODB_DB_NAME; isolated staging separation cannot be proven.');
    }
    if (mongoDbRaw && mongoDbRaw !== 'scholarpress_staging') {
      reasons.push(`Target MongoDB database "${mongoDbRaw}" does not match exact staging database "scholarpress_staging".`);
    }
  }

  if (mongoUri && /^mongodb\+srv:\/\//i.test(mongoUri)) {
    const isIsolatedTestEnv =
      nodeEnv === 'test' &&
      (mongoDbName.includes('test') || mongoDbName.includes('staging') || mongoDbName.includes('local'));
    const isDedicatedStagingReadOnly =
      isStagingReadOnlyMode &&
      nodeEnv === 'staging' &&
      hasDedicatedStagingTarget &&
      mongoDbRaw === 'scholarpress_staging' &&
      !runtimeUriMatchesDedicatedTarget;
    if (!isIsolatedTestEnv && !isDedicatedStagingReadOnly) {
      reasons.push('mongodb+srv:// Atlas URI is blocked unless strictly scoped to isolated test/staging.');
    }
  }
  if (mongoDbName && (mongoDbName.includes('prod') || mongoDbName.includes('live'))) {
    reasons.push(`Target MongoDB database name "${mongoDbName}" indicates production/live.`);
  }

  if (reasons.length > 0) {
    return {
      allowed: false,
      mode: 'production-blocked',
      reasons,
      redactedHints,
    };
  }

  // Phase 5B hard-blocks all live DB writes regardless of environment flags.
  if (targetMode === 'live-write') {
    return {
      allowed: false,
      mode: 'isolated-staging-blocked',
      reasons: [
        'Live database writes are disabled in Phase 5B offline tooling. Separate user approval and isolated staging provisioning are required.',
      ],
      redactedHints,
    };
  }

  return {
    allowed: true,
    mode: 'offline-dry-run',
    reasons: [],
    redactedHints,
  };
}

export function assertMigrationAllowed(options: Parameters<typeof validateMigrationEnvironment>[0] = {}): void {
  const result = validateMigrationEnvironment(options);
  if (!result.allowed) {
    throw new MigrationSafetyError(result);
  }
}
