import crypto from 'node:crypto';
import { cert, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth, type DecodedIdToken } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

const GOOGLE_SECURE_TOKEN_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const MAX_ID_TOKEN_LENGTH = 8192;
const MAX_CERTS_RESPONSE_BYTES = 256 * 1024;
const CERTS_FETCH_TIMEOUT_MS = 6000;
const MIN_CERT_CACHE_TTL_MS = 60 * 1000;
const MAX_CERT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_CERT_CACHE_TTL_MS = 60 * 60 * 1000;
const FORCE_REFRESH_MIN_INTERVAL_MS = 10 * 1000;
const MAX_CLOCK_SKEW_SEC = 5;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export class FirebaseAdminUnavailableError extends Error {
  public readonly httpStatus = 503;
  public readonly code = 'FIREBASE_ADMIN_UNAVAILABLE';
  public readonly retryable = false;

  constructor(
    message = 'Firebase Admin credentials are not configured on this server.'
  ) {
    super(message);
    this.name = 'FirebaseAdminUnavailableError';
  }
}

export class FirebaseAuthProviderUnavailableError extends Error {
  public readonly httpStatus = 503;
  public readonly code = 'AUTH_PROVIDER_UNAVAILABLE';
  public readonly retryable = true;

  constructor(
    message = 'Google sign-in verification is temporarily unreachable. Please try again in a moment.'
  ) {
    super(message);
    this.name = 'FirebaseAuthProviderUnavailableError';
  }
}

export type FirebaseTokenInvalidCode =
  | 'TOKEN_EXPIRED'
  | 'INVALID_AUDIENCE'
  | 'INVALID_ISSUER'
  | 'INVALID_TOKEN'
  | 'UNVERIFIED_EMAIL';

export class FirebaseTokenInvalidError extends Error {
  public readonly httpStatus = 401;
  public readonly code: FirebaseTokenInvalidCode;

  constructor(code: FirebaseTokenInvalidCode, message: string) {
    super(message);
    this.name = 'FirebaseTokenInvalidError';
    this.code = code;
  }
}

export interface VerifiedFirebaseIdToken {
  uid: string;
  sub: string;
  aud: string;
  iss: string;
  iat: number;
  exp: number;
  auth_time: number;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
  firebase?: {
    sign_in_provider?: string;
    [key: string]: unknown;
  };
}

