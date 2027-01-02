import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {
  clearPublicCertCacheForTests,
  FirebaseAuthProviderUnavailableError,
  FirebaseTokenInvalidError,
  getExpectedFirebaseProjectId,
  isFirebaseAdminConfigured,
  verifyFirebaseIdTokenWithPublicCerts,
  verifyFirebaseTokenForAuth,
} from './firebase-admin.ts';
import { validateProductionConfig } from './prod-config.ts';

interface EphemeralSigner {
  privateKey: string;
  certPem: string;
  kid: string;
}

function createEphemeralX509Signer(kid: string): EphemeralSigner {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-oauth-test-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-nodes',
        '-subj',
        '/CN=scholarpress-test-signer',
      ],
      { stdio: 'ignore' }
    );
    return {
      privateKey: fs.readFileSync(keyPath, 'utf8'),
      certPem: fs.readFileSync(certPath, 'utf8'),
      kid,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: string
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function makeValidPayload(
  projectId: string,
  nowSec: number,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    iss: `https://securetoken.google.com/${projectId}`,
    aud: projectId,
    auth_time: nowSec - 30,
    user_id: 'google-uid-12345',
    sub: 'google-uid-12345',
    iat: nowSec - 10,
    exp: nowSec + 3600,
    email: 'student@example.edu',
    email_verified: true,
    name: 'Test Scholar',
    picture: 'https://lh3.googleusercontent.com/avatar.png',
    firebase: {
      identities: { 'google.com': ['10987654321'] },
      sign_in_provider: 'google.com',
    },
    ...overrides,
  };
}

function makeCertFetch(
  certs: Record<string, string>,
  opts: { status?: number; cacheControl?: string; onCall?: () => void } = {}
): typeof fetch {
  return (async () => {
    opts.onCall?.();
    const status = opts.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'cache-control' ? opts.cacheControl ?? 'public, max-age=3600' : null,
      },
      text: async () => JSON.stringify(certs),
    } as unknown as Response;
  }) as typeof fetch;
}

const signerA = createEphemeralX509Signer('kid-primary');
const signerB = createEphemeralX509Signer('kid-rotated');
const PROJECT_ID = getExpectedFirebaseProjectId({});

