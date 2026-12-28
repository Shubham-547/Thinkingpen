import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
  assertProductionCreatorStorageReady,
  getCreatorStorageStatus,
  getMissingObjectStorageEnvVars,
  isLocalCreatorStorageAllowed,
  isObjectStorageConfigured,
  ObjectStorageUnavailableError,
} from '../../lib/media.ts';
import {
  assertMandatoryProductionConfig,
  formatConfigReportForLog,
  ProductionConfigError,
  validateProductionConfig,
} from '../../lib/prod-config.ts';
import {
  getConfiguredSuperAdminEmail,
  getSuperAdminEmails,
  getTrustedAppBaseUrl,
  parseAllowedOrigins,
  validateAppUrlConfig,
} from '../../lib/security.ts';
import { isSuperAdminEmail } from '../../middleware/auth.ts';
import { isLoadTestMailMockEnabled } from '../../lib/mailer.ts';

const TEST_FAKE_URI =
  'mongodb+srv://dummy_user:s3cr3t_test_pass@example-cluster.invalid/app_prod?retryWrites=true&w=majority';
const STRONG_SECRET = crypto.randomBytes(32).toString('hex');

const MINIMAL_PROD_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'production',
  DB_BACKEND: 'mongodb',
  MONGODB_URI: TEST_FAKE_URI,
  MONGODB_DB_NAME: 'scholarpress_prod_mock',
  SESSION_SECRET: STRONG_SECRET,
  APP_BASE_URL: 'https://scholarpress.example.com',
};

