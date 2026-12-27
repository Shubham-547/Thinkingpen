/**
 * MongoDB Atlas Configuration & Secret Redaction Layer
 *
 * Strictly reads configuration from server-side environment variables.
 * Never hardcodes credentials and never logs or leaks raw connection strings.
 */

export const DEFAULT_MAX_POOL_SIZE = 10;
export const DEFAULT_MIN_POOL_SIZE = 0;
export const DEFAULT_SERVER_SELECTION_TIMEOUT_MS = 8_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
export const DEFAULT_SOCKET_TIMEOUT_MS = 20_000;

export type MongoErrorCategory =
  | 'NOT_CONFIGURED'
  | 'INVALID_URI'
  | 'AUTH_FAILED'
  | 'NETWORK_UNREACHABLE'
  | 'DNS_RESOLUTION_FAILED'
  | 'TIMEOUT'
  | 'TLS_ERROR'
  | 'TOPOLOGY_CLOSED'
  | 'TRANSACTION_ERROR'
  | 'DUPLICATE_KEY'
  | 'VALIDATION_ERROR'
  | 'NOT_CONNECTED'
  | 'UNKNOWN_ERROR';

export interface MongoRuntimeConfig {
  uri: string;
  dbName: string;
  maxPoolSize: number;
  minPoolSize: number;
  serverSelectionTimeoutMS: number;
  connectTimeoutMS: number;
  socketTimeoutMS: number;
  retryWrites: boolean;
  appName: string;
}

export class MongoConfigError extends Error {
  public readonly category: MongoErrorCategory;

  constructor(category: MongoErrorCategory, message: string) {
    super(message);
    this.name = 'MongoConfigError';
    this.category = category;
  }
}

/**
 * Redacts credentials, query parameters that may contain secrets, and host details
 * from any string containing MongoDB URIs before logging or returning errors.
 */
export function redactMongoSecrets(input: unknown): string {
  const raw = input instanceof Error ? input.message : String(input ?? '');
  return raw
    // Redact mongodb:// or mongodb+srv:// credentials & full URI body
    .replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, (match) => {
      const scheme = match.toLowerCase().startsWith('mongodb+srv://')
        ? 'mongodb+srv://'
        : 'mongodb://';
      return `${scheme}[REDACTED]`;
    })
    // Redact common key=value password/token fragments
    .replace(/(password|passwd|pwd|secret|token|apikey|api_key)=([^&\s]+)/gi, '$1=[REDACTED]')
    // Redact user:pass@ patterns
    .replace(/([^/\s:@]+):([^/\s:@]+)@/g, '[REDACTED]:[REDACTED]@');
}

/**
 * Validates that a candidate string is a well-formed MongoDB connection URI
 * without revealing the URI contents in thrown errors.
 */
export function validateMongoUri(uri: string): { valid: boolean; reason?: string } {
  const trimmed = uri.trim();
  if (!trimmed) {
    return { valid: false, reason: 'MONGODB_URI is empty.' };
  }
  if (!/^mongodb(\+srv)?:\/\//i.test(trimmed)) {
    return {
      valid: false,
      reason: 'MONGODB_URI must begin with "mongodb://" or "mongodb+srv://".',
    };
  }
  if (/[\s<>]/.test(trimmed)) {
    return {
      valid: false,
      reason: 'MONGODB_URI contains invalid whitespace or placeholder angle brackets.',
    };
  }
  const afterScheme = trimmed.replace(/^mongodb(\+srv)?:\/\//i, '');
  const hostPart = afterScheme.split('/')[0] || '';
  if (!hostPart || hostPart.endsWith('@')) {
    return {
      valid: false,
      reason: 'MONGODB_URI is missing a valid host section.',
    };
  }
  if (trimmed.toLowerCase().startsWith('mongodb+srv://')) {
    const cleanHost = hostPart.includes('@') ? hostPart.split('@').pop() || '' : hostPart;
    if (!cleanHost || cleanHost.includes(',') || cleanHost.includes(':')) {
      return {
        valid: false,
        reason: 'mongodb+srv:// URI must contain a single DNS hostname without a port.',
      };
    }
  }
  return { valid: true };
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

export const STAGING_ONLY_MONGODB_DB_NAME = 'scholarpress_staging';

function validateDbName(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): string {
  const name = (raw || '').trim();
  if (!name) {
    throw new MongoConfigError(
      'NOT_CONFIGURED',
      'MONGODB_DB_NAME is required and must be explicitly configured.'
    );
  }
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(name)) {
    throw new MongoConfigError(
      'INVALID_URI',
      'MONGODB_DB_NAME must contain only letters, numbers, underscores, or hyphens (1–63 chars).'
    );
  }
  if (
    String(env.NODE_ENV || '').trim().toLowerCase() === 'production' &&
    name.toLowerCase() === STAGING_ONLY_MONGODB_DB_NAME
  ) {
    throw new MongoConfigError(
      'INVALID_URI',
      'MONGODB_DB_NAME cannot be set to "scholarpress_staging" when NODE_ENV=production.'
    );
  }
  return name;
}

/**
 * Returns true when MONGODB_URI is present in the process environment.
 */
export function isMongoConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MONGODB_URI && env.MONGODB_URI.trim().length > 0);
}