function cleanEnvValue(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function getExpectedFirebaseProjectId(
  env: NodeJS.ProcessEnv = process.env
): string {
  return cleanEnvValue(env.FIREBASE_PROJECT_ID) || firebaseConfig.projectId;
}

function parseServiceAccountFromEnv(
  env: NodeJS.ProcessEnv = process.env
): ServiceAccount | null {
  const rawJson = cleanEnvValue(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (rawJson) {
    try {
      const jsonText = rawJson.startsWith('{')
        ? rawJson
        : Buffer.from(rawJson, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const projectId = String(parsed.project_id || parsed.projectId || '').trim();
      const clientEmail = String(parsed.client_email || parsed.clientEmail || '').trim();
      const privateKeyRaw = String(parsed.private_key || parsed.privateKey || '').trim();
      if (projectId && clientEmail && privateKeyRaw) {
        return {
          projectId,
          clientEmail,
          privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
        };
      }
      console.warn('FIREBASE_SERVICE_ACCOUNT_JSON is missing required fields (project_id, client_email, private_key).');
      return null;
    } catch {
      console.warn('FIREBASE_SERVICE_ACCOUNT_JSON could not be parsed; falling back to public-certificate ID token verification.');
      return null;
    }
  }

  const clientEmail = cleanEnvValue(env.FIREBASE_CLIENT_EMAIL);
  const privateKeyRaw = cleanEnvValue(env.FIREBASE_PRIVATE_KEY);
  if (clientEmail && privateKeyRaw) {
    return {
      projectId: getExpectedFirebaseProjectId(env),
      clientEmail,
      privateKey: privateKeyRaw.replace(/\\n/g, '\n'),
    };
  }

  return null;
}

function hasExplicitServiceAccountEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const rawJson = cleanEnvValue(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (rawJson) return true;
  return Boolean(cleanEnvValue(env.FIREBASE_CLIENT_EMAIL) && cleanEnvValue(env.FIREBASE_PRIVATE_KEY));
}

/**
 * Returns true when the runtime has a credible Firebase Admin SDK credential source
 * (explicit service-account JSON/env fields, GOOGLE_APPLICATION_CREDENTIALS, or GCP/Cloud Run ADC).
 * Never invents or hardcodes service-account credentials.
 *
 * NOTE: Server-side Firebase ID token verification does NOT require Admin credentials;
 * when this returns false, `verifyFirebaseTokenForAuth()` verifies RS256 ID tokens directly
 * against Google's official public X.509 certificates for `projectId`.
 */
export function isFirebaseAdminConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (cleanEnvValue(env.GOOGLE_APPLICATION_CREDENTIALS).length > 0) return true;
  if (hasExplicitServiceAccountEnv(env)) return true;
  if (cleanEnvValue(env.K_SERVICE).length > 0) return true;
  if (cleanEnvValue(env.GOOGLE_CLOUD_PROJECT).length > 0) return true;
  if (cleanEnvValue(env.GCLOUD_PROJECT).length > 0) return true;
  return false;
}

let cachedApp: App | null = null;
let cachedAuth: Auth | null = null;
let initAttempted = false;

export function getFirebaseAdminAuth(options?: {
  env?: NodeJS.ProcessEnv;
  authOverride?: Auth | null;
}): Auth | null {
  if (options?.authOverride !== undefined) {
    return options.authOverride;
  }
  const env = options?.env ?? process.env;
  if (!isFirebaseAdminConfigured(env)) {
    return null;
  }
  if (cachedAuth) return cachedAuth;
  if (initAttempted) return null;
  initAttempted = true;
  try {
    const expectedProjectId = getExpectedFirebaseProjectId(env);
    const serviceAccount = parseServiceAccountFromEnv(env);
    if (serviceAccount) {
      if (serviceAccount.projectId !== expectedProjectId) {
        console.warn(
          `Firebase Admin service account project mismatch (expected "${expectedProjectId}"); skipping Admin SDK init and using public-certificate verification.`
        );
        return null;
      }
      cachedApp = getApps().length
        ? getApps()[0]
        : initializeApp({
            credential: cert(serviceAccount),
            projectId: expectedProjectId,
          });
    } else {
      cachedApp = getApps().length
        ? getApps()[0]
        : initializeApp({ projectId: expectedProjectId });
    }
    cachedAuth = getAuth(cachedApp);
    return cachedAuth;
  } catch (err) {
    console.warn(
      'Firebase Admin initialization skipped:',
      err instanceof Error ? err.message : 'unavailable'
    );
    cachedApp = null;
    cachedAuth = null;
    return null;
  }
}

// ===== Public-Certificate Firebase ID Token Verifier (No Private Key Required) =====

interface CertCacheEntry {
  certs: Record<string, string>;
  expiresAtMs: number;
  lastFetchedAtMs: number;
}

let certCache: CertCacheEntry | null = null;
let certFetchInFlight: Promise<Record<string, string>> | null = null;

export function clearPublicCertCacheForTests(): void {
  certCache = null;
  certFetchInFlight = null;
}

function parseCacheControlMaxAgeMs(headerValue: string | null): number {
  if (!headerValue) return DEFAULT_CERT_CACHE_TTL_MS;
  const match = headerValue.match(/max-age\s*=\s*(\d+)/i);
  if (!match) return DEFAULT_CERT_CACHE_TTL_MS;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_CERT_CACHE_TTL_MS;
  return Math.min(Math.max(seconds * 1000, MIN_CERT_CACHE_TTL_MS), MAX_CERT_CACHE_TTL_MS);
}

function isValidCertMap(raw: unknown): raw is Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return false;
  return entries.every(
    ([kid, pem]) =>
      kid.length > 0 &&
      kid.length <= 128 &&
      typeof pem === 'string' &&
      pem.includes('-----BEGIN CERTIFICATE-----') &&
      pem.includes('-----END CERTIFICATE-----')
  );
}

async function fetchGooglePublicCerts(options: {
  fetchFn?: typeof fetch;
  nowMs?: number;
  forceRefresh?: boolean;
}): Promise<Record<string, string>> {
  const nowMs = options.nowMs ?? Date.now();
  const fetchFn = options.fetchFn ?? fetch;
  const canUseCache = Boolean(certCache && certCache.expiresAtMs > nowMs);

  if (canUseCache && !options.forceRefresh) {
    return certCache!.certs;
  }

  // Prevent forged tokens with unknown `kid` values from triggering unbounded outbound refreshes.
  if (
    options.forceRefresh &&
    certCache &&
    nowMs - certCache.lastFetchedAtMs < FORCE_REFRESH_MIN_INTERVAL_MS
  ) {
    return certCache.certs;
  }

  // Reuse an in-flight request only when using the default global fetch (keeps tests isolated).
  if (!options.fetchFn && certFetchInFlight) {
    return certFetchInFlight;
  }

  const doFetch = async (): Promise<Record<string, string>> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CERTS_FETCH_TIMEOUT_MS);
    try {
      const response = await fetchFn(GOOGLE_SECURE_TOKEN_CERTS_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new FirebaseAuthProviderUnavailableError(
          `Unable to retrieve Google signing certificates (HTTP ${response.status}).`
        );
      }
      const rawText = await response.text();
      if (rawText.length === 0 || rawText.length > MAX_CERTS_RESPONSE_BYTES) {
        throw new FirebaseAuthProviderUnavailableError(
          'Received an invalid certificate response from Google.'
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new FirebaseAuthProviderUnavailableError(
          'Unable to parse Google signing certificates.'
        );
      }
      if (!isValidCertMap(parsed)) {
        throw new FirebaseAuthProviderUnavailableError(
          'Google signing certificate map was empty or invalid.'
        );
      }
      const cleanCerts: Record<string, string> = Object.create(null);
      for (const [kid, pem] of Object.entries(parsed)) {
        cleanCerts[kid] = pem;
      }
      const ttlMs = parseCacheControlMaxAgeMs(response.headers?.get?.('cache-control') ?? null);
      certCache = {
        certs: cleanCerts,
        expiresAtMs: nowMs + ttlMs,
        lastFetchedAtMs: nowMs,
      };
      return cleanCerts;
    } catch (err) {
      if (err instanceof FirebaseAuthProviderUnavailableError) throw err;
      throw new FirebaseAuthProviderUnavailableError(
        'Google sign-in verification is temporarily unreachable. Please try again in a moment.'
      );
    } finally {
      clearTimeout(timer);
    }
  };

  if (options.fetchFn) {
    return doFetch();
  }

  certFetchInFlight = doFetch().finally(() => {
    certFetchInFlight = null;
  });
  return certFetchInFlight;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  if (!segment || !BASE64URL_RE.test(segment)) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Malformed sign-in token encoding.');
  }
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Malformed sign-in token payload.');
  }
}