describe('Google / Firebase ID Token Public-Certificate Verification', () => {
  beforeEach(() => {
    clearPublicCertCacheForTests();
  });

  it('verifies a valid Google Sign-In Firebase ID token without Admin credentials (Render runtime)', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const token = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec),
      signerA.privateKey
    );

    const decoded = await verifyFirebaseTokenForAuth(token, {
      env: {},
      nowMs,
      fetchFn: makeCertFetch({ [signerA.kid]: signerA.certPem }),
    });

    assert.equal(decoded.uid, 'google-uid-12345');
    assert.equal(decoded.email, 'student@example.edu');
    assert.equal(decoded.email_verified, true);
    assert.equal(decoded.name, 'Test Scholar');
    assert.equal(decoded.aud, PROJECT_ID);
    assert.equal(decoded.iss, `https://securetoken.google.com/${PROJECT_ID}`);
    assert.equal(decoded.firebase?.sign_in_provider, 'google.com');
  });

  it('rejects expired ID tokens with 401 TOKEN_EXPIRED', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const expired = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec, { exp: nowSec - 5, iat: nowSec - 3600, auth_time: nowSec - 3600 }),
      signerA.privateKey
    );

    await assert.rejects(
      () =>
        verifyFirebaseIdTokenWithPublicCerts(expired, {
          nowMs,
          fetchFn: makeCertFetch({ [signerA.kid]: signerA.certPem }),
        }),
      (err: unknown) =>
        err instanceof FirebaseTokenInvalidError &&
        err.httpStatus === 401 &&
        err.code === 'TOKEN_EXPIRED'
    );
  });

  it('rejects incorrect audience and issuer claims with 401', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);

    const wrongAud = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec, { aud: 'other-firebase-project' }),
      signerA.privateKey
    );
    await assert.rejects(
      () =>
        verifyFirebaseIdTokenWithPublicCerts(wrongAud, {
          nowMs,
          fetchFn: makeCertFetch({ [signerA.kid]: signerA.certPem }),
        }),
      (err: unknown) =>
        err instanceof FirebaseTokenInvalidError &&
        err.httpStatus === 401 &&
        err.code === 'INVALID_AUDIENCE'
    );

    const wrongIss = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec, { iss: 'https://securetoken.google.com/other-firebase-project' }),
      signerA.privateKey
    );
    await assert.rejects(
      () =>
        verifyFirebaseIdTokenWithPublicCerts(wrongIss, {
          nowMs,
          fetchFn: makeCertFetch({ [signerA.kid]: signerA.certPem }),
        }),
      (err: unknown) =>
        err instanceof FirebaseTokenInvalidError &&
        err.httpStatus === 401 &&
        err.code === 'INVALID_ISSUER'
    );
  });

  it('rejects tampered signatures, algorithm confusion, and malformed tokens with 401', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const certFetch = makeCertFetch({ [signerA.kid]: signerA.certPem });

    // Signed by signerB while claiming kid-primary
    const forgedSig = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec),
      signerB.privateKey
    );
    await assert.rejects(
      () => verifyFirebaseIdTokenWithPublicCerts(forgedSig, { nowMs, fetchFn: certFetch }),
      (err: unknown) => err instanceof FirebaseTokenInvalidError && err.httpStatus === 401
    );

    // Algorithm confusion (none / HS256)
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', kid: signerA.kid })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(makeValidPayload(PROJECT_ID, nowSec))).toString('base64url');
    await assert.rejects(
      () => verifyFirebaseIdTokenWithPublicCerts(`${algNoneHeader}.${payload}.sig`, { nowMs, fetchFn: certFetch }),
      (err: unknown) => err instanceof FirebaseTokenInvalidError && err.httpStatus === 401
    );

    // Malformed strings
    for (const bad of ['', 'not-a-jwt', 'a.b', 'a.b.c.d']) {
      await assert.rejects(
        () => verifyFirebaseIdTokenWithPublicCerts(bad, { nowMs, fetchFn: certFetch }),
        (err: unknown) => err instanceof FirebaseTokenInvalidError && err.httpStatus === 401
      );
    }

    // Future iat / auth_time
    const futureIat = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec, { iat: nowSec + 600 }),
      signerA.privateKey
    );
    await assert.rejects(
      () => verifyFirebaseIdTokenWithPublicCerts(futureIat, { nowMs, fetchFn: certFetch }),
      (err: unknown) => err instanceof FirebaseTokenInvalidError && err.httpStatus === 401
    );
  });

  it('distinguishes temporary Google certificate outage (503 retryable) from invalid tokens (401)', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const token = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec),
      signerA.privateKey
    );

    // Network failure
    const networkFailFetch = (async () => {
      throw new Error('fetch failed: ECONNRESET');
    }) as typeof fetch;

    await assert.rejects(
      () => verifyFirebaseIdTokenWithPublicCerts(token, { nowMs, fetchFn: networkFailFetch }),
      (err: unknown) =>
        err instanceof FirebaseAuthProviderUnavailableError &&
        err.httpStatus === 503 &&
        err.retryable === true
    );

    // Non-200 HTTP response from Google certs endpoint
    await assert.rejects(
      () =>
        verifyFirebaseIdTokenWithPublicCerts(token, {
          nowMs,
          fetchFn: makeCertFetch({}, { status: 502 }),
        }),
      (err: unknown) =>
        err instanceof FirebaseAuthProviderUnavailableError &&
        err.httpStatus === 503 &&
        err.retryable === true
    );
  });

  it('caches certificates and throttles unknown-kid refresh attempts', async () => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    let fetchCount = 0;

    const certFetch = makeCertFetch(
      { [signerA.kid]: signerA.certPem },
      { cacheControl: 'public, max-age=3600', onCall: () => { fetchCount += 1; } }
    );

    const validToken = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerA.kid },
      makeValidPayload(PROJECT_ID, nowSec),
      signerA.privateKey
    );
    await verifyFirebaseIdTokenWithPublicCerts(validToken, { nowMs, fetchFn: certFetch });
    await verifyFirebaseIdTokenWithPublicCerts(validToken, { nowMs: nowMs + 5000, fetchFn: certFetch });
    assert.equal(fetchCount, 1, 'Expected cached cert reuse');

    // Unknown kid within 10s cooldown must NOT hammer Google's endpoint
    const unknownKidToken = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: 'kid-attacker-random' },
      makeValidPayload(PROJECT_ID, nowSec),
      signerB.privateKey
    );
    await assert.rejects(
      () => verifyFirebaseIdTokenWithPublicCerts(unknownKidToken, { nowMs: nowMs + 2000, fetchFn: certFetch }),
      (err: unknown) => err instanceof FirebaseTokenInvalidError && err.httpStatus === 401
    );
    assert.equal(fetchCount, 1, 'Expected unknown-kid cooldown to prevent outbound storm');

    // After cooldown expires, key rotation refreshes cleanly
    const rotatedFetch = makeCertFetch(
      { [signerB.kid]: signerB.certPem },
      { cacheControl: 'public, max-age=3600', onCall: () => { fetchCount += 1; } }
    );
    const rotatedToken = signJwt(
      { alg: 'RS256', typ: 'JWT', kid: signerB.kid },
      makeValidPayload(PROJECT_ID, nowSec),
      signerB.privateKey
    );
    const decodedRotated = await verifyFirebaseIdTokenWithPublicCerts(rotatedToken, {
      nowMs: nowMs + 15_000,
      fetchFn: rotatedFetch,
    });
    assert.equal(decodedRotated.uid, 'google-uid-12345');
    assert.equal(fetchCount, 2, 'Expected single refresh after cooldown for rotated kid');
  });

  it('uses Admin SDK when provided and classifies Admin errors accurately', async () => {
    const expiredAuth = {
      verifyIdToken: async () => {
        const err = Object.assign(new Error('Token expired'), { code: 'auth/id-token-expired' });
        throw err;
      },
    } as never;

    await assert.rejects(
      () => verifyFirebaseTokenForAuth('any.jwt.tok', { authOverride: expiredAuth }),
      (err: unknown) =>
        err instanceof FirebaseTokenInvalidError &&
        err.httpStatus === 401 &&
        err.code === 'TOKEN_EXPIRED'
    );

    const outageAuth = {
      verifyIdToken: async () => {
        const err = Object.assign(new Error('network error fetching public key'), { code: 'auth/internal-error' });
        throw err;
      },
    } as never;

    await assert.rejects(
      () => verifyFirebaseTokenForAuth('any.jwt.tok', { authOverride: outageAuth }),
      (err: unknown) =>
        err instanceof FirebaseAuthProviderUnavailableError &&
        err.httpStatus === 503 &&
        err.retryable === true
    );
  });
});

