import type { Request, Response, NextFunction } from 'express';
import { isTransientDbError } from '../lib/db-errors.ts';
import type { UserDoc } from '../db/mongo/types.ts';
import {
  autoUnblockUserIfExpiredMongo,
  findUserByIdMongo,
  getOrCreateFirebaseUserMongo,
  healAuthUserRecordMongo,
  isMongoAuthUnavailableError,
} from '../db/mongo/repositories/auth.ts';
import {
  FirebaseAdminUnavailableError,
  FirebaseAuthProviderUnavailableError,
  FirebaseTokenInvalidError,
  verifyFirebaseTokenForAuth,
} from '../lib/firebase-admin.ts';
import {
  getConfiguredSuperAdminEmail,
  verifySessionToken,
  verifySignedFileToken,
} from '../lib/security.ts';

export function isAuthDbUnavailableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (isMongoAuthUnavailableError(err) || isTransientDbError(err)) return true;
  const e = err as { code?: unknown; cause?: unknown };
  const code = String(e.code || '').toUpperCase();
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT') {
    return true;
  }
  if (e.cause && e.cause !== err) {
    return isAuthDbUnavailableError(e.cause);
  }
  return false;
}

export type DbUser = Omit<UserDoc, '_id' | 'emailLower' | 'usernameLower' | 'role' | 'status'> & {
  role: string;
  status: string;
};

export interface AuthRequest extends Request {
  user?: DbUser;
  requestId?: string;
}

// Primary Super Admin sourced strictly from ADMIN_EMAIL (fails closed if unset or invalid).
export const SUPER_ADMIN_EMAIL = getConfiguredSuperAdminEmail() ?? '';

export function isSuperAdminEmail(
  email: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const configured = getConfiguredSuperAdminEmail(env);
  if (!configured) return false;
  const candidate = String(email || '').toLowerCase().trim();
  if (!candidate) return false;
  return candidate === configured;
}

export function isOwnerAdminEmail(
  email: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return isSuperAdminEmail(email, env);
}

// Short-lived bounded user lookup cache (10s TTL) — cuts DB queries under concurrent load
// and is invalidated immediately whenever an account is modified, blocked, suspended, or deleted.
const USER_CACHE_TTL_MS = 10_000;
const MAX_USER_CACHE = 400;
const userByIdCache = new Map<number, { user: DbUser; expiresAt: number }>();
const userByEmailCache = new Map<string, { user: DbUser; expiresAt: number }>();

function cacheUser(user: DbUser): void {
  if (userByIdCache.size >= MAX_USER_CACHE) {
    const firstKey = userByIdCache.keys().next().value;
    if (firstKey !== undefined) userByIdCache.delete(firstKey);
  }
  if (userByEmailCache.size >= MAX_USER_CACHE) {
    const firstEmail = userByEmailCache.keys().next().value;
    if (firstEmail !== undefined) userByEmailCache.delete(firstEmail);
  }
  const entry = { user, expiresAt: Date.now() + USER_CACHE_TTL_MS };
  userByIdCache.set(user.id, entry);
  userByEmailCache.set(user.email.toLowerCase(), entry);
}

export function invalidateUserAuthCache(userId?: number, email?: string): void {
  if (!userId && !email) {
    userByIdCache.clear();
    userByEmailCache.clear();
    return;
  }
  if (userId) {
    const existing = userByIdCache.get(userId);
    if (existing) {
      userByEmailCache.delete(existing.user.email.toLowerCase());
    }
    userByIdCache.delete(userId);
  }
  if (email) {
    const clean = email.toLowerCase().trim();
    const existing = userByEmailCache.get(clean);
    if (existing) {
      userByIdCache.delete(existing.user.id);
    }
    userByEmailCache.delete(clean);
  }
}

function getCachedUserById(userId: number): DbUser | null {
  const entry = userByIdCache.get(userId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    userByIdCache.delete(userId);
    return null;
  }
  return entry.user;
}

function getCachedUserByEmail(email: string): DbUser | null {
  const clean = email.toLowerCase().trim();
  const entry = userByEmailCache.get(clean);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    userByEmailCache.delete(clean);
    return null;
  }
  return entry.user;
}

/**
 * Automatically restores a blocked/suspended account once its timed block expires.
 */
export async function autoUnblockIfExpired(user: DbUser): Promise<DbUser> {
  if (
    (user.status === 'blocked' || user.status === 'suspended') &&
    user.blockedUntil &&
    new Date(user.blockedUntil).getTime() <= Date.now()
  ) {
    try {
      const finalUser = await autoUnblockUserIfExpiredMongo(user);
      cacheUser(finalUser);
      return finalUser;
    } catch (err) {
      console.warn('autoUnblockIfExpired skipped due to DB error:', err instanceof Error ? err.message : err);
      return user;
    }
  }
  return user;
}