/**
 * Verifies a Firebase Auth ID token using RS256 and Google's official public X.509 certificates.
 * Validates header `alg`/`kid`, cryptographic signature, `aud`, `iss`, `exp`, `iat`, `auth_time`, and `sub`.
 */
export async function verifyFirebaseIdTokenWithPublicCerts(
  token: string,
  options?: {
    projectId?: string;
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    nowMs?: number;
  }
): Promise<VerifiedFirebaseIdToken> {
  const cleanToken = String(token || '').trim();
  if (!cleanToken || cleanToken.length > MAX_ID_TOKEN_LENGTH) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Invalid sign-in token.');
  }

  const parts = cleanToken.split('.');
  if (parts.length !== 3) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Malformed sign-in token.');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!BASE64URL_RE.test(signatureB64)) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Malformed sign-in token signature.');
  }

  const header = decodeBase64UrlJson(headerB64);
  if (header.alg !== 'RS256') {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Unsupported sign-in token algorithm.');
  }
  const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
  if (!kid || kid.length > 128) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token is missing a valid key ID.');
  }

  const expectedProjectId =
    options?.projectId?.trim() || getExpectedFirebaseProjectId(options?.env ?? process.env);
  const expectedIssuer = `https://securetoken.google.com/${expectedProjectId}`;
  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  let certs = await fetchGooglePublicCerts({ fetchFn: options?.fetchFn, nowMs });
  let certPem = Object.prototype.hasOwnProperty.call(certs, kid) ? certs[kid] : undefined;
  if (!certPem) {
    certs = await fetchGooglePublicCerts({
      fetchFn: options?.fetchFn,
      nowMs,
      forceRefresh: true,
    });
    certPem = Object.prototype.hasOwnProperty.call(certs, kid) ? certs[kid] : undefined;
  }
  if (!certPem) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token signing key was not recognized.');
  }

  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey(certPem);
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    signatureValid = verifier.verify(publicKey, Buffer.from(signatureB64, 'base64url'));
  } catch {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token signature verification failed.');
  }
  if (!signatureValid) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Invalid sign-in token signature.');
  }

  const payload = decodeBase64UrlJson(payloadB64);

  if (typeof payload.aud !== 'string' || payload.aud !== expectedProjectId) {
    throw new FirebaseTokenInvalidError('INVALID_AUDIENCE', 'Sign-in token audience mismatch.');
  }
  if (typeof payload.iss !== 'string' || payload.iss !== expectedIssuer) {
    throw new FirebaseTokenInvalidError('INVALID_ISSUER', 'Sign-in token issuer mismatch.');
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token is missing expiration.');
  }
  if (payload.exp <= nowSec) {
    throw new FirebaseTokenInvalidError('TOKEN_EXPIRED', 'Your sign-in session has expired. Please try again.');
  }
  if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat) || payload.iat > nowSec + MAX_CLOCK_SKEW_SEC) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token issued-at timestamp is invalid.');
  }
  if (
    typeof payload.auth_time !== 'number' ||
    !Number.isFinite(payload.auth_time) ||
    payload.auth_time > nowSec + MAX_CLOCK_SKEW_SEC
  ) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token authentication time is invalid.');
  }
  if (typeof payload.sub !== 'string' || payload.sub.trim().length === 0 || payload.sub.length > 128) {
    throw new FirebaseTokenInvalidError('INVALID_TOKEN', 'Sign-in token subject is invalid.');
  }

  const firebaseClaim =
    payload.firebase && typeof payload.firebase === 'object' && !Array.isArray(payload.firebase)
      ? (payload.firebase as VerifiedFirebaseIdToken['firebase'])
      : undefined;

  return {
    uid: payload.sub,
    sub: payload.sub,
    aud: payload.aud,
    iss: payload.iss,
    iat: payload.iat,
    exp: payload.exp,
    auth_time: payload.auth_time,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    email_verified: typeof payload.email_verified === 'boolean' ? payload.email_verified : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    picture: typeof payload.picture === 'string' ? payload.picture : undefined,
    firebase: firebaseClaim,
  };
}