describe('Google OAuth Config, Security & Frontend Contracts', () => {
  it('detects Render-friendly Admin credential env vars without flagging bare env', () => {
    assert.equal(isFirebaseAdminConfigured({}), false);
    assert.equal(
      isFirebaseAdminConfigured({ GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json' }),
      true
    );
    assert.equal(
      isFirebaseAdminConfigured({ FIREBASE_SERVICE_ACCOUNT_JSON: '{"project_id":"x"}' }),
      true
    );
    assert.equal(
      isFirebaseAdminConfigured({
        FIREBASE_CLIENT_EMAIL: 'svc@x.iam.gserviceaccount.com',
        FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\n...',
      }),
      true
    );

    const report = validateProductionConfig({
      NODE_ENV: 'production',
      DB_BACKEND: 'mongodb',
      MONGODB_URI: 'mongodb+srv://user:pass@cluster.mongodb.net/scholarpress',
      MONGODB_DB_NAME: 'scholarpress',
      SESSION_SECRET: 'a-very-long-random-production-session-secret-123456',
      APP_BASE_URL: 'https://scholarpress.onrender.com',
    });
    assert.equal(report.checks.firebaseAdmin.status, 'disabled');
    assert.match(report.checks.firebaseAdmin.summary, /public X\.509 certificates/i);
  });

  it('enforces verified-email account-linking protection and preserves native sp1 session path', () => {
    const authMw = fs.readFileSync('src/middleware/auth.ts', 'utf8');
    assert.match(authMw, /verifyFirebaseTokenForAuth/);
    assert.match(authMw, /UNVERIFIED_EMAIL/);
    assert.match(authMw, /token\.startsWith\('sp1\.'\)/);
    assert.match(authMw, /FirebaseAuthProviderUnavailableError/);
    assert.match(authMw, /FirebaseTokenInvalidError/);
  });

  it('guards against duplicate social auth requests and surfaces mobile redirect errors cleanly', () => {
    const sharedJs = fs.readFileSync('src/js/auth-shared.js', 'utf8');
    const firebaseJs = fs.readFileSync('src/js/firebase.js', 'utf8');
    const mainJs = fs.readFileSync('src/main.js', 'utf8');

    assert.match(sharedJs, /socialAuthInFlight/);
    assert.match(sharedJs, /isFirebaseCancellationError/);
    assert.match(sharedJs, /__spSocialAuthInFlight/);
    assert.match(sharedJs, /err\?\.status === 401/);
    assert.match(firebaseJs, /export function isFirebaseCancellationError/);
    assert.match(mainJs, /globalThis\.__spSocialAuthInFlight/);
    assert.match(mainJs, /formatFirebaseAuthError\(err,\s*redirectRes\.providerLabel/);
  });
});
