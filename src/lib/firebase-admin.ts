import { initializeApp, getApps, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };

export class FirebaseAdminUnavailableError extends Error {
  public readonly httpStatus = 503;
  public readonly code = 'FIREBASE_ADMIN_UNAVAILABLE';

  constructor(
    message = 'Firebase Admin credentials are not configured on this server.'
  ) {
    super(message);
    this.name = 'FirebaseAdminUnavailableError';
  }
}

/**
 * Returns true when the runtime has a credible Firebase Admin credential source
 * (explicit service-account env path or GCP/Cloud Run workload identity ADC).
 * Never invents or hardcodes service-account credentials.
 */
export function isFirebaseAdminConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  if (String(env.GOOGLE_APPLICATION_CREDENTIALS || '').trim().length > 0) return true;
  if (String(env.K_SERVICE || '').trim().length > 0) return true;
  if (String(env.GOOGLE_CLOUD_PROJECT || '').trim().length > 0) return true;
  if (String(env.GCLOUD_PROJECT || '').trim().length > 0) return true;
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
    cachedApp = getApps().length
      ? getApps()[0]
      : initializeApp({ projectId: firebaseConfig.projectId });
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