function classifyAdminVerifyError(err: unknown): Error {
  const code = String((err as { code?: unknown })?.code || '');
  const message = String((err as { message?: unknown })?.message || '').toLowerCase();

  if (code === 'auth/id-token-expired') {
    return new FirebaseTokenInvalidError('TOKEN_EXPIRED', 'Your sign-in session has expired. Please try again.');
  }
  if (
    code === 'auth/id-token-revoked' ||
    code === 'auth/invalid-id-token' ||
    code === 'auth/argument-error' ||
    code === 'auth/user-disabled' ||
    code === 'auth/user-not-found'
  ) {
    if (message.includes('aud')) {
      return new FirebaseTokenInvalidError('INVALID_AUDIENCE', 'Sign-in token audience mismatch.');
    }
    if (message.includes('iss')) {
      return new FirebaseTokenInvalidError('INVALID_ISSUER', 'Sign-in token issuer mismatch.');
    }
    return new FirebaseTokenInvalidError('INVALID_TOKEN', 'Invalid or expired sign-in token. Please sign in again.');
  }

  if (
    code === 'auth/internal-error' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    message.includes('network') ||
    message.includes('fetch') ||
    message.includes('timeout') ||
    message.includes('public key') ||
    message.includes('certificates')
  ) {
    return new FirebaseAuthProviderUnavailableError(
      'Google sign-in verification is temporarily unreachable. Please try again in a moment.'
    );
  }

  if (message.includes('expired')) {
    return new FirebaseTokenInvalidError('TOKEN_EXPIRED', 'Your sign-in session has expired. Please try again.');
  }
  if (message.includes('aud')) {
    return new FirebaseTokenInvalidError('INVALID_AUDIENCE', 'Sign-in token audience mismatch.');
  }
  if (message.includes('iss')) {
    return new FirebaseTokenInvalidError('INVALID_ISSUER', 'Sign-in token issuer mismatch.');
  }
  return new FirebaseTokenInvalidError('INVALID_TOKEN', 'Invalid or expired sign-in token. Please sign in again.');
}

