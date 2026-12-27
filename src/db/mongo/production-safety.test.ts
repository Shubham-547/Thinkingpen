import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { closeMongoClient, initializeMongoDatabase } from './client.ts';
import { getMongoConfig, MongoConfigError } from './config.ts';
import { checkMongoHealth } from './health.ts';
import { buildPublicHealthReport } from './repositories/monitoring.ts';
import { initializeMongoForStartup } from './startup.ts';
import {
  assertProductionPaymentGatewayReady,
  createRazorpayOrder,
  getPaymentGatewayConfig,
  isSandboxCheckoutAllowed,
  PaymentUnavailableError,
} from '../../lib/payments.ts';
import {
  assertProductionSessionSecret,
  MIN_PRODUCTION_SESSION_SECRET_BYTES,
  resolveSessionSecret,
} from '../../lib/security.ts';
import {
  deleteFirebaseUserSafe,
  FirebaseAdminUnavailableError,
  getFirebaseAdminAuth,
  isFirebaseAdminConfigured,
  verifyFirebaseIdTokenSafe,
} from '../../lib/firebase-admin.ts';

const TEST_FAKE_URI =
  'mongodb+srv://dummy_user:s3cr3t_test_pass@example-cluster.invalid/app_test?retryWrites=true&w=majority';

