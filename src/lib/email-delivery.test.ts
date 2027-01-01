import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  getMailStatus,
  isMailerConfigured,
  isValidEmailAddress,
  sendPasswordResetEmail,
  sendSignupOtpEmail,
} from './mailer.ts';
import { validateProductionConfig } from './prod-config.ts';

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

const BASE_CLEAN_EMAIL_ENV: Record<string, string | undefined> = {
  BREVO_API_KEY: undefined,
  BREVO_SENDER_EMAIL: undefined,
  RESEND_API_KEY: undefined,
  RESEND_FROM: undefined,
  EMAIL_FROM: undefined,
  EMAIL_FROM_NAME: undefined,
  SMTP_HOST: undefined,
  SMTP_PORT: undefined,
  SMTP_SECURE: undefined,
  SMTP_USER: undefined,
  SMTP_PASS: undefined,
  SMTP_FROM: undefined,
  ENABLE_LOAD_TEST_MAIL_MOCK: undefined,
  OTP_TEST_MODE: undefined,
  RENDER: undefined,
};

describe('Email provider priority, sender formatting, and status safety', () => {
  it('validates recipient email formats and blocks header injection characters', () => {
    assert.equal(isValidEmailAddress('scholar@example.org'), true);
    assert.equal(isValidEmailAddress('bad-email'), false);
    assert.equal(isValidEmailAddress('a@b.com\r\nBcc: evil@example.org'), false);
    assert.equal(isValidEmailAddress('a <b@c.com>'), false);
    assert.equal(isValidEmailAddress(''), false);
  });

  it('reports activeProvider, senderConfigured, and never leaks secrets in getMailStatus()', () => {
    const secretBrevo = 'xkeysib-SUPERSECRET-TOKEN-DO-NOT-LEAK';
    const secretSender = 'hidden-sender@example.org';
    withEnv(
      {
        ...BASE_CLEAN_EMAIL_ENV,
        BREVO_API_KEY: secretBrevo,
        RESEND_API_KEY: 're_SECONDARY_SECRET',
        EMAIL_FROM: secretSender,
        EMAIL_FROM_NAME: 'ScholarPress Mail',
      },
      () => {
        assert.equal(isMailerConfigured(), true);
        const status = getMailStatus();
        assert.equal(status.configured, true);
        assert.equal(status.activeProvider, 'brevo-api');
        assert.equal(status.senderConfigured, true);
        assert.equal(status.providers.brevo, true);
        assert.equal(status.providers.resend, true);
        assert.equal(status.providers.smtp, false);
        assert.deepEqual(status.warnings, []);
        const serialized = JSON.stringify(status);
        assert.ok(!serialized.includes(secretBrevo));
        assert.ok(!serialized.includes('re_SECONDARY_SECRET'));
        assert.ok(!serialized.includes(secretSender));
      }
    );
  });

  it('warns when API provider is set without sender address or when SMTP is partial/invalid', () => {
    withEnv(
      {
        ...BASE_CLEAN_EMAIL_ENV,
        RESEND_API_KEY: 're_test_only',
      },
      () => {
        const status = getMailStatus();
        assert.equal(status.activeProvider, 'resend-api');
        assert.equal(status.senderConfigured, false);
        assert.ok(status.warnings.some((w) => w.includes('EMAIL_FROM')));
      }
    );

    withEnv(
      {
        ...BASE_CLEAN_EMAIL_ENV,
        SMTP_USER: 'only-user@example.org',
        SMTP_PORT: '99999',
      },
      () => {
        const status = getMailStatus();
        assert.equal(status.activeProvider, null);
        assert.ok(status.warnings.some((w) => w.includes('Partial SMTP')));
        assert.ok(status.warnings.some((w) => w.includes('SMTP_PORT')));
      }
    );
  });

  it('prioritizes Brevo over Resend and SMTP, honors EMAIL_FROM + EMAIL_FROM_NAME, and strips CRLF injection', async () => {
    const origFetch = globalThis.fetch;
    let calledUrl = '';
    let capturedPayload: Record<string, unknown> = {};

    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      calledUrl = String(url);
      capturedPayload = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ messageId: '<msg-brevo-1>' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await withEnv(
        {
          ...BASE_CLEAN_EMAIL_ENV,
          BREVO_API_KEY: 'xkeysib-mock-valid-key',
          RESEND_API_KEY: 're_mock_secondary',
          SMTP_USER: 'smtp@example.org',
          SMTP_PASS: 'smtp-pass-mock',
          EMAIL_FROM: 'noreply@scholarpress.example.org',
          EMAIL_FROM_NAME: 'ScholarPress\r\nInjected',
        },
        async () => {
          const res = await sendPasswordResetEmail({
            toEmail: 'reader@example.org',
            userName: 'Alice <script>alert(1)</script>',
            resetUrl: 'https://scholarpress.example.org/reset-password?token=tok123',
            expiresMinutes: 15,
          });
          assert.equal(res.sent, true);
          assert.equal(res.provider, 'brevo-api');
          assert.equal(res.errorCode, null);
          assert.equal(calledUrl, 'https://api.brevo.com/v3/smtp/email');

          const sender = capturedPayload.sender as { name: string; email: string };
          assert.equal(sender.email, 'noreply@scholarpress.example.org');
          assert.ok(!sender.name.includes('\r') && !sender.name.includes('\n'));
          assert.equal(sender.name, 'ScholarPress Injected');

          const html = String(capturedPayload.htmlContent || '');
          const text = String(capturedPayload.textContent || '');
          assert.ok(html.includes('ScholarPress'));
          assert.ok(html.includes('https://scholarpress.example.org/reset-password?token=tok123'));
          assert.ok(html.includes('15 minutes'));
          assert.ok(html.includes('Security Warning'));
          assert.ok(html.includes('/contact'));
          assert.ok(!html.includes('<script>alert(1)</script>'));
          assert.ok(text.includes('https://scholarpress.example.org/reset-password?token=tok123'));
          assert.ok(text.includes('15 minutes'));
          assert.ok(text.includes('Security Warning'));
          assert.ok(text.includes('/contact'));
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Email error classification & template security', () => {
  it('rejects invalid recipient addresses before calling any provider', async () => {
    const origFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      await withEnv(
        {
          ...BASE_CLEAN_EMAIL_ENV,
          BREVO_API_KEY: 'xkeysib-mock',
          EMAIL_FROM: 'noreply@example.org',
        },
        async () => {
          const res = await sendSignupOtpEmail({
            toEmail: 'not-an-email',
            userName: 'Test',
            otpCode: '1234',
          });
          assert.equal(res.sent, false);
          assert.equal(res.errorCode, 'INVALID_RECIPIENT');
          assert.equal(fetchCalled, false);
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('classifies Brevo 401 auth failure, 422 invalid sender, 429 rate limit, and timeout accurately', async () => {
    const origFetch = globalThis.fetch;
    const cases: Array<{ status?: number; throwErr?: Error; expected: string }> = [
      { status: 401, expected: 'BREVO_AUTH_FAILED' },
      { status: 422, expected: 'BREVO_INVALID_SENDER_OR_RECIPIENT' },
      { status: 429, expected: 'BREVO_RATE_LIMITED' },
      { throwErr: Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }), expected: 'BREVO_TIMEOUT' },
    ];

    try {
      for (const tc of cases) {
        globalThis.fetch = (async () => {
          if (tc.throwErr) throw tc.throwErr;
          return new Response(JSON.stringify({ message: 'provider error' }), {
            status: tc.status || 500,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch;

        await withEnv(
          {
            ...BASE_CLEAN_EMAIL_ENV,
            BREVO_API_KEY: 'xkeysib-mock-secret',
            EMAIL_FROM: 'noreply@example.org',
          },
          async () => {
            const res = await sendPasswordResetEmail({
              toEmail: 'user@example.org',
              resetUrl: 'https://scholarpress.example.org/reset-password?token=secret-token',
            });
            assert.equal(res.sent, false);
            assert.equal(res.errorCode, tc.expected);
            assert.ok(!res.note.includes('xkeysib-mock-secret'));
            assert.ok(!res.note.includes('secret-token'));
          }
        );
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('delivers signup OTP template via Resend with escaped HTML, expiry, security warning, and support guidance', async () => {
    const origFetch = globalThis.fetch;
    let capturedBody: Record<string, unknown> = {};
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: 'resend-otp-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await withEnv(
        {
          ...BASE_CLEAN_EMAIL_ENV,
          RESEND_API_KEY: 're_mock_key',
          EMAIL_FROM: 'verify@scholarpress.example.org',
          EMAIL_FROM_NAME: 'ScholarPress Verify',
        },
        async () => {
          const res = await sendSignupOtpEmail({
            toEmail: 'student@example.org',
            userName: 'Bob <img src=x onerror=alert(1)>',
            otpCode: '7391',
            expiresMinutes: 2,
          });
          assert.equal(res.sent, true);
          assert.equal(res.provider, 'resend-api');
          assert.equal(capturedBody.from, 'ScholarPress Verify <verify@scholarpress.example.org>');
          const html = String(capturedBody.html || '');
          const text = String(capturedBody.text || '');
          assert.ok(html.includes('7391'));
          assert.ok(html.includes('2 minutes'));
          assert.ok(html.includes('Security Warning'));
          assert.ok(html.includes('ScholarPress'));
          assert.ok(!html.includes('<img src=x'));
          assert.ok(text.includes('7391'));
          assert.ok(text.includes('2 minutes'));
          assert.ok(text.includes('ScholarPress Support'));
        }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('classifies Resend 401, 422, 429, and timeout errors properly', async () => {
    const origFetch = globalThis.fetch;
    const cases: Array<{ status?: number; throwErr?: Error; expected: string }> = [
      { status: 401, expected: 'RESEND_AUTH_FAILED' },
      { status: 422, expected: 'RESEND_INVALID_SENDER_OR_RECIPIENT' },
      { status: 429, expected: 'RESEND_RATE_LIMITED' },
      { throwErr: Object.assign(new Error('Aborted'), { name: 'AbortError' }), expected: 'RESEND_TIMEOUT' },
    ];

    try {
      for (const tc of cases) {
        globalThis.fetch = (async () => {
          if (tc.throwErr) throw tc.throwErr;
          return new Response(JSON.stringify({ message: 'error' }), {
            status: tc.status || 500,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch;

        await withEnv(
          {
            ...BASE_CLEAN_EMAIL_ENV,
            RESEND_API_KEY: 're_mock_secret',
            EMAIL_FROM: 'noreply@example.org',
          },
          async () => {
            const res = await sendSignupOtpEmail({
              toEmail: 'student@example.org',
              userName: 'Student',
              otpCode: '4820',
            });
            assert.equal(res.sent, false);
            assert.equal(res.errorCode, tc.expected);
            assert.ok(!res.note.includes('4820'));
          }
        );
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Startup config validation & auth route contract checks', () => {
  it('detects missing sender warning, invalid EMAIL_FROM, and xsmtpsib- misuse in validateProductionConfig', () => {
    const missingSender = validateProductionConfig({
      NODE_ENV: 'production',
      DB_BACKEND: 'mongodb',
      MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/db',
      MONGODB_DB_NAME: 'scholarpress_prod',
      SESSION_SECRET: 'a-very-long-random-production-session-secret-value-123456',
      APP_BASE_URL: 'https://scholarpress.example.org',
      BREVO_API_KEY: 'xkeysib-placeholder',
    });
    assert.equal(missingSender.checks.email.status, 'ready');
    assert.ok(missingSender.checks.email.warnings.some((w) => w.includes('EMAIL_FROM')));

    const invalidSender = validateProductionConfig({
      NODE_ENV: 'production',
      DB_BACKEND: 'mongodb',
      MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/db',
      MONGODB_DB_NAME: 'scholarpress_prod',
      SESSION_SECRET: 'a-very-long-random-production-session-secret-value-123456',
      APP_BASE_URL: 'https://scholarpress.example.org',
      RESEND_API_KEY: 're_placeholder',
      EMAIL_FROM: 'not-a-valid-email',
    });
    assert.equal(invalidSender.checks.email.status, 'misconfigured');
    assert.ok(invalidSender.checks.email.issues.some((i) => i.includes('EMAIL_FROM')));

    const wrongBrevoKey = validateProductionConfig({
      NODE_ENV: 'production',
      DB_BACKEND: 'mongodb',
      MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.net/db',
      MONGODB_DB_NAME: 'scholarpress_prod',
      SESSION_SECRET: 'a-very-long-random-production-session-secret-value-123456',
      APP_BASE_URL: 'https://scholarpress.example.org',
      BREVO_API_KEY: 'xsmtpsib-wrong-key',
    });
    assert.equal(wrongBrevoKey.checks.email.status, 'misconfigured');
    assert.ok(wrongBrevoKey.checks.email.issues.some((i) => i.includes('xsmtpsib-')));
  });

  it('preserves auth flow contracts and prevents account enumeration on forgot-password', () => {
    const authSrc = fs.readFileSync(path.join(process.cwd(), 'src/routes/auth.ts'), 'utf8');
    assert.ok(authSrc.includes('NEUTRAL_FORGOT_PASSWORD_MESSAGE'));
    assert.ok(authSrc.includes("if (!user || user.status !== 'active')"));
    assert.ok(!authSrc.includes('No account is registered with this email address.'));
    assert.ok(authSrc.includes('deletePasswordResetTokenByIdMongo(createdRow.id)'));
    assert.ok(authSrc.includes('deletePendingSignupByIdMongo(createdPending.id)'));
    assert.ok(authSrc.includes("router.post('/reset-password/validate'"));
    assert.ok(authSrc.includes("router.post('/reset-password'"));
    assert.ok(authSrc.includes("router.post('/signup/initiate'"));
    assert.ok(authSrc.includes("router.post('/otp/verify'"));
    assert.ok(authSrc.includes("router.post('/otp/resend'"));
    assert.ok(authSrc.includes('getEmailDeliveryHttpStatus('));
    assert.ok(!authSrc.includes("console.error('Forgot password email send failed:', emailResult.provider, emailResult.note)"));
  });

  it('documents all email environment variables in .env.example without real secrets', () => {
    const envExample = fs.readFileSync(path.join(process.cwd(), '.env.example'), 'utf8');
    for (const key of [
      'EMAIL_FROM=""',
      'EMAIL_FROM_NAME="ScholarPress"',
      'BREVO_API_KEY=""',
      'BREVO_SENDER_EMAIL=""',
      'RESEND_API_KEY=""',
      'RESEND_FROM=""',
      'SMTP_HOST=""',
      'SMTP_PORT="465"',
      'SMTP_SECURE="true"',
      'SMTP_USER=""',
      'SMTP_PASS=""',
      'SMTP_FROM=""',
    ]) {
      assert.ok(envExample.includes(key), `Missing ${key} in .env.example`);
    }
  });
});