function normalizeAdminDecodedToken(decoded: DecodedIdToken): VerifiedFirebaseIdToken {
  return {
    uid: decoded.uid,
    sub: decoded.sub,
    aud: decoded.aud,
    iss: decoded.iss,
    iat: decoded.iat,
    exp: decoded.exp,
    auth_time: decoded.auth_time,
    email: decoded.email,
    email_verified: decoded.email_verified,
    name: typeof decoded.name === 'string' ? decoded.name : undefined,
    picture: decoded.picture,
    firebase: decoded.firebase,
  };
}

/**
 * Verifies a Firebase ID token strictly through Firebase Admin SDK.
 * Preserved for callers/tests requiring Admin SDK presence (throws FirebaseAdminUnavailableError when unset).
 */
export async function verifyFirebaseIdTokenSafe(
  token: string,
  options?: { env?: NodeJS.ProcessEnv; authOverride?: Auth | null }
) {
  const auth = getFirebaseAdminAuth(options);
  if (!auth) {
    throw new FirebaseAdminUnavailableError();
  }
  return auth.verifyIdToken(token);
}

/**
 * Primary server-side Firebase ID token verifier for authentication middleware.
 * Uses Firebase Admin SDK when configured; otherwise cryptographically verifies RS256 ID tokens
 * directly against Google's official public X.509 certificates for `projectId` (works reliably on Render
 * and other non-GCP hosts without requiring a service-account private key).
 */
export async function verifyFirebaseTokenForAuth(
  token: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    authOverride?: Auth | null;
    fetchFn?: typeof fetch;
    nowMs?: number;
    projectId?: string;
  }
): Promise<VerifiedFirebaseIdToken> {
  const auth = getFirebaseAdminAuth({
    env: options?.env,
    authOverride: options?.authOverride,
  });
  if (auth) {
    try {
      const decoded = await auth.verifyIdToken(token);
      return normalizeAdminDecodedToken(decoded);
    } catch (err) {
      throw classifyAdminVerifyError(err);
    }
  }
  return verifyFirebaseIdTokenWithPublicCerts(token, {
    env: options?.env,
    fetchFn: options?.fetchFn,
    nowMs: options?.nowMs,
    projectId: options?.projectId,
  });
}

export async function deleteFirebaseUserSafe(
  uid: string,
  options?: { env?: NodeJS.ProcessEnv; authOverride?: Auth | null }
): Promise<{ deleted: boolean; skippedReason?: string }> {
  const auth = getFirebaseAdminAuth(options);
  if (!auth) {
    return { deleted: false, skippedReason: 'firebase_admin_unavailable' };
  }
  await auth.deleteUser(uid);
  return { deleted: true };
}

export const adminAuth: Auth | null = getFirebaseAdminAuth();