/**
 * Builds a structured 403 JSON response detailing why and how long a user is blocked/suspended.
 */
export function buildBlockedPayload(user: DbUser) {
  const statusLabel = user.status === 'suspended' ? 'suspended' : 'blocked';
  const reason =
    user.blockedReason?.trim() ||
    'Your account has been restricted by an administrator due to a policy violation.';
  const untilIso = user.blockedUntil ? new Date(user.blockedUntil).toISOString() : null;
  const untilLabel = user.blockedUntil
    ? `until ${new Date(user.blockedUntil).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'medium',
        timeStyle: 'short',
      })} IST`
    : 'permanently';

  return {
    accountBlocked: true,
    status: statusLabel,
    blockedReason: reason,
    blockedUntil: untilIso,
    blockedAt: user.blockedAt ? new Date(user.blockedAt).toISOString() : null,
    error: `Your account is ${statusLabel} ${untilLabel}. Reason: ${reason}`,
  };
}

/**
 * Concurrency-safe user lookup/upsert for Firebase Auth Google Sign-In.
 * Uses read-only fast path when user record is already in sync (eliminates redundant UPDATE writes on every GET).
 */
export async function getOrCreateFirebaseUser(params: {
  uid: string;
  email: string;
  name?: string;
  picture?: string;
}): Promise<DbUser> {
  const cleanEmail = params.email.toLowerCase().trim();

  const cached = getCachedUserByEmail(cleanEmail);
  if (
    cached &&
    cached.uid === params.uid &&
    cached.emailVerified &&
    Boolean(cached.publicUid) &&
    (!isSuperAdminEmail(cleanEmail) || (cached.role === 'admin' && cached.status === 'active'))
  ) {
    return autoUnblockIfExpired(cached);
  }

  try {
    const synced = await getOrCreateFirebaseUserMongo(params, {
      superAdminEmail: getConfiguredSuperAdminEmail() ?? '',
    });
    cacheUser(synced);
    return synced;
  } catch (error) {
    console.error('Database error syncing Firebase user:', error);
    throw new Error('Failed to synchronize user account.', { cause: error });
  }
}

async function resolveUserById(userId: number): Promise<DbUser | null> {
  const cached = getCachedUserById(userId);
  if (cached) {
    return autoUnblockIfExpired(cached);
  }
  const rawUser = await findUserByIdMongo(userId);
  if (!rawUser) return null;
  const user = await autoUnblockIfExpired(rawUser);
  const finalUser = await healAuthUserRecordMongo(user, {
    superAdminEmail: getConfiguredSuperAdminEmail() ?? '',
  });
  cacheUser(finalUser);
  return finalUser;
}

export async function resolveUserFromToken(token: string, expectedFileId?: number): Promise<DbUser | null> {
  // 0. Short-lived signed file access token (scoped strictly to fileId + userId)
  if (token.startsWith('sf1.') && expectedFileId !== undefined) {
    const signed = verifySignedFileToken(token, expectedFileId);
    if (!signed) return null;
    try {
      return await resolveUserById(signed.userId);
    } catch (error) {
      if (isAuthDbUnavailableError(error)) throw error;
      return null;
    }
  }

  // 1. Platform HMAC Session Token (email/password login)
  if (token.startsWith('sp1.')) {
    const payload = verifySessionToken(token);
    if (!payload) return null;
    try {
      const user = await resolveUserById(payload.userId);
      if (!user) return null;
      if ((payload.sv ?? 1) !== (user.sessionVersion ?? 1)) {
        return null;
      }
      return user;
    } catch (error) {
      if (isAuthDbUnavailableError(error)) throw error;
      console.error('Session lookup failed:', error);
      return null;
    }
  }

  // 2. Firebase Auth ID Token (Google, Facebook, Twitter Sign-In)
  // Uses Admin SDK when configured, or verifies RS256 signatures against Google's official public X.509 certs.
  // Separates temporary provider/config unavailability (503) from invalid/expired/unverified tokens (401).
  let decoded: Awaited<ReturnType<typeof verifyFirebaseTokenForAuth>>;
  try {
    decoded = await verifyFirebaseTokenForAuth(token);
  } catch (err) {
    if (
      err instanceof FirebaseAdminUnavailableError ||
      err instanceof FirebaseAuthProviderUnavailableError ||
      err instanceof FirebaseTokenInvalidError
    ) {
      throw err;
    }
    const code = (err as { code?: string; message?: string })?.code || 'unknown';
    console.warn('Firebase ID token verification failed:', code);
    return null;
  }
  if (!decoded.uid) return null;
  const providerRaw = String(decoded.firebase?.sign_in_provider || 'social')
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase();
  const tokenEmail = decoded.email?.trim() || '';

  // Account-takeover protection: never link a social login to an existing account by email unless verified.
  if (providerRaw === 'googlecom') {
    if (!tokenEmail || decoded.email_verified !== true) {
      throw new FirebaseTokenInvalidError(
        'UNVERIFIED_EMAIL',
        'Your Google account email must be verified before signing in.'
      );
    }
  } else if (tokenEmail && decoded.email_verified === false) {
    throw new FirebaseTokenInvalidError(
      'UNVERIFIED_EMAIL',
      'Your social account email must be verified before linking with ScholarPress.'
    );
  }

  const resolvedEmail =
    tokenEmail || `${decoded.uid.toLowerCase()}@${providerRaw || 'social'}.scholarpress.local`;
  try {
    return await getOrCreateFirebaseUser({
      uid: decoded.uid,
      email: resolvedEmail,
      name: decoded.name || `${providerRaw || 'ScholarPress'} User`,
      picture: decoded.picture,
    });
  } catch (err) {
    if (isAuthDbUnavailableError(err)) throw err;
    console.error('Firebase user sync failed during token resolution:', err);
    return null;
  }
}

