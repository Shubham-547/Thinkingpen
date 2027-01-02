import { getMongoConfig, MongoConfigError } from '../db/mongo/config.ts';
import { assertMongoOnlyBackendConfig } from '../db/mongo/mode.ts';
import { isFirebaseAdminConfigured } from './firebase-admin.ts';
import { getCreatorStorageStatus, getObjectStorageConfig } from './media.ts';
import { getPaymentGatewayConfig } from './payments.ts';
import {
  getConfiguredSuperAdminEmail,
  resolveSessionSecret,
  validateAppUrlConfig,
} from './security.ts';

/**
 * Centralized, Secret-Safe Production Configuration Validator
 *
 * Strictly distinguishes:
 * - Mandatory infrastructure (`mongodb`, `sessionSecret`, `appUrl`):
 *   Must be valid before serving production traffic.
 * - Optional feature integrations (`storage`, `firebaseAdmin`, `email`, `razorpay`, `adminEmail`):
 *   Never block startup, public browsing, or free content when unconfigured;
 *   each feature fails closed cleanly when invoked (e.g. HTTP 503).
 *
 * NEVER includes secret values, passwords, tokens, API keys, or connection URIs in output.
 */

export type ConfigCheckStatus = 'ready' | 'disabled' | 'misconfigured' | 'error';

export interface ConfigCheckResult {
  area:
    | 'mongodb'
    | 'sessionSecret'
    | 'appUrl'
    | 'storage'
    | 'firebaseAdmin'
    | 'email'
    | 'razorpay'
    | 'adminEmail';
  tier: 'mandatory' | 'optional';
  status: ConfigCheckStatus;
  summary: string;
  issues: string[];
  warnings: string[];
}

export interface ProductionConfigReport {
  isProduction: boolean;
  mandatoryOk: boolean;
  checks: Record<ConfigCheckResult['area'], ConfigCheckResult>;
  errors: string[];
  warnings: string[];
  disabledFeatures: string[];
}

export class ProductionConfigError extends Error {
  public readonly errors: string[];

  constructor(errors: string[]) {
    super(`Production configuration validation failed: ${errors.join(' | ')}`);
    this.name = 'ProductionConfigError';
    this.errors = errors;
  }
}

