/**
 * Strict MongoDB-Only Backend Configuration
 *
 * PostgreSQL and Drizzle have been permanently removed from ScholarPress.
 * MongoDB is the sole supported database backend.
 * Missing, invalid, or non-MongoDB backend configuration fails fast with a clear error.
 */

export type DbBackendMode = 'mongodb';

const SPLIT_BACKEND_ENV_KEYS = [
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
] as const;

function assertMongoValue(name: string, rawValue: string | undefined): void {
  const normalized = (rawValue || '').trim().toLowerCase();
  if (!normalized) {
    throw new Error(
      `Invalid database configuration: ${name} is required and must be set to "mongodb". PostgreSQL is no longer supported.`
    );
  }
  if (normalized === 'mongodb' || normalized === 'mongo') {
    return;
  }
  throw new Error(
    `Invalid database configuration: ${name}="${rawValue}" is unsupported. ScholarPress is MongoDB-only; set ${name}=mongodb.`
  );
}

/**
 * Validates that DB_BACKEND is explicitly set to "mongodb" and that no split
 * DB_*_BACKEND override attempts to select PostgreSQL or any other backend.
 */
export function assertMongoOnlyBackendConfig(
  env: NodeJS.ProcessEnv = process.env
): { dbBackend: 'mongodb' } {
  assertMongoValue('DB_BACKEND', env.DB_BACKEND);

  for (const key of SPLIT_BACKEND_ENV_KEYS) {
    const raw = env[key];
    if (raw !== undefined && String(raw).trim() !== '') {
      assertMongoValue(key, raw);
    }
  }

  return { dbBackend: 'mongodb' };
}

function resolveMongoOnly(
  specificEnvVar: string | undefined,
  env: NodeJS.ProcessEnv,
  specificName: string
): DbBackendMode {
  assertMongoValue('DB_BACKEND', env.DB_BACKEND);
  if (specificEnvVar !== undefined && String(specificEnvVar).trim() !== '') {
    assertMongoValue(specificName, specificEnvVar);
  }
  return 'mongodb';
}

export function getAuthDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_AUTH_BACKEND, env, 'DB_AUTH_BACKEND');
}

export function getCatalogDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_CATALOG_BACKEND, env, 'DB_CATALOG_BACKEND');
}

export function getContentDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_CONTENT_BACKEND, env, 'DB_CONTENT_BACKEND');
}

export function getSearchDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_SEARCH_BACKEND, env, 'DB_SEARCH_BACKEND');
}

export function getCommunityDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_COMMUNITY_BACKEND, env, 'DB_COMMUNITY_BACKEND');
}

export function getAdminDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_ADMIN_BACKEND, env, 'DB_ADMIN_BACKEND');
}

export function getFinanceDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_FINANCE_BACKEND, env, 'DB_FINANCE_BACKEND');
}

export function getAnalyticsDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_ANALYTICS_BACKEND, env, 'DB_ANALYTICS_BACKEND');
}

export function getDiscoveryDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_DISCOVERY_BACKEND, env, 'DB_DISCOVERY_BACKEND');
}

export function getMonitoringDbBackend(env: NodeJS.ProcessEnv = process.env): DbBackendMode {
  return resolveMongoOnly(env.DB_MONITORING_BACKEND, env, 'DB_MONITORING_BACKEND');
}

export function getAllBackendModes(env: NodeJS.ProcessEnv = process.env) {
  assertMongoOnlyBackendConfig(env);
  return {
    auth: 'mongodb' as const,
    catalog: 'mongodb' as const,
    content: 'mongodb' as const,
    search: 'mongodb' as const,
    community: 'mongodb' as const,
    admin: 'mongodb' as const,
    finance: 'mongodb' as const,
    analytics: 'mongodb' as const,
    discovery: 'mongodb' as const,
    monitoring: 'mongodb' as const,
  };
}
