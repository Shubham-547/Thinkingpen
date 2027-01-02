import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { sendPasswordResetEmail, sendSignupOtpEmail } from './mailer.ts';
import {
  buildRedactedMongoDatabaseDiagnostics,
  handleMongoMonitoringLogsQuery,
} from '../routes/monitoring.ts';

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  const restore = () => {
    for (const key of Object.keys(overrides)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return undefined;
  } catch (err) {
    restore();
    throw err;
  }
}

describe('Mailer per-send errorCode & RESEND_FROM override', () => {
  it('returns NOT_CONFIGURED without sending when no mail env vars are set', async () => {
    await withEnv(
      {
        BREVO_API_KEY: undefined,
        RESEND_API_KEY: undefined,
        SMTP_USER: undefined,
        SMTP_PASS: undefined,
        ENABLE_LOAD_TEST_MAIL_MOCK: undefined,
        OTP_TEST_MODE: undefined,
      },
      async () => {
        const res = await sendSignupOtpEmail({
          toEmail: 'test@example.com',
          userName: 'Test Scholar',
          otpCode: '1234',
        });
        assert.equal(res.sent, false);
        assert.equal(res.configured, false);
        assert.equal(res.errorCode, 'NOT_CONFIGURED');
      }
    );
  });

  it('returns BREVO_WRONG_KEY_TYPE_XSMTPSIB when Brevo SMTP key is misused', async () => {
    await withEnv(
      {
        BREVO_API_KEY: 'xsmtpsib-fake-wrong-key-type',
        RESEND_API_KEY: undefined,
        SMTP_USER: undefined,
        SMTP_PASS: undefined,
        ENABLE_LOAD_TEST_MAIL_MOCK: undefined,
        OTP_TEST_MODE: undefined,
      },
      async () => {
        const res = await sendSignupOtpEmail({
          toEmail: 'test@example.com',
          userName: 'Test Scholar',
          otpCode: '5678',
        });
        assert.equal(res.sent, false);
        assert.equal(res.provider, 'brevo-api');
        assert.equal(res.errorCode, 'BREVO_WRONG_KEY_TYPE_XSMTPSIB');
      }
    );
  });

  it('uses RESEND_FROM override and returns per-send RESEND_HTTP_403 on rejection', async () => {
    const origFetch = globalThis.fetch;
    let capturedFrom = '';
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body || '{}')) as { from?: string };
      capturedFrom = parsed.from || '';
      return new Response(JSON.stringify({ message: 'Domain not verified' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await withEnv(
        {
          BREVO_API_KEY: undefined,
          RESEND_API_KEY: 're_test_placeholder',
          RESEND_FROM: 'ScholarPress <verify@example.org>',
          SMTP_USER: undefined,
          SMTP_PASS: undefined,
          ENABLE_LOAD_TEST_MAIL_MOCK: undefined,
          OTP_TEST_MODE: undefined,
        },
        async () => {
          const res = await sendPasswordResetEmail({
            toEmail: 'user@example.com',
            resetUrl: 'https://scholarpress.example.org/reset?token=abc',
          });
          assert.equal(capturedFrom, 'ScholarPress <verify@example.org>');
          assert.equal(res.sent, false);
          assert.equal(res.provider, 'resend-api');
          assert.equal(res.errorCode, 'RESEND_HTTP_403');
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Monitoring redaction & task contract checks', () => {
  it('redacts MongoDB connection URIs from diagnostic health messages', () => {
    const diag = buildRedactedMongoDatabaseDiagnostics({
      configured: true,
      connected: false,
      reachable: false,
      databaseName: 'scholarpress_test',
      latencyMs: 42,
      errorCategory: 'NETWORK_UNREACHABLE',
      message: 'Failed connecting to mongodb+srv://user:supersecret@cluster.example.net/db',
    });
    assert.equal(diag.backend, 'mongodb');
    assert.equal(diag.connected, false);
    assert.equal(diag.databaseName, 'scholarpress_test');
    assert.ok(!String(diag.message || '').includes('supersecret'));
  });

  it('filters and redacts monitoring logs safely via handleMongoMonitoringLogsQuery', async () => {
    const result = await handleMongoMonitoringLogsQuery({
      query: { severity: 'error', q: 'otp', page: '1', pageSize: '10' },
      envState: {
        valid: true,
        environment: 'preview',
        rawValue: 'preview',
        label: 'Preview',
        warning: null,
      },
      listLogsFn: async () => [
        {
          id: 'log-1',
          environment: 'preview',
          severity: 'error',
          service: 'auth',
          category: 'otp',
          code: 'RESEND_HTTP_403',
          message: 'OTP send failed for mongodb+srv://admin:pw@host/db',
          createdAt: new Date('2026-12-31T08:00:00Z'),
        } as any,
      ],
    });
    assert.equal(result.pagination.totalItems, 1);
    assert.equal(result.logs[0].code, 'RESEND_HTTP_403');
    assert.ok(!result.logs[0].message.includes('admin:pw'));
    assert.equal(result.collectionStartedAt, null);
  });

  it('enforces safe storage summary, zero legacy monitoring labels, and community routes', () => {
    const monitoringRoute = fs.readFileSync(path.resolve('src/routes/monitoring.ts'), 'utf8');
    assert.ok(!/accessKeyId\s*:/.test(monitoringRoute));
    assert.ok(!/secretAccessKey\s*:/.test(monitoringRoute));
    assert.ok(!/PostgreSQL|pg_stat_user_tables|Tigris/i.test(monitoringRoute));

    const monitoringJs = fs.readFileSync(path.resolve('src/js/pages-admin-monitoring.js'), 'utf8');
    assert.ok(!/PostgreSQL|pg_stat_user_tables|Tigris/i.test(monitoringJs));

    const communityRoute = fs.readFileSync(path.resolve('src/routes/community.ts'), 'utf8');
    assert.ok(communityRoute.includes("router.get('/comments/:contentId', optionalAuth"));
    assert.ok(communityRoute.includes("router.patch('/comments/:commentId', requireAuth"));
    assert.ok(communityRoute.includes("router.delete('/comments/:commentId', requireAuth"));

    const readerJs = fs.readFileSync(path.resolve('src/js/pages-reader.js'), 'utf8');
    assert.ok(!readerJs.includes('window.confirm('));
    assert.ok(!readerJs.includes('window.alert('));
    assert.ok(/id=["']rd-dislike-btn["']/.test(readerJs));
    assert.ok(!/dislike-count|dislikesCount/i.test(readerJs));
  });

  it('enforces free-only Video Lecture watch eligibility and YouTube-inspired layout contracts', () => {
    const catalogRoute = fs.readFileSync(path.resolve('src/routes/catalog.ts'), 'utf8');
    assert.ok(catalogRoute.includes('getUserWithProfilesMongo'));
    assert.ok(catalogRoute.includes('username: creatorUsername'));

    const readerJs = fs.readFileSync(path.resolve('src/js/pages-reader.js'), 'utf8');
    assert.ok(readerJs.includes("'tutorial'"));
    assert.ok(readerJs.includes("'video lectures'"));
    assert.ok(readerJs.includes("'online tutorials'"));
    assert.ok(readerJs.includes("'online course'"));
    assert.ok(readerJs.includes("String(c.contentType || '').trim().toLowerCase()"));
    assert.ok(readerJs.includes("c.status === 'approved'"));
    assert.ok(readerJs.includes('Boolean(c.isFree)'));
    assert.ok(readerJs.includes("Number(c.priceInr || 0) <= 0"));
    assert.ok(readerJs.includes("(c.visibility || 'public') === 'public'"));
    assert.ok(readerJs.includes('Boolean(c.hasAccess)'));
    assert.ok(readerJs.includes('id="rd-star-rating-btn"'));
    assert.ok(readerJs.includes('id="rd-more-menu-btn"'));
    assert.ok(readerJs.includes('id="rd-comments-preview-btn"'));
    assert.ok(readerJs.includes('id="rd-comments-drawer-overlay"'));
    assert.ok(readerJs.includes('id="rd-creator-follower-count"'));
    assert.ok(readerJs.includes('id="rd-title-toggle-btn"'));
    assert.ok(readerJs.includes('renderWatchRecommendationItem'));
    assert.ok(readerJs.includes('downloadableAsset'));
    assert.ok(!readerJs.includes('Be the first to leave a fake'));
    // Ensure paid/non-video breadcrumb & recommendations remain intact in the else branch
    assert.ok(readerJs.includes("title: 'Recommended for You'"));
  });
});
