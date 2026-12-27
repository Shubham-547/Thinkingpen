/**
 * Database-independent transient error detection.
 *
 * Recognizes transient MongoDB network/transaction/failover errors as well as
 * generic Node.js socket error codes. Imports ZERO database drivers.
 */

export const TRANSIENT_SOCKET_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
]);

const TRANSIENT_MONGO_ERROR_NAMES = new Set([
  'MongoNetworkError',
  'MongoNetworkTimeoutError',
  'MongoServerSelectionError',
  'MongoNotPrimaryError',
  'MongoWaitQueueTimeoutError',
  'PoolClearedError',
  'MongoExpiredSessionError',
]);

const TRANSIENT_MONGO_CODES = new Set([
  6, // HostUnreachable
  7, // HostNotFound
  89, // NetworkTimeout
  91, // ShutdownInProgress
  189, // PrimarySteppedDown
  262, // ExceededTimeLimit
  9001, // SocketException
  10107, // NotWritablePrimary
  11600, // InterruptedAtShutdown
  11602, // InterruptedDueToReplStateChange
  13435, // NotPrimaryNoSecondaryOk
  13436, // NotPrimaryOrSecondary
]);

export function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: unknown;
    code?: unknown;
    cause?: unknown;
    message?: unknown;
    errorLabels?: unknown;
    errorLabelSet?: unknown;
    hasErrorLabel?: (label: string) => boolean;
  };

  // MongoDB driver transient error labels
  if (typeof e.hasErrorLabel === 'function') {
    if (
      e.hasErrorLabel('TransientTransactionError') ||
      e.hasErrorLabel('UnknownTransactionCommitResult') ||
      e.hasErrorLabel('RetryableWriteError') ||
      e.hasErrorLabel('ResetPool')
    ) {
      return true;
    }
  }
  if (Array.isArray(e.errorLabels)) {
    if (
      e.errorLabels.some(
        (l) =>
          l === 'TransientTransactionError' ||
          l === 'UnknownTransactionCommitResult' ||
          l === 'RetryableWriteError' ||
          l === 'ResetPool'
      )
    ) {
      return true;
    }
  }

  const name = String(e.name || (e.cause as { name?: unknown } | undefined)?.name || '').trim();
  if (name && TRANSIENT_MONGO_ERROR_NAMES.has(name)) {
    return true;
  }

  const rawCode = e.code ?? (e.cause as { code?: unknown } | undefined)?.code;
  if (typeof rawCode === 'number' && TRANSIENT_MONGO_CODES.has(rawCode)) {
    return true;
  }
  const code = String(rawCode ?? '').trim();
  if (code && TRANSIENT_SOCKET_CODES.has(code)) {
    return true;
  }

  const msg = String(e.message || (e.cause as { message?: unknown } | undefined)?.message || '').toLowerCase();
  return (
    msg.includes('timeout exceeded when trying to connect') ||
    msg.includes('connection terminated') ||
    msg.includes('connect etimedout') ||
    msg.includes('topology is closed') ||
    msg.includes('server selection timed out') ||
    msg.includes('connection pool cleared')
  );
}