function extractBearer(req: Request): { token: string | null; fileId?: number } {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    return { token: header.slice(7).trim() };
  }
  // Protected inline PDF/video/image delivery endpoints accept short-lived file tokens (?ft=sf1...)
  // and retain legacy ?token= compatibility for existing bookmarks/iframes.
  if (req.originalUrl.startsWith('/api/catalog/files/')) {
    const fileIdMatch = req.originalUrl.match(/^\/api\/catalog\/files\/(\d+)/);
    const fileId = fileIdMatch ? Number(fileIdMatch[1]) : undefined;
    const ft = typeof req.query.ft === 'string' ? req.query.ft.trim() : null;
    if (ft && fileId !== undefined) return { token: ft, fileId };
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : null;
    if (queryToken) return { token: queryToken, fileId };
  }
  return { token: null };
}

export const optionalAuth = async (req: AuthRequest, _res: Response, next: NextFunction) => {
  try {
    const { token, fileId } = extractBearer(req);
    if (!token) return next();
    const user = await resolveUserFromToken(token, fileId);
    if (user && user.status === 'active') {
      req.user = user;
    }
  } catch (err) {
    if (
      err instanceof FirebaseAdminUnavailableError ||
      err instanceof FirebaseAuthProviderUnavailableError ||
      err instanceof FirebaseTokenInvalidError
    ) {
      return next();
    }
    console.warn('optionalAuth warning:', err instanceof Error ? err.message : err);
  }
  return next();
};

export const requireAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const { token, fileId } = extractBearer(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required. Please sign in.' });
    }
    const user = await resolveUserFromToken(token, fileId);
    if (!user) {
      return res.status(401).json({ error: 'Session invalid or expired. Please sign in again.' });
    }
    if (user.status === 'blocked' || user.status === 'suspended') {
      return res.status(403).json(buildBlockedPayload(user));
    }
    req.user = user;
    return next();
  } catch (err) {
    if (err instanceof FirebaseTokenInvalidError) {
      console.warn('Social ID token rejected:', err.code);
      if (!res.headersSent) {
        return res.status(err.httpStatus).json({
          error: err.message,
          code: err.code,
          retryable: true,
        });
      }
      return undefined;
    }
    if (err instanceof FirebaseAuthProviderUnavailableError) {
      console.warn('Social ID token provider unavailable:', err.code);
      if (!res.headersSent) {
        return res.status(err.httpStatus).json({
          error: err.message,
          code: err.code,
          retryable: err.retryable,
        });
      }
      return undefined;
    }
    if (err instanceof FirebaseAdminUnavailableError) {
      if (!res.headersSent) {
        return res.status(err.httpStatus).json({
          error: 'Social sign-in verification is temporarily unavailable on this server. Native email/password sign-in remains available.',
          code: err.code,
          retryable: false,
        });
      }
      return undefined;
    }
    console.error('requireAuth error:', err instanceof Error ? err.message : 'unknown');
    if (!res.headersSent) {
      return res.status(503).json({ error: 'Authentication service temporarily unavailable. Please try again.' });
    }
    return undefined;
  }
};

export const requireCreator = (req: AuthRequest, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (req.user.role !== 'creator' && req.user.role !== 'admin') {
    return res.status(403).json({
      error: 'Creator account required. Complete Creator Onboarding to publish content.',
    });
  }
  return next();
};

export const requireAdmin = (req: AuthRequest, res: Response, next: NextFunction) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator privileges required.' });
  }
  return next();
};