describe('Phase D Step 1 — Production Safety Remediation', () => {
  const originalEnv = { ...process.env };

  afterEach(async () => {
    process.env = { ...originalEnv };
    await closeMongoClient();
  });

  it('rejects sandbox payment configuration and checkout orders in production', async () => {
    assert.equal(isSandboxCheckoutAllowed({ NODE_ENV: 'production' }), false);
    assert.equal(isSandboxCheckoutAllowed({ NODE_ENV: 'development' }), true);
    assert.equal(isSandboxCheckoutAllowed({ NODE_ENV: 'staging' }), true);

    const prodUnconfigured = getPaymentGatewayConfig({ NODE_ENV: 'production' });
    assert.equal(prodUnconfigured.mode, 'sandbox');
    assert.equal(prodUnconfigured.configured, false);
    assert.equal(prodUnconfigured.sandboxAllowed, false);
    assert.equal(prodUnconfigured.checkoutAvailable, false);
    assert.equal(prodUnconfigured.keyId, null);

    assert.throws(
      () => assertProductionPaymentGatewayReady({ NODE_ENV: 'production' }),
      (err: unknown) =>
        err instanceof PaymentUnavailableError &&
        err.httpStatus === 503 &&
        err.code === 'PAYMENT_GATEWAY_UNAVAILABLE'
    );

    // Test/sandbox Razorpay keys must be rejected in production
    assert.throws(
      () =>
        assertProductionPaymentGatewayReady({
          NODE_ENV: 'production',
          RAZORPAY_KEY_ID: 'rzp_test_fake123456',
          RAZORPAY_KEY_SECRET: 'fake_secret_value',
          RAZORPAY_WEBHOOK_SECRET: 'fake_webhook_secret',
        }),
      (err: unknown) =>
        err instanceof PaymentUnavailableError &&
        err.httpStatus === 503 &&
        err.code === 'PAYMENT_SANDBOX_FORBIDDEN'
    );

    // Live createRazorpayOrder fails closed with 503 when NODE_ENV=production and keys are missing
    process.env.NODE_ENV = 'production';
    delete process.env.RAZORPAY_KEY_ID;
    delete process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    await assert.rejects(
      () =>
        createRazorpayOrder({
          amountInr: 100,
          receipt: 'SP-TEST-001',
          notes: { test: '1' },
        }),
      (err: unknown) => err instanceof PaymentUnavailableError && err.httpStatus === 503
    );

    // Sandbox simulation remains available in development/staging
    const devOrderEnv = { NODE_ENV: 'development' };
    assert.equal(getPaymentGatewayConfig(devOrderEnv).checkoutAvailable, true);
    assert.equal(getPaymentGatewayConfig(devOrderEnv).sandboxAllowed, true);
  });

  it('accepts valid live Razorpay configuration and rejects missing webhook secret in production', () => {
    assert.throws(
      () =>
        assertProductionPaymentGatewayReady({
          NODE_ENV: 'production',
          RAZORPAY_KEY_ID: 'rzp_live_placeholder_key',
          RAZORPAY_KEY_SECRET: 'fake_live_secret_value',
        }),
      (err: unknown) =>
        err instanceof PaymentUnavailableError &&
        err.httpStatus === 503 &&
        err.code === 'PAYMENT_WEBHOOK_UNCONFIGURED'
    );

    const liveReady = assertProductionPaymentGatewayReady({
      NODE_ENV: 'production',
      RAZORPAY_KEY_ID: 'rzp_live_placeholder_key',
      RAZORPAY_KEY_SECRET: 'fake_live_secret_value',
      RAZORPAY_WEBHOOK_SECRET: 'fake_live_webhook_secret',
    });
    assert.equal(liveReady.mode, 'live');
    assert.equal(liveReady.configured, true);
    assert.equal(liveReady.webhookConfigured, true);
    assert.equal(liveReady.sandboxAllowed, false);
    assert.equal(liveReady.checkoutAvailable, true);

    // Route-level guards double-check sandbox rejection in production
    const payRouteSrc = fs.readFileSync('src/routes/payments.ts', 'utf8');
    assert.ok(payRouteSrc.includes('assertProductionPaymentGatewayReady()'));
    assert.ok(payRouteSrc.includes('PAYMENT_SANDBOX_FORBIDDEN'));
  });

  it('requires explicit MONGODB_DB_NAME with zero silent fallback', () => {
    assert.throws(
      () => getMongoConfig({ MONGODB_URI: TEST_FAKE_URI }),
      (err: unknown) =>
        err instanceof MongoConfigError &&
        err.category === 'NOT_CONFIGURED' &&
        /MONGODB_DB_NAME is required/i.test(err.message) &&
        !err.message.includes('s3cr3t_test_pass')
    );
    assert.throws(
      () => getMongoConfig({ MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: '   ' }),
      (err: unknown) =>
        err instanceof MongoConfigError && err.category === 'NOT_CONFIGURED'
    );
  });

  it('rejects scholarpress_staging database when NODE_ENV=production without leaking secrets', async () => {
    assert.throws(
      () =>
        getMongoConfig({
          NODE_ENV: 'production',
          MONGODB_URI: TEST_FAKE_URI,
          MONGODB_DB_NAME: 'scholarpress_staging',
        }),
      (err: unknown) =>
        err instanceof MongoConfigError &&
        err.category === 'INVALID_URI' &&
        /scholarpress_staging/i.test(err.message) &&
        !err.message.includes('s3cr3t_test_pass') &&
        !err.message.includes('dummy_user')
    );

    const health = await checkMongoHealth({
      env: {
        NODE_ENV: 'production',
        MONGODB_URI: TEST_FAKE_URI,
        MONGODB_DB_NAME: 'scholarpress_staging',
      },
    });
    assert.equal(health.configured, false);
    assert.equal(health.reachable, false);
    assert.equal(health.errorCategory, 'INVALID_URI');
    assert.ok(!JSON.stringify(health).includes('s3cr3t_test_pass'));

    // Non-production staging DB name remains valid
    const stagingCfg = getMongoConfig({
      NODE_ENV: 'development',
      MONGODB_URI: TEST_FAKE_URI,
      MONGODB_DB_NAME: 'scholarpress_staging',
    });
    assert.equal(stagingCfg.dbName, 'scholarpress_staging');
  });

  it('enforces explicit SESSION_SECRET >= 32 bytes in production and rejects placeholders without printing secret', () => {
    assert.equal(MIN_PRODUCTION_SESSION_SECRET_BYTES, 32);

    assert.throws(
      () => assertProductionSessionSecret({ NODE_ENV: 'production' }),
      /SESSION_SECRET must be explicitly configured/i
    );

    const shortSecret = 'short-secret-12345';
    assert.throws(
      () => resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: shortSecret }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /at least 32 bytes/i);
        assert.equal(msg.includes(shortSecret), false);
        return true;
      }
    );

    const placeholderSecret = 'change-me-to-a-long-random-secret-value-12345';
    assert.throws(
      () => resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: placeholderSecret }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /placeholder/i);
        assert.equal(msg.includes(placeholderSecret), false);
        return true;
      }
    );

    const strongSecret = crypto.randomBytes(32).toString('hex');
    assert.equal(
      resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: strongSecret }),
      strongSecret
    );
    assert.doesNotThrow(() =>
      assertProductionSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: strongSecret })
    );
  });

  it('fails startup safely on MongoDB connection failure without leaking credentials', async () => {
    const mockClient = {
      connect: async () => {
        throw new Error(`network unreachable for ${TEST_FAKE_URI}`);
      },
      db: () => {
        throw new Error('should not be called');
      },
      close: async () => {},
    } as never;

    await assert.rejects(
      () =>
        initializeMongoForStartup({
          env: {
            NODE_ENV: 'production',
            DB_BACKEND: 'mongodb',
            MONGODB_URI: TEST_FAKE_URI,
            MONGODB_DB_NAME: 'prod_mock_check',
          },
          clientFactory: () => mockClient,
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /MongoDB startup initialization failed/);
        assert.equal(msg.includes('s3cr3t_test_pass'), false);
        assert.equal(msg.includes('dummy_user'), false);
        return true;
      }
    );
  });

  it('handles unavailable Firebase Admin SDK safely without breaking non-Admin paths', async () => {
    const bareEnv: NodeJS.ProcessEnv = {};
    assert.equal(isFirebaseAdminConfigured(bareEnv), false);
    assert.equal(getFirebaseAdminAuth({ env: bareEnv }), null);

    await assert.rejects(
      () => verifyFirebaseIdTokenSafe('fake-id-token', { env: bareEnv }),
      (err: unknown) =>
        err instanceof FirebaseAdminUnavailableError && err.httpStatus === 503
    );

    const delRes = await deleteFirebaseUserSafe('firebase-uid-123', { env: bareEnv });
    assert.deepEqual(delRes, { deleted: false, skippedReason: 'firebase_admin_unavailable' });

    assert.equal(
      isFirebaseAdminConfigured({ GOOGLE_APPLICATION_CREDENTIALS: '/tmp/mock-sa.json' }),
      true
    );
  });

  it('preserves /api/health liveness and reports real MongoDB readiness on ?check=db', async () => {
    // Liveness stays 200 without probing MongoDB
    const liveness = buildPublicHealthReport({
      checkDb: false,
      uptimeSec: 42,
      requestId: 'live-1',
    });
    assert.equal(liveness.httpStatus, 200);
    assert.equal(liveness.body.ok, true);
    assert.equal(liveness.body.status, 'healthy');

    // Missing MONGODB_DB_NAME causes checkMongoHealth -> unreachable & ?check=db -> 503
    const missingDbHealth = await checkMongoHealth({
      env: { MONGODB_URI: TEST_FAKE_URI },
    });
    assert.equal(missingDbHealth.reachable, false);
    assert.equal(missingDbHealth.errorCategory, 'NOT_CONFIGURED');

    const degraded = buildPublicHealthReport({
      checkDb: true,
      uptimeSec: 42,
      requestId: 'ready-fail',
      mongoProbe: { reachable: false, latencyMs: 120 },
    });
    assert.equal(degraded.httpStatus, 503);
    assert.equal(degraded.body.ok, false);
    assert.equal(degraded.body.status, 'degraded');
    assert.equal(degraded.body.db?.engine, 'mongodb');
    assert.equal(degraded.body.db?.mongoOk, false);

    // Reachable MongoDB -> 200 healthy
    const mockOkClient = {
      connect: async () => mockOkClient,
      db: () => ({ command: async () => ({ ok: 1 }) }),
      close: async () => {},
    } as never;
    await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'ready_mock_db' },
      clientFactory: () => mockOkClient,
    });
    const okProbe = await checkMongoHealth({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'ready_mock_db' },
    });
    assert.equal(okProbe.reachable, true);
    const ready = buildPublicHealthReport({
      checkDb: true,
      uptimeSec: 42,
      requestId: 'ready-ok',
      mongoProbe: { reachable: okProbe.reachable, latencyMs: okProbe.latencyMs ?? 1 },
    });
    assert.equal(ready.httpStatus, 200);
    assert.equal(ready.body.ok, true);
    assert.equal(ready.body.db?.mongoOk, true);
  });
});