/**
 * Loads and validates MongoDB connection configuration strictly from environment variables.
 * Throws MongoConfigError with a safe message (never containing secrets) if invalid/missing.
 */
export function getMongoConfig(env: NodeJS.ProcessEnv = process.env): MongoRuntimeConfig {
  const rawUri = (env.MONGODB_URI || '').trim();
  if (!rawUri) {
    throw new MongoConfigError(
      'NOT_CONFIGURED',
      'MONGODB_URI is not configured in the environment.'
    );
  }

  const check = validateMongoUri(rawUri);
  if (!check.valid) {
    throw new MongoConfigError('INVALID_URI', check.reason || 'MONGODB_URI is invalid.');
  }

  const maxPoolSize = parseBoundedInt(env.MONGODB_MAX_POOL_SIZE, DEFAULT_MAX_POOL_SIZE, 1, 50);
  const minPoolSize = Math.min(
    maxPoolSize,
    parseBoundedInt(env.MONGODB_MIN_POOL_SIZE, DEFAULT_MIN_POOL_SIZE, 0, 20)
  );

  let retryWrites = true;
  const queryStart = rawUri.indexOf('?');
  if (queryStart >= 0) {
    const params = new URLSearchParams(rawUri.slice(queryStart + 1));
    const rw = params.get('retryWrites')?.trim().toLowerCase();
    if (rw === 'false' || rw === '0') {
      retryWrites = false;
    } else if (rw === 'true' || rw === '1') {
      retryWrites = true;
    }
  }

  return {
    uri: rawUri,
    dbName: validateDbName(env.MONGODB_DB_NAME, env),
    maxPoolSize,
    minPoolSize,
    serverSelectionTimeoutMS: parseBoundedInt(
      env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      DEFAULT_SERVER_SELECTION_TIMEOUT_MS,
      1_000,
      30_000
    ),
    connectTimeoutMS: parseBoundedInt(
      env.MONGODB_CONNECT_TIMEOUT_MS,
      DEFAULT_CONNECT_TIMEOUT_MS,
      1_000,
      30_000
    ),
    socketTimeoutMS: parseBoundedInt(
      env.MONGODB_SOCKET_TIMEOUT_MS,
      DEFAULT_SOCKET_TIMEOUT_MS,
      2_000,
      120_000
    ),
    retryWrites,
    appName: 'scholarpress-api',
  };
}

/**
 * Maps any thrown MongoDB / network error to a safe diagnostic category and redacted message.
 */
export function classifyMongoError(err: unknown): {
  category: MongoErrorCategory;
  safeMessage: string;
} {
  if (err instanceof MongoConfigError) {
    return { category: err.category, safeMessage: redactMongoSecrets(err.message) };
  }

  const e = err as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown } | null;
  const code = e?.code;
  const name = String(e?.name || '');
  const msg = redactMongoSecrets(e?.message || err || 'Unknown MongoDB error');
  const lower = msg.toLowerCase();

  if (code === 11000) {
    return { category: 'DUPLICATE_KEY', safeMessage: 'Duplicate key constraint violated.' };
  }
  if (code === 121) {
    return { category: 'VALIDATION_ERROR', safeMessage: 'Document failed collection schema validation.' };
  }
  if (code === 18 || code === 8000 || lower.includes('authentication failed') || lower.includes('bad auth')) {
    return { category: 'AUTH_FAILED', safeMessage: 'MongoDB authentication failed.' };
  }
  if (lower.includes('enotfound') || lower.includes('querySrv'.toLowerCase()) || lower.includes('querysrv')) {
    return { category: 'DNS_RESOLUTION_FAILED', safeMessage: 'MongoDB hostname DNS lookup failed.' };
  }
  if (lower.includes('ssl') || lower.includes('tls') || lower.includes('certificate')) {
    return { category: 'TLS_ERROR', safeMessage: 'MongoDB TLS/SSL handshake failed.' };
  }
  if (
    name === 'MongoServerSelectionError' ||
    name === 'MongoNetworkTimeoutError' ||
    lower.includes('timed out') ||
    lower.includes('etimedout')
  ) {
    return { category: 'TIMEOUT', safeMessage: 'MongoDB connection or server selection timed out.' };
  }
  if (name === 'MongoTopologyClosedError' || lower.includes('topology is closed') || lower.includes('client must be connected')) {
    return { category: 'TOPOLOGY_CLOSED', safeMessage: 'MongoDB connection topology is closed.' };
  }
  if (lower.includes('econnrefused') || lower.includes('econnreset') || lower.includes('network error')) {
    return { category: 'NETWORK_UNREACHABLE', safeMessage: 'MongoDB network endpoint is unreachable.' };
  }
  if (lower.includes('transaction')) {
    return { category: 'TRANSACTION_ERROR', safeMessage: msg };
  }

  return { category: 'UNKNOWN_ERROR', safeMessage: msg || 'MongoDB operation failed.' };
}