function clean(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function validateProductionConfig(
  env: NodeJS.ProcessEnv = process.env
): ProductionConfigReport {
  const isProduction = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';

  // 1. MongoDB (Mandatory)
  const mongoIssues: string[] = [];
  const mongoWarnings: string[] = [];
  let mongoStatus: ConfigCheckStatus = 'ready';
  try {
    assertMongoOnlyBackendConfig(env);
    const mongoCfg = getMongoConfig(env);
    if (isProduction && mongoCfg.uri.toLowerCase().startsWith('mongodb://')) {
      mongoWarnings.push(
        'MONGODB_URI uses mongodb:// instead of mongodb+srv://; confirm TLS is explicitly enabled in Atlas/host configuration.'
      );
    }
  } catch (err) {
    mongoStatus = 'error';
    if (err instanceof MongoConfigError) {
      mongoIssues.push(err.message);
    } else if (err instanceof Error) {
      mongoIssues.push(err.message);
    } else {
      mongoIssues.push('MongoDB configuration is invalid or missing.');
    }
  }
  const mongodb: ConfigCheckResult = {
    area: 'mongodb',
    tier: 'mandatory',
    status: mongoStatus,
    summary:
      mongoStatus === 'ready'
        ? 'MongoDB-only configuration validated.'
        : 'MongoDB configuration missing or invalid.',
    issues: mongoIssues,
    warnings: mongoWarnings,
  };

  // 2. SESSION_SECRET (Mandatory in production)
  const sessionIssues: string[] = [];
  let sessionStatus: ConfigCheckStatus = 'ready';
  try {
    resolveSessionSecret(env);
  } catch (err) {
    sessionStatus = 'error';
    sessionIssues.push(err instanceof Error ? err.message : 'SESSION_SECRET is invalid.');
  }
  const sessionSecret: ConfigCheckResult = {
    area: 'sessionSecret',
    tier: 'mandatory',
    status: sessionStatus,
    summary:
      sessionStatus === 'ready'
        ? isProduction
          ? 'SESSION_SECRET meets production strength requirements.'
          : 'Non-production session secret configured.'
        : 'SESSION_SECRET failed production validation.',
    issues: sessionIssues,
    warnings: [],
  };

  // 3. Application URL & ALLOWED_ORIGINS (Mandatory in production)
  const appUrlCheck = validateAppUrlConfig(env);
  const appUrl: ConfigCheckResult = {
    area: 'appUrl',
    tier: 'mandatory',
    status: appUrlCheck.valid ? 'ready' : isProduction ? 'error' : 'misconfigured',
    summary: appUrlCheck.valid
      ? 'Application URL and origin policy validated.'
      : 'Application URL or ALLOWED_ORIGINS configuration has issues.',
    issues: isProduction ? appUrlCheck.issues : [],
    warnings: isProduction ? [] : appUrlCheck.issues,
  };

  // 4. Object Storage (Optional for browsing/free content; mandatory for production creator/avatar uploads)
  const storageState = getCreatorStorageStatus(env);
  const storageCfg = getObjectStorageConfig(env);
  const storageWarnings: string[] = [];
  const storageIssues: string[] = [];
  let storageStatus: ConfigCheckStatus = 'ready';

  if (storageCfg) {
    try {
      const parsedEndpoint = new URL(storageCfg.endpoint);
      if (isProduction && parsedEndpoint.protocol !== 'https:') {
        storageStatus = 'misconfigured';
        storageIssues.push('S3_ENDPOINT must use https:// in production.');
      }
    } catch {
      storageStatus = 'misconfigured';
      storageIssues.push('S3_ENDPOINT is not a valid URL.');
    }
    if (isProduction && !storageCfg.publicCdnUrl) {
      storageWarnings.push('S3_PUBLIC_CDN_URL is unset; media will be served via signed/proxied endpoints.');
    }
  } else if (isProduction) {
    storageStatus = 'disabled';
    storageWarnings.push(
      `Persistent object storage is unconfigured (missing: ${storageState.missingEnvVars.join(', ')}). Creator and avatar uploads will return HTTP 503.`
    );
  } else {
    storageStatus = 'ready';
    storageWarnings.push('Object storage is unset; using non-production local/chunked disk storage.');
  }

  const storage: ConfigCheckResult = {
    area: 'storage',
    tier: 'optional',
    status: storageStatus,
    summary:
      storageStatus === 'ready'
        ? storageCfg
          ? 'Persistent S3/R2 object storage configured.'
          : 'Local/chunked storage active (non-production only).'
        : storageStatus === 'misconfigured'
          ? 'Object storage endpoint configuration is invalid.'
          : 'Creator and avatar uploads disabled until S3/R2 is configured.',
    issues: storageIssues,
    warnings: storageWarnings,
  };

  // 5. Firebase Admin (Optional — Google/social ID token verification uses public X.509 certs automatically)
  const fbReady = isFirebaseAdminConfigured(env);
  const firebaseAdmin: ConfigCheckResult = {
    area: 'firebaseAdmin',
    tier: 'optional',
    status: fbReady ? 'ready' : 'disabled',
    summary: fbReady
      ? 'Firebase Admin credential source detected.'
      : 'Firebase Admin credentials unset; Google/social ID token verification uses Google public X.509 certificates while privileged Admin actions (e.g. Firebase user deletion) are skipped.',
    issues: [],
    warnings: fbReady
      ? []
      : ['Firebase Admin service account is not configured; Google/social sign-in still works via public-certificate RS256 verification.'],
  };

  // 6. Email Provider (Optional — OTP & password reset return HTTP 503 when unset)
  const brevoKey = clean(env.BREVO_API_KEY);
  const resendKey = clean(env.RESEND_API_KEY);
  const smtpUser = clean(env.SMTP_USER);
  const smtpPass = clean(env.SMTP_PASS);
  const smtpPortRaw = clean(env.SMTP_PORT);
  const emailFromRaw = clean(env.EMAIL_FROM);
  const brevoSenderRaw = clean(env.BREVO_SENDER_EMAIL);
  const resendFromRaw = clean(env.RESEND_FROM);
  const smtpFromRaw = clean(env.SMTP_FROM);
  const hasSmtp = Boolean(smtpUser && smtpPass);
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const extractEmail = (raw: string): string => {
    const m = raw.match(/<([^>\s]+@[^>\s]+)>$/);
    return m ? m[1] : raw;
  };
  const hasValidEmailFrom = Boolean(emailFromRaw && emailRegex.test(extractEmail(emailFromRaw)));
  const hasAnySender = Boolean(
    hasValidEmailFrom ||
      (brevoSenderRaw && emailRegex.test(extractEmail(brevoSenderRaw))) ||
      (resendFromRaw && emailRegex.test(extractEmail(resendFromRaw))) ||
      (smtpFromRaw && emailRegex.test(extractEmail(smtpFromRaw))) ||
      (smtpUser && emailRegex.test(smtpUser))
  );

  const emailIssues: string[] = [];
  const emailWarnings: string[] = [];
  let emailStatus: ConfigCheckStatus = 'disabled';

  if (emailFromRaw && !hasValidEmailFrom) {
    emailIssues.push('EMAIL_FROM format is invalid; provide a valid sender email address.');
  }
  if (Boolean(smtpUser) !== Boolean(smtpPass)) {
    emailWarnings.push('Partial SMTP credentials detected; both SMTP_USER and SMTP_PASS are required.');
  }
  if (smtpPortRaw) {
    const parsedPort = Number(smtpPortRaw);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      emailWarnings.push('SMTP_PORT is invalid; expected an integer port between 1 and 65535.');
    }
  }

  if (brevoKey && brevoKey.startsWith('xsmtpsib-')) {
    emailStatus = 'misconfigured';
    emailIssues.push(
      'BREVO_API_KEY appears to be an SMTP password (xsmtpsib-); provide a Brevo REST API key (xkeysib-).'
    );
  } else if (emailFromRaw && !hasValidEmailFrom && (brevoKey || resendKey || hasSmtp)) {
    emailStatus = 'misconfigured';
  } else if (brevoKey || resendKey) {
    emailStatus = 'ready';
    if (!hasAnySender) {
      emailWarnings.push(
        'No verified sender email is configured (set EMAIL_FROM and optional EMAIL_FROM_NAME for reliable delivery).'
      );
    }
  } else if (hasSmtp) {
    emailStatus = 'ready';
    if (String(env.RENDER || '').trim().toLowerCase() === 'true' || isProduction) {
      emailWarnings.push(
        'Only SMTP credentials are configured; configure BREVO_API_KEY or RESEND_API_KEY (HTTPS port 443) for reliable cloud delivery.'
      );
    }
  } else {
    emailStatus = 'disabled';
    emailWarnings.push(
      'Email delivery is unconfigured; OTP signup and password reset routes will return HTTP 503.'
    );
  }

  const email: ConfigCheckResult = {
    area: 'email',
    tier: 'optional',
    status: emailStatus,
    summary:
      emailStatus === 'ready'
        ? brevoKey
          ? 'Brevo HTTPS email API configured.'
          : resendKey
            ? 'Resend HTTPS email API configured.'
            : 'SMTP email transport configured.'
        : emailStatus === 'misconfigured'
          ? 'Email provider configuration is invalid.'
          : 'Email-dependent routes disabled (HTTP 503) until a provider is configured.',
    issues: emailIssues,
    warnings: emailWarnings,
  };

  // 7. Razorpay (Optional — paid checkout fails closed with HTTP 503 when incomplete/test in prod)
  const payCfg = getPaymentGatewayConfig(env);
  const razorpayIssues: string[] = [];
  const razorpayWarnings: string[] = [];
  let razorpayStatus: ConfigCheckStatus = 'disabled';

  if (isProduction) {
    if (payCfg.configured && payCfg.mode === 'live' && payCfg.webhookConfigured) {
      razorpayStatus = 'ready';
    } else if (payCfg.configured && payCfg.mode !== 'live') {
      razorpayStatus = 'misconfigured';
      razorpayIssues.push(
        'Test/sandbox Razorpay keys are configured in production; paid checkout remains disabled (HTTP 503).'
      );
    } else if (payCfg.configured && !payCfg.webhookConfigured) {
      razorpayStatus = 'misconfigured';
      razorpayIssues.push(
        'RAZORPAY_WEBHOOK_SECRET is missing; paid checkout remains disabled (HTTP 503).'
      );
    } else {
      razorpayStatus = 'disabled';
      razorpayWarnings.push(
        'Razorpay live credentials are not configured; paid checkout returns HTTP 503 while free content remains available.'
      );
    }
  } else {
    razorpayStatus = 'ready';
    if (!payCfg.configured) {
      razorpayWarnings.push('Razorpay keys unset; sandbox checkout mode active (non-production only).');
    }
  }

  const razorpay: ConfigCheckResult = {
    area: 'razorpay',
    tier: 'optional',
    status: razorpayStatus,
    summary:
      razorpayStatus === 'ready'
        ? payCfg.mode === 'live'
          ? 'Razorpay live gateway and webhook secret configured.'
          : 'Razorpay sandbox mode active (non-production).'
        : razorpayStatus === 'misconfigured'
          ? 'Razorpay production configuration is incomplete or uses test keys.'
          : 'Paid checkout disabled (HTTP 503) until live Razorpay keys and webhook secret are set.',
    issues: razorpayIssues,
    warnings: razorpayWarnings,
  };

  // 8. ADMIN_EMAIL (Optional for startup/browsing; required to grant/protect Primary Super Admin)
  const rawAdminEmail = clean(env.ADMIN_EMAIL);
  const resolvedAdminEmail = getConfiguredSuperAdminEmail(env);
  let adminStatus: ConfigCheckStatus = 'ready';
  const adminIssues: string[] = [];
  const adminWarnings: string[] = [];

  if (!rawAdminEmail) {
    adminStatus = 'disabled';
    adminWarnings.push(
      'ADMIN_EMAIL is not configured; Primary Super Admin privileges and bootstrap-admin are disabled.'
    );
  } else if (!resolvedAdminEmail) {
    adminStatus = 'misconfigured';
    adminIssues.push('ADMIN_EMAIL is not a valid email address.');
  }

  const adminEmail: ConfigCheckResult = {
    area: 'adminEmail',
    tier: 'optional',
    status: adminStatus,
    summary:
      adminStatus === 'ready'
        ? 'Primary Super Admin email configured via ADMIN_EMAIL.'
        : adminStatus === 'misconfigured'
          ? 'ADMIN_EMAIL format is invalid.'
          : 'ADMIN_EMAIL unset; Primary Super Admin actions fail closed.',
    issues: adminIssues,
    warnings: adminWarnings,
  };

  const checks: ProductionConfigReport['checks'] = {
    mongodb,
    sessionSecret,
    appUrl,
    storage,
    firebaseAdmin,
    email,
    razorpay,
    adminEmail,
  };

  const allChecks = Object.values(checks);
  const errors = allChecks
    .filter((c) => c.tier === 'mandatory')
    .flatMap((c) => c.issues);
  const warnings = allChecks.flatMap((c) => [
    ...(c.tier === 'optional' ? c.issues : []),
    ...c.warnings,
  ]);
  const disabledFeatures = allChecks
    .filter((c) => c.tier === 'optional' && (c.status === 'disabled' || c.status === 'misconfigured'))
    .map((c) => `${c.area} (${c.status})`);

  return {
    isProduction,
    mandatoryOk: errors.length === 0,
    checks,
    errors,
    warnings,
    disabledFeatures,
  };
}

/**
 * Throws ProductionConfigError when mandatory infrastructure configuration is invalid.
 * Never throws for unconfigured optional integrations.
 */
export function assertMandatoryProductionConfig(
  env: NodeJS.ProcessEnv = process.env
): ProductionConfigReport {
  const report = validateProductionConfig(env);
  if (report.isProduction && !report.mandatoryOk) {
    throw new ProductionConfigError(report.errors);
  }
  return report;
}

/**
 * Secret-free human-readable startup summary of production readiness configuration.
 */
export function formatConfigReportForLog(report: ProductionConfigReport): string {
  const lines = Object.values(report.checks).map(
    (c) => `  - ${c.area} [${c.tier}]: ${c.status.toUpperCase()} — ${c.summary}`
  );
  if (report.disabledFeatures.length > 0) {
    lines.push(`  Disabled/degraded optional features: ${report.disabledFeatures.join(', ')}`);
  }
  return lines.join('\n');
}