describe('Final Production Readiness — Storage, Config, Admin, Build & Runbook', () => {
  it('blocks creator local disk fallback in production when S3/R2 is missing while preserving dev/staging', () => {
    assert.equal(isLocalCreatorStorageAllowed({ NODE_ENV: 'production' }), false);
    assert.equal(isLocalCreatorStorageAllowed({ NODE_ENV: 'development' }), true);
    assert.equal(isLocalCreatorStorageAllowed({ NODE_ENV: 'staging' }), true);

    const prodMissing = getCreatorStorageStatus({ NODE_ENV: 'production' });
    assert.equal(prodMissing.configured, false);
    assert.equal(prodMissing.mode, 'unavailable');
    assert.equal(prodMissing.localFallbackAllowed, false);
    assert.equal(prodMissing.uploadsAvailable, false);
    assert.deepEqual(getMissingObjectStorageEnvVars({ NODE_ENV: 'production' }), [
      'S3_BUCKET',
      'S3_ENDPOINT',
      'S3_ACCESS_KEY_ID',
      'S3_SECRET_ACCESS_KEY',
    ]);

    assert.throws(
      () => assertProductionCreatorStorageReady({ NODE_ENV: 'production' }),
      (err: unknown) =>
        err instanceof ObjectStorageUnavailableError &&
        err.httpStatus === 503 &&
        err.code === 'OBJECT_STORAGE_UNAVAILABLE' &&
        err.missingEnvVars.includes('S3_BUCKET')
    );

    // Development & staging preserve local/chunked fallback
    const devStatus = getCreatorStorageStatus({ NODE_ENV: 'development' });
    assert.equal(devStatus.mode, 'local');
    assert.equal(devStatus.localFallbackAllowed, true);
    assert.equal(devStatus.uploadsAvailable, true);
    assert.doesNotThrow(() => assertProductionCreatorStorageReady({ NODE_ENV: 'staging' }));

    // Production with full S3/R2 config succeeds cleanly
    const s3Env: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      S3_BUCKET: 'sp-prod-bucket',
      S3_ENDPOINT: 'https://example-r2.invalid',
      S3_REGION: 'auto',
      S3_ACCESS_KEY_ID: 'fake_access_key_id',
      S3_SECRET_ACCESS_KEY: 'fake_secret_access_key',
      S3_PUBLIC_CDN_URL: 'https://cdn.example.com',
    };
    assert.equal(isObjectStorageConfigured(s3Env), true);
    const prodReady = assertProductionCreatorStorageReady(s3Env);
    assert.equal(prodReady.mode, 's3');
    assert.equal(prodReady.uploadsAvailable, true);
    assert.equal(prodReady.publicCdnConfigured, true);
  });

  it('enforces pre-multer production storage guards on all creator upload routes', () => {
    const creatorSrc = fs.readFileSync('src/routes/creator.ts', 'utf8');

    // Eager storage directory creation must only run when local storage is allowed
    assert.ok(creatorSrc.includes('isLocalCreatorStorageAllowed() && !fs.existsSync(storageRoot)'));

    // presign fails closed before chunked fallback
    const presignIdx = creatorSrc.indexOf("router.post('/uploads/presign'");
    assert.ok(presignIdx > -1);
    const presignHead = creatorSrc.slice(presignIdx, presignIdx + 160);
    assert.ok(presignHead.includes('requirePersistentCreatorStorage'));

    // chunk receiver guards BEFORE chunkUpload.single
    const chunkIdx = creatorSrc.indexOf("'/uploads/chunk'");
    assert.ok(chunkIdx > -1);
    const chunkHead = creatorSrc.slice(chunkIdx, chunkIdx + 200);
    const guardPosChunk = chunkHead.indexOf('requirePersistentCreatorStorage');
    const multerPosChunk = chunkHead.indexOf("chunkUpload.single('chunk')");
    assert.ok(guardPosChunk > -1 && multerPosChunk > guardPosChunk);

    // chunk/complete guards
    const completeChunkIdx = creatorSrc.indexOf("router.post('/uploads/chunk/complete'");
    assert.ok(completeChunkIdx > -1);
    assert.ok(creatorSrc.slice(completeChunkIdx, completeChunkIdx + 160).includes('requirePersistentCreatorStorage'));

    // single file upload guards BEFORE upload.single('file')
    const singleIdx = creatorSrc.indexOf("'/contents/:id/files'");
    assert.ok(singleIdx > -1);
    const singleHead = creatorSrc.slice(singleIdx, singleIdx + 200);
    assert.ok(
      singleHead.indexOf('requirePersistentCreatorStorage') > -1 &&
        singleHead.indexOf('requirePersistentCreatorStorage') < singleHead.indexOf("upload.single('file')")
    );

    // batch upload guards BEFORE upload.array('files', 20)
    const batchIdx = creatorSrc.indexOf("'/contents/:id/files/batch'");
    assert.ok(batchIdx > -1);
    const batchHead = creatorSrc.slice(batchIdx, batchIdx + 200);
    assert.ok(
      batchHead.indexOf('requirePersistentCreatorStorage') > -1 &&
        batchHead.indexOf('requirePersistentCreatorStorage') < batchHead.indexOf("upload.array('files', 20)")
    );
  });

  it('validates mandatory vs optional production config without leaking secrets or blocking free browsing', () => {
    const report = validateProductionConfig(MINIMAL_PROD_ENV);
    assert.equal(report.isProduction, true);
    assert.equal(report.mandatoryOk, true);
    assert.deepEqual(report.errors, []);
    assert.equal(report.checks.mongodb.status, 'ready');
    assert.equal(report.checks.sessionSecret.status, 'ready');
    assert.equal(report.checks.appUrl.status, 'ready');

    // Optional integrations fail closed/disabled without failing mandatory startup
    assert.equal(report.checks.storage.status, 'disabled');
    assert.equal(report.checks.firebaseAdmin.status, 'disabled');
    assert.equal(report.checks.email.status, 'disabled');
    assert.equal(report.checks.razorpay.status, 'disabled');
    assert.equal(report.checks.adminEmail.status, 'disabled');
    assert.doesNotThrow(() => assertMandatoryProductionConfig(MINIMAL_PROD_ENV));

    // Secret-free log formatting
    const formatted = formatConfigReportForLog(report);
    assert.equal(formatted.includes('s3cr3t_test_pass'), false);
    assert.equal(formatted.includes(STRONG_SECRET), false);
    assert.equal(formatted.includes('dummy_user'), false);

    // Mandatory errors fail fast
    assert.throws(
      () =>
        assertMandatoryProductionConfig({
          NODE_ENV: 'production',
          DB_BACKEND: 'mongodb',
          MONGODB_URI: TEST_FAKE_URI,
          MONGODB_DB_NAME: 'scholarpress_staging',
          SESSION_SECRET: 'short',
          APP_BASE_URL: 'http://insecure.example.com',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProductionConfigError);
        const msg = err.message;
        assert.equal(msg.includes('s3cr3t_test_pass'), false);
        assert.match(msg, /scholarpress_staging/i);
        assert.match(msg, /SESSION_SECRET/i);
        assert.match(msg, /https:\/\//i);
        return true;
      }
    );

    // Misconfigured optional keys are flagged cleanly without leaking key text
    const badBrevoKey = 'xsmtpsib-fake-smtp-password-never-log';
    const badTestRzpKey = 'rzp_test_fake_key_never_log';
    const optReport = validateProductionConfig({
      ...MINIMAL_PROD_ENV,
      BREVO_API_KEY: badBrevoKey,
      RAZORPAY_KEY_ID: badTestRzpKey,
      RAZORPAY_KEY_SECRET: 'fake_secret_never_log',
      ADMIN_EMAIL: 'not-an-email',
      S3_BUCKET: 'b',
      S3_ENDPOINT: 'http://insecure-s3.invalid',
      S3_ACCESS_KEY_ID: 'k',
      S3_SECRET_ACCESS_KEY: 's',
    });
    assert.equal(optReport.mandatoryOk, true);
    assert.equal(optReport.checks.email.status, 'misconfigured');
    assert.equal(optReport.checks.razorpay.status, 'misconfigured');
    assert.equal(optReport.checks.adminEmail.status, 'misconfigured');
    assert.equal(optReport.checks.storage.status, 'misconfigured');
    const serialized = JSON.stringify(optReport);
    assert.equal(serialized.includes(badBrevoKey), false);
    assert.equal(serialized.includes(badTestRzpKey), false);
    assert.equal(serialized.includes('fake_secret_never_log'), false);
  });

  it('sources Primary Super Admin strictly from ADMIN_EMAIL and fails closed when unset/invalid', () => {
    assert.equal(getConfiguredSuperAdminEmail({}), null);
    assert.deepEqual(getSuperAdminEmails({}), []);
    assert.equal(getConfiguredSuperAdminEmail({ ADMIN_EMAIL: 'invalid' }), null);
    assert.equal(isSuperAdminEmail('anything@example.com', {}), false);
    assert.equal(isSuperAdminEmail('', {}), false);

    const configuredEnv = { ADMIN_EMAIL: '  Owner@ScholarPress.ORG ' };
    assert.equal(getConfiguredSuperAdminEmail(configuredEnv), 'owner@scholarpress.org');
    assert.deepEqual(getSuperAdminEmails(configuredEnv), ['owner@scholarpress.org']);
    assert.equal(isSuperAdminEmail('owner@scholarpress.org', configuredEnv), true);
    assert.equal(isSuperAdminEmail('other@scholarpress.org', configuredEnv), false);

    // Ensure hardcoded personal email was removed from runtime auth/UI source files
    for (const file of [
      'src/middleware/auth.ts',
      'src/db/mongo/repositories/auth.ts',
      'src/js/pages-admin.js',
    ]) {
      const src = fs.readFileSync(file, 'utf8');
      assert.equal(
        src.includes('personal.shubham1872@gmail.com'),
        false,
        `${file} must not hardcode personal admin email`
      );
    }
  });

  it('validates APP_BASE_URL and ALLOWED_ORIGINS strictly without allowing wildcards in production', () => {
    const parsed = parseAllowedOrigins({
      NODE_ENV: 'production',
      ALLOWED_ORIGINS: 'https://app.example.com/, *, http://plain.example.com, not-a-url',
    });
    assert.deepEqual(parsed.origins, ['https://app.example.com']);
    assert.equal(parsed.invalid.length, 3);

    const badUrlCheck = validateAppUrlConfig({
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://localhost:3000',
      ALLOWED_ORIGINS: '*',
    });
    assert.equal(badUrlCheck.valid, false);
    assert.ok(badUrlCheck.issues.length >= 2);

    const goodUrlCheck = validateAppUrlConfig({
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://scholarpress.example.com',
      ALLOWED_ORIGINS: 'https://www.scholarpress.example.com/',
    });
    assert.equal(goodUrlCheck.valid, true);
    assert.equal(goodUrlCheck.configuredUrl, 'https://scholarpress.example.com');

    // Trusted URL rejects arbitrary untrusted request origin hints
    const prevBase = process.env.APP_BASE_URL;
    const prevApp = process.env.APP_URL;
    const prevPub = process.env.PUBLIC_APP_URL;
    const prevRender = process.env.RENDER_EXTERNAL_URL;
    const prevEnv = process.env.NODE_ENV;
    try {
      delete process.env.APP_BASE_URL;
      delete process.env.APP_URL;
      delete process.env.PUBLIC_APP_URL;
      delete process.env.RENDER_EXTERNAL_URL;
      process.env.NODE_ENV = 'production';
      assert.equal(
        getTrustedAppBaseUrl('https://evil.example.org'),
        'https://scholarpress.onrender.com'
      );
    } finally {
      if (prevBase !== undefined) process.env.APP_BASE_URL = prevBase;
      if (prevApp !== undefined) process.env.APP_URL = prevApp;
      if (prevPub !== undefined) process.env.PUBLIC_APP_URL = prevPub;
      if (prevRender !== undefined) process.env.RENDER_EXTERNAL_URL = prevRender;
      if (prevEnv !== undefined) process.env.NODE_ENV = prevEnv;
    }
  });

  it('preserves email safety guards and accurate multi-provider 503 messaging', () => {
    assert.equal(
      isLoadTestMailMockEnabled({
        ENABLE_LOAD_TEST_MAIL_MOCK: '1',
        OTP_TEST_MODE: 'mock',
        NODE_ENV: 'production',
      }),
      false
    );
    const authSrc = fs.readFileSync('src/routes/auth.ts', 'utf8');
    assert.ok(authSrc.includes('BREVO_API_KEY, RESEND_API_KEY, or SMTP credentials'));
    assert.ok(authSrc.includes("RESEND_HTTP_"));
    assert.ok(authSrc.includes("RESEND_NETWORK_ERROR"));
    assert.ok(authSrc.includes("BREVO_NETWORK_ERROR"));
    const mailerSrc = fs.readFileSync('src/lib/mailer.ts', 'utf8');
    assert.ok(mailerSrc.includes('RESEND_HTTP_'));
    assert.ok(mailerSrc.includes('RESEND_NETWORK_ERROR'));
  });

  it('includes deterministic npm lockfile, reproducible Render build, and backup runbook disclaimer', () => {
    assert.equal(fs.existsSync('package-lock.json'), true);
    const renderYaml = fs.readFileSync('render.yaml', 'utf8');
    assert.ok(renderYaml.includes('npm ci --include=dev --legacy-peer-deps && npm run build'));

    assert.equal(fs.existsSync('docs/BACKUP_AND_RECOVERY_RUNBOOK.md'), true);
    const runbook = fs.readFileSync('docs/BACKUP_AND_RECOVERY_RUNBOOK.md', 'utf8');
    assert.match(runbook, /does not mean backups.*are currently enabled/i);
    assert.match(runbook, /Point-in-Time Recovery/i);
    assert.match(runbook, /Restore Procedure into an Isolated Database/i);
    assert.match(runbook, /Financial Ledger Reconciliation/i);
    assert.match(runbook, /Application Rollback Procedure/i);
    assert.match(runbook, /Recovery Verification Checklist/i);
  });
});
