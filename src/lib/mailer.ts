import nodemailer from 'nodemailer';
import { getTrustedAppBaseUrl } from './security.ts';

export interface EmailSendResult {
  sent: boolean;
  configured: boolean;
  provider: string;
  note: string;
  errorCode?: string | null;
}

let lastDeliveryErrorCode: string | null = null;

function cleanEnvVal(raw: string | undefined): string {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function sanitizeHeaderValue(raw: string): string {
  return String(raw || '')
    .replace(/[\r\n<>"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isValidEmailAddress(email: string): boolean {
  const trimmed = String(email || '').trim();
  if (!trimmed || trimmed.length > 254) return false;
  if (/[\r\n\s<>]/.test(trimmed)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
}

function getConfiguredFromName(fallback = 'ScholarPress'): string {
  const raw = cleanEnvVal(process.env.EMAIL_FROM_NAME);
  const sanitized = sanitizeHeaderValue(raw);
  return sanitized || sanitizeHeaderValue(fallback) || 'ScholarPress';
}

function extractSenderEmail(rawFrom: string): string | null {
  const trimmed = cleanEnvVal(rawFrom);
  if (!trimmed) return null;
  const match = trimmed.match(/^(?:"?([^"<]+)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
  if (match && isValidEmailAddress(match[2])) {
    return match[2].trim();
  }
  if (isValidEmailAddress(trimmed)) {
    return trimmed;
  }
  return null;
}

function formatFromAddress(raw: string, fallbackName: string): string | null {
  const trimmed = cleanEnvVal(raw);
  if (!trimmed) return null;
  const match = trimmed.match(/^(?:"?([^"<]+)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
  if (match && isValidEmailAddress(match[2])) {
    const name = sanitizeHeaderValue(match[1] || '') || getConfiguredFromName(fallbackName);
    return `${name} <${match[2].trim()}>`;
  }
  if (isValidEmailAddress(trimmed)) {
    const name = getConfiguredFromName(fallbackName);
    return `${name} <${trimmed}>`;
  }
  return null;
}

function getConfiguredFromHeader(senderName = 'ScholarPress'): string {
  const resolvedName = getConfiguredFromName(senderName);
  const emailFrom = formatFromAddress(cleanEnvVal(process.env.EMAIL_FROM), resolvedName);
  if (emailFrom) return emailFrom;
  const brevoFrom = formatFromAddress(cleanEnvVal(process.env.BREVO_SENDER_EMAIL), resolvedName);
  if (brevoFrom) return brevoFrom;
  const smtpFrom = formatFromAddress(cleanEnvVal(process.env.SMTP_FROM), resolvedName);
  if (smtpFrom) return smtpFrom;
  const smtpUser = formatFromAddress(cleanEnvVal(process.env.SMTP_USER), resolvedName);
  if (smtpUser) return smtpUser;
  return `${resolvedName} <mail.scholarpress@gmail.com>`;
}

function getResendFromHeader(fallbackFrom: string): string {
  const resendFrom = formatFromAddress(cleanEnvVal(process.env.RESEND_FROM), 'ScholarPress');
  return resendFrom || fallbackFrom;
}

function getSmtpFromHeader(fallbackFrom: string): string {
  const smtpFrom = formatFromAddress(cleanEnvVal(process.env.SMTP_FROM), 'ScholarPress');
  return smtpFrom || fallbackFrom;
}

function hasExplicitSenderConfigured(): boolean {
  return Boolean(
    extractSenderEmail(cleanEnvVal(process.env.EMAIL_FROM)) ||
      extractSenderEmail(cleanEnvVal(process.env.BREVO_SENDER_EMAIL)) ||
      extractSenderEmail(cleanEnvVal(process.env.RESEND_FROM)) ||
      extractSenderEmail(cleanEnvVal(process.env.SMTP_FROM)) ||
      extractSenderEmail(cleanEnvVal(process.env.SMTP_USER))
  );
}

/**
 * Strict fail-closed guard: load-test mail mocking is permitted ONLY in explicit
 * non-production environments and NEVER on MongoDB production configs.
 */
export function isLoadTestMailMockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.ENABLE_LOAD_TEST_MAIL_MOCK !== '1' || env.OTP_TEST_MODE !== 'mock') {
    return false;
  }

  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  const monitoringEnv = String(env.MONITORING_ENV || '').trim().toLowerCase();
  if (nodeEnv === 'production' || monitoringEnv === 'production' || monitoringEnv === 'prod') {
    return false;
  }
  if (String(env.RENDER || '').trim().toLowerCase() === 'true') {
    return false;
  }

  const mongoUri = String(env.MONGODB_URI || '').trim().toLowerCase();
  const mongoDbName = String(env.MONGODB_DB_NAME || '').trim().toLowerCase();
  if (
    mongoUri.startsWith('mongodb+srv://') &&
    nodeEnv !== 'test'
  ) {
    return false;
  }
  if (mongoDbName.includes('prod') || mongoDbName.includes('live')) {
    return false;
  }

  return true;
}

export function isMailerConfigured(): boolean {
  if (isLoadTestMailMockEnabled()) return true;
  if (cleanEnvVal(process.env.BREVO_API_KEY) || cleanEnvVal(process.env.RESEND_API_KEY)) return true;
  return Boolean(cleanEnvVal(process.env.SMTP_USER) && cleanEnvVal(process.env.SMTP_PASS));
}

export function getMailStatus() {
  const brevoKey = cleanEnvVal(process.env.BREVO_API_KEY);
  const resendKey = cleanEnvVal(process.env.RESEND_API_KEY);
  const smtpUser = cleanEnvVal(process.env.SMTP_USER);
  const smtpPass = cleanEnvVal(process.env.SMTP_PASS);
  const brevo = Boolean(brevoKey);
  const resend = Boolean(resendKey);
  const smtp = Boolean(smtpUser && smtpPass);
  const mockEnabled = isLoadTestMailMockEnabled();
  const senderConfigured = hasExplicitSenderConfigured();

  let activeProvider: 'staging-mock' | 'brevo-api' | 'resend-api' | 'smtp' | null = null;
  if (mockEnabled) activeProvider = 'staging-mock';
  else if (brevo) activeProvider = 'brevo-api';
  else if (resend) activeProvider = 'resend-api';
  else if (smtp) activeProvider = 'smtp';

  const warnings: string[] = [];
  if (brevoKey && brevoKey.startsWith('xsmtpsib-')) {
    warnings.push('BREVO_API_KEY appears to be an SMTP key (xsmtpsib-) instead of a REST API key (xkeysib-).');
  }
  const emailFromRaw = cleanEnvVal(process.env.EMAIL_FROM);
  if (emailFromRaw && !extractSenderEmail(emailFromRaw)) {
    warnings.push('EMAIL_FROM is set but does not contain a valid email address.');
  }
  if ((brevo || resend) && !senderConfigured) {
    warnings.push('EMAIL_FROM is not configured; set a verified sender address for reliable delivery.');
  }
  if (Boolean(smtpUser) !== Boolean(smtpPass)) {
    warnings.push('Partial SMTP credentials detected; both SMTP_USER and SMTP_PASS are required.');
  }
  const smtpPortRaw = cleanEnvVal(process.env.SMTP_PORT);
  if (smtpPortRaw) {
    const p = Number(smtpPortRaw);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      warnings.push('SMTP_PORT must be a valid TCP port number between 1 and 65535.');
    }
  }
  if (!brevo && !resend && smtp && Boolean(process.env.RENDER)) {
    warnings.push('Only SMTP is configured on Render; outbound SMTP ports are blocked on Render Free tier.');
  }

  return {
    configured: isMailerConfigured(),
    activeProvider,
    senderConfigured,
    providers: {
      brevo,
      resend,
      smtp,
    },
    isRender: Boolean(process.env.RENDER),
    lastDeliveryErrorCode,
    warnings,
  };
}

function parseFromHeader(rawFrom: string, fallbackEmail: string): { name: string; email: string } {
  const trimmed = cleanEnvVal(rawFrom);
  const match = trimmed.match(/^(?:"?([^"<]+)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
  if (match && isValidEmailAddress(match[2])) {
    return {
      name: sanitizeHeaderValue(match[1] || '') || getConfiguredFromName('ScholarPress'),
      email: match[2].trim(),
    };
  }
  if (isValidEmailAddress(trimmed)) {
    return { name: getConfiguredFromName('ScholarPress'), email: trimmed };
  }
  return { name: getConfiguredFromName('ScholarPress'), email: fallbackEmail };
}

function createTransporter() {
  const user = cleanEnvVal(process.env.SMTP_USER);
  let pass = cleanEnvVal(process.env.SMTP_PASS);
  if (!user || !pass) return null;

  const host = cleanEnvVal(process.env.SMTP_HOST) || 'smtp.gmail.com';
  // Google displays 16-character App Passwords in 4-char space-separated groups; normalize if pasted with spaces
  if (host.toLowerCase().includes('gmail.com') && /^[a-z0-9 ]+$/i.test(pass) && pass.replace(/\s+/g, '').length === 16) {
    pass = pass.replace(/\s+/g, '');
  }

  const parsedPort = Number(cleanEnvVal(process.env.SMTP_PORT) || '465');
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 465;
  const secureEnv = cleanEnvVal(process.env.SMTP_SECURE);
  const secure = secureEnv
    ? secureEnv.toLowerCase() === 'true'
    : port === 465;

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
}

function classifyHttpProviderError(provider: 'BREVO' | 'RESEND', status: number): string {
  if (provider === 'BREVO') {
    if (status === 401) return 'BREVO_AUTH_FAILED';
    if (status === 422) return 'BREVO_INVALID_SENDER_OR_RECIPIENT';
    if (status === 429) return 'BREVO_RATE_LIMITED';
    return `BREVO_HTTP_${status}`;
  }
  if (status === 401) return 'RESEND_AUTH_FAILED';
  if (status === 422) return 'RESEND_INVALID_SENDER_OR_RECIPIENT';
  if (status === 429) return 'RESEND_RATE_LIMITED';
  return `RESEND_HTTP_${status}`;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name || '';
  const message = (err as { message?: string }).message || '';
  return name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out|ETIMEDOUT/i.test(message);
}

async function dispatchEmail(params: {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<EmailSendResult> {
  const recipient = String(params.to || '').trim();
  if (!isValidEmailAddress(recipient)) {
    lastDeliveryErrorCode = 'INVALID_RECIPIENT';
    return {
      sent: false,
      configured: isMailerConfigured(),
      provider: 'none',
      note: 'Recipient email address is invalid.',
      errorCode: 'INVALID_RECIPIENT',
    };
  }

  const safeSubject = sanitizeHeaderValue(params.subject) || 'ScholarPress Notification';
  const fallbackFromEmail =
    extractSenderEmail(cleanEnvVal(process.env.EMAIL_FROM)) ||
    extractSenderEmail(cleanEnvVal(process.env.BREVO_SENDER_EMAIL)) ||
    extractSenderEmail(cleanEnvVal(process.env.SMTP_USER)) ||
    'mail.scholarpress@gmail.com';
  const parsedFrom = parseFromHeader(params.from, fallbackFromEmail);

  let lastFailure: EmailSendResult | null = null;

  // 1. Brevo HTTP API (Port 443 — bypasses Render Free tier outbound SMTP block)
  const brevoKey = cleanEnvVal(process.env.BREVO_API_KEY);
  if (brevoKey) {
    if (brevoKey.startsWith('xsmtpsib-')) {
      const msg =
        'BREVO_API_KEY starts with "xsmtpsib-" (a Brevo SMTP password), not "xkeysib-" (a Brevo REST API key). Generate an API key under Brevo -> SMTP & API -> API Keys.';
      lastDeliveryErrorCode = 'BREVO_WRONG_KEY_TYPE_XSMTPSIB';
      console.error(msg);
      lastFailure = {
        sent: false,
        configured: true,
        provider: 'brevo-api',
        note: msg,
        errorCode: 'BREVO_WRONG_KEY_TYPE_XSMTPSIB',
      };
    } else {
      try {
        const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
          method: 'POST',
          headers: {
            'accept': 'application/json',
            'content-type': 'application/json',
            'api-key': brevoKey,
          },
          body: JSON.stringify({
            sender: { name: parsedFrom.name, email: parsedFrom.email },
            to: [{ email: recipient }],
            subject: safeSubject,
            htmlContent: params.html,
            textContent: params.text,
          }),
          signal: AbortSignal.timeout(12_000),
        });
        const data = (await resp.json().catch(() => ({}))) as { messageId?: string; message?: string };
        if (resp.ok) {
          lastDeliveryErrorCode = null;
          return {
            sent: true,
            configured: true,
            provider: 'brevo-api',
            note: `Email accepted by Brevo API (Message ID: ${data.messageId || 'sent'}).`,
            errorCode: null,
          };
        }
        const brevoCode = classifyHttpProviderError('BREVO', resp.status);
        lastDeliveryErrorCode = brevoCode;
        console.error('Brevo API email error:', brevoCode);
        lastFailure = {
          sent: false,
          configured: true,
          provider: 'brevo-api',
          note: `Brevo API error (${brevoCode}).`,
          errorCode: brevoCode,
        };
      } catch (err) {
        const brevoCode = isTimeoutError(err) ? 'BREVO_TIMEOUT' : 'BREVO_NETWORK_ERROR';
        lastDeliveryErrorCode = brevoCode;
        console.error('Brevo API request failed:', brevoCode);
        lastFailure = {
          sent: false,
          configured: true,
          provider: 'brevo-api',
          note: `Brevo API request failed (${brevoCode}).`,
          errorCode: brevoCode,
        };
      }
    }
  }

  // 2. Resend HTTP API (Port 443 — bypasses Render Free tier outbound SMTP block)
  const resendKey = cleanEnvVal(process.env.RESEND_API_KEY);
  if (resendKey) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: getResendFromHeader(params.from),
          to: [recipient],
          subject: safeSubject,
          html: params.html,
          text: params.text,
        }),
        signal: AbortSignal.timeout(12_000),
      });
      const data = (await resp.json().catch(() => ({}))) as { id?: string; message?: string };
      if (resp.ok) {
        lastDeliveryErrorCode = null;
        return {
          sent: true,
          configured: true,
          provider: 'resend-api',
          note: `Email accepted by Resend API (ID: ${data.id || 'sent'}).`,
          errorCode: null,
        };
      }
      const resendCode = classifyHttpProviderError('RESEND', resp.status);
      lastDeliveryErrorCode = resendCode;
      console.error('Resend API email error:', resendCode);
      lastFailure = {
        sent: false,
        configured: true,
        provider: 'resend-api',
        note: `Resend API error (${resendCode}).`,
        errorCode: resendCode,
      };
    } catch (err) {
      const resendCode = isTimeoutError(err) ? 'RESEND_TIMEOUT' : 'RESEND_NETWORK_ERROR';
      lastDeliveryErrorCode = resendCode;
      console.error('Resend API request failed:', resendCode);
      lastFailure = {
        sent: false,
        configured: true,
        provider: 'resend-api',
        note: `Resend API request failed (${resendCode}).`,
        errorCode: resendCode,
      };
    }
  }

  // 3. Direct SMTP (Nodemailer) — works on Cloud Run / VPS / Paid Render; blocked on Render Free tier (ports 25/465/587)
  const transporter = createTransporter();
  if (!transporter) {
    if (!lastFailure) lastDeliveryErrorCode = 'NOT_CONFIGURED';
    return (
      lastFailure || {
        sent: false,
        configured: false,
        provider: 'smtp',
        note: 'Email transport is not configured (set BREVO_API_KEY, RESEND_API_KEY, or SMTP_USER/SMTP_PASS).',
        errorCode: 'NOT_CONFIGURED',
      }
    );
  }

  try {
    const info = await transporter.sendMail({
      from: getSmtpFromHeader(params.from),
      to: recipient,
      subject: safeSubject,
      text: params.text,
      html: params.html,
    });
    lastDeliveryErrorCode = null;
    return {
      sent: true,
      configured: true,
      provider: 'smtp',
      note: `Email accepted by SMTP server (Message ID: ${info.messageId || 'sent'}).`,
      errorCode: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'SMTP delivery failed';
    const isTimeout = /timeout|ETIMEDOUT|Greeting never received|ECONNREFUSED/i.test(msg);
    const isBadAuth = /535|BadCredentials|Username and Password not accepted|EAUTH/i.test(msg);
    const isRateLimited = /421|450|rate.?limit|too many/i.test(msg);
    const smtpCode = isTimeout
      ? 'SMTP_TIMEOUT'
      : isBadAuth
      ? 'SMTP_AUTH_535'
      : isRateLimited
      ? 'SMTP_RATE_LIMITED'
      : 'SMTP_ERROR';
    if (!lastFailure) {
      lastDeliveryErrorCode = smtpCode;
    }
    if (isTimeout && process.env.RENDER) {
      console.error(
        'SMTP delivery timed out on Render. Outbound SMTP ports 25, 465, and 587 are blocked on Render Free web services; configure BREVO_API_KEY or RESEND_API_KEY (HTTPS port 443).'
      );
    } else {
      console.error('SMTP delivery failed:', smtpCode);
    }
    return lastFailure || {
      sent: false,
      configured: true,
      provider: 'smtp',
      note: `SMTP delivery failed (${smtpCode}).`,
      errorCode: smtpCode,
    };
  }
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getTrustedOriginFromHint(urlOrOrigin?: string): string {
  let baseUrl = '';
  if (urlOrOrigin) {
    try {
      const parsed = new URL(urlOrOrigin);
      if (parsed.protocol === 'https:') baseUrl = parsed.origin;
    } catch {}
  }
  if (!baseUrl) baseUrl = getTrustedAppBaseUrl();
  return baseUrl.startsWith('https://') ? baseUrl : '';
}

function getEmailBrandLogoHtml(urlOrOrigin?: string): string {
  const baseUrl = getTrustedOriginFromHint(urlOrOrigin);
  if (!baseUrl) return '';
  const logoUrl = escapeHtml(`${baseUrl}/scholarpress-app-icon.png`);
  return `
    <div style="margin: 0 auto 12px auto; width: 64px; height: 64px; border-radius: 50%; background-color: #FFFFFF; padding: 6px; box-shadow: 0 6px 16px rgba(10, 22, 71, 0.25); display: inline-block; overflow: hidden;">
      <img src="${logoUrl}" alt="ScholarPress" width="52" height="52" style="display: block; width: 52px; height: 52px; border-radius: 50%; object-fit: contain;" />
    </div>
  `;
}

function getEmailSupportText(urlOrOrigin?: string): string {
  const baseUrl = getTrustedOriginFromHint(urlOrOrigin);
  return baseUrl
    ? `Need help? Visit ScholarPress Support at ${baseUrl}/contact`
    : 'Need help? Contact ScholarPress Support through the Help & Contact page.';
}

function getEmailSupportHtml(urlOrOrigin?: string): string {
  const baseUrl = getTrustedOriginFromHint(urlOrOrigin);
  if (!baseUrl) {
    return 'Need help? Contact ScholarPress Support through the Help &amp; Contact page.';
  }
  const supportUrl = escapeHtml(`${baseUrl}/contact`);
  return `Need help? Visit <a href="${supportUrl}" style="color: #0F52FC; text-decoration: underline;">ScholarPress Support</a>.`;
}

export async function sendAccountDeletedEmail(params: {
  toEmail: string;
  userName: string;
  publicUid?: string | null;
  reason: string;
  deletedAt?: Date;
}): Promise<EmailSendResult> {
  if (!isMailerConfigured()) {
    return {
      sent: false,
      configured: false,
      provider: 'smtp',
      note: 'Email transport not configured in environment. Deletion reason was logged in the database and will display on login attempts.',
    };
  }

  const from = getConfiguredFromHeader('ScholarPress Administration');
  const when = (params.deletedAt || new Date()).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const subject = 'Important: Your ScholarPress Account Has Been Permanently Deleted';
  const text = [
    `Hello ${params.userName},`,
    '',
    'Your ScholarPress account and all associated data (profile, saved items, publications, and history) have been permanently deleted by a platform administrator.',
    '',
    `Account Email: ${params.toEmail}`,
    params.publicUid ? `Former 10-Digit UID: ${params.publicUid}` : null,
    `Date & Time (IST): ${when}`,
    `Reason for Deletion: ${params.reason}`,
    '',
    'Because your account has been permanently removed from our database, you will need to register a brand-new account from scratch if you wish to use ScholarPress again.',
    '',
    '— ScholarPress Administration',
  ]
    .filter(Boolean)
    .join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; color: #0f172a; line-height: 1.6;">
      <div style="background: #0F2547; color: #ffffff; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <h2 style="margin: 0; font-size: 18px; font-weight: 600;">ScholarPress Account Notice</h2>
      </div>
      <div style="border: 1px solid #e2e8f0; border-top: none; padding: 24px; border-radius: 0 0 8px 8px; background: #ffffff;">
        <p style="margin-top: 0;">Hello <strong>${escapeHtml(params.userName)}</strong>,</p>
        <p>Your ScholarPress account and all associated records (profile, library, publications, and activity history) have been <strong>permanently deleted</strong> from our database by an administrator.</p>
        <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 14px 16px; margin: 18px 0;">
          <div style="font-size: 12px; color: #991b1b; font-weight: 600; margin-bottom: 4px;">Reason for Account Deletion</div>
          <div style="font-size: 14px; color: #7f1d1d;">${escapeHtml(params.reason)}</div>
        </div>
        <table style="width: 100%; font-size: 13px; border-collapse: collapse; margin: 16px 0;">
          <tr><td style="padding: 6px 0; color: #64748b;">Account Email</td><td style="padding: 6px 0; font-weight: 600; text-align: right;">${escapeHtml(params.toEmail)}</td></tr>
          ${params.publicUid ? `<tr><td style="padding: 6px 0; color: #64748b;">Former 10-Digit UID</td><td style="padding: 6px 0; font-family: monospace; text-align: right;">${escapeHtml(params.publicUid)}</td></tr>` : ''}
          <tr><td style="padding: 6px 0; color: #64748b;">Deleted On (IST)</td><td style="padding: 6px 0; text-align: right;">${escapeHtml(when)}</td></tr>
        </table>
        <p style="font-size: 13px; color: #475569;">All prior data has been completely erased. If you want to use ScholarPress in the future, you will need to create a brand-new account from the beginning.</p>
        <p style="font-size: 12px; color: #94a3b8; margin-bottom: 0; padding-top: 12px; border-top: 1px solid #f1f5f9;">ScholarPress Administration</p>
      </div>
    </div>
  `;

  return dispatchEmail({
    from,
    to: params.toEmail,
    subject,
    text,
    html,
  });
}

export async function sendAccountBlockedEmail(params: {
  toEmail: string;
  userName: string;
  status: 'blocked' | 'suspended';
  reason: string;
  blockedUntil: Date | null;
}): Promise<EmailSendResult> {
  if (!isMailerConfigured()) {
    return {
      sent: false,
      configured: false,
      provider: 'smtp',
      note: 'Email transport not configured — block reason is saved and shown directly when the user tries to sign in.',
    };
  }

  const from = getConfiguredFromHeader('ScholarPress Administration');
  const durationLabel = params.blockedUntil
    ? `Until ${params.blockedUntil.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        dateStyle: 'medium',
        timeStyle: 'short',
      })} IST`
    : 'Permanent (until reviewed by an administrator)';

  const subject = `Notice: Your ScholarPress Account Has Been ${params.status === 'blocked' ? 'Blocked' : 'Suspended'}`;
  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; color: #0f172a; line-height: 1.6;">
      <div style="background: #0F2547; color: #ffffff; padding: 20px 24px; border-radius: 8px 8px 0 0;">
        <h2 style="margin: 0; font-size: 18px; font-weight: 600;">ScholarPress Account Restriction</h2>
      </div>
      <div style="border: 1px solid #e2e8f0; border-top: none; padding: 24px; border-radius: 0 0 8px 8px; background: #ffffff;">
        <p style="margin-top: 0;">Hello <strong>${escapeHtml(params.userName)}</strong>,</p>
        <p>Your ScholarPress account (<strong>${escapeHtml(params.toEmail)}</strong>) has been <strong>${escapeHtml(params.status)}</strong> by a platform administrator.</p>
        <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 14px 16px; margin: 18px 0;">
          <div style="font-size: 12px; color: #92400e; font-weight: 600; margin-bottom: 4px;">Reason</div>
          <div style="font-size: 14px; color: #78350f;">${escapeHtml(params.reason)}</div>
          <div style="font-size: 12px; color: #92400e; margin-top: 10px;"><strong>Duration:</strong> ${escapeHtml(durationLabel)}</div>
        </div>
        <p style="font-size: 13px; color: #475569;">If this is a timed restriction, your account will automatically unlock once the duration expires.</p>
      </div>
    </div>
  `;

  return dispatchEmail({
    from,
    to: params.toEmail,
    subject,
    html,
    text: `Hello ${params.userName},\n\nYour ScholarPress account has been ${params.status}.\nReason: ${params.reason}\nDuration: ${durationLabel}\n\n— ScholarPress Administration`,
  });
}

export async function sendSignupOtpEmail(params: {
  toEmail: string;
  userName: string;
  otpCode: string;
  expiresMinutes?: number;
}): Promise<EmailSendResult> {
  if (isLoadTestMailMockEnabled()) {
    return {
      sent: true,
      configured: true,
      provider: 'staging-mock',
      note: 'Suppressed real email delivery in controlled staging mock mode.',
    };
  }

  if (!isMailerConfigured()) {
    return {
      sent: false,
      configured: false,
      provider: 'smtp',
      note: 'Email credentials (BREVO_API_KEY, RESEND_API_KEY, or SMTP_USER/SMTP_PASS) are not configured on the server.',
      errorCode: 'NOT_CONFIGURED',
    };
  }

  const expiresMinutes = params.expiresMinutes ?? 2;
  const from = getConfiguredFromHeader('ScholarPress');
  const subject = `${params.otpCode} is your ScholarPress verification OTP`;

  const text = [
    `Hello ${params.userName || 'Scholar'},`,
    '',
    'Welcome to ScholarPress — Your Knowledge, Our Mission.',
    '',
    `Your 4-digit verification OTP is: ${params.otpCode}`,
    '',
    `This OTP is valid for ${expiresMinutes} minutes.`,
    'Security Warning: Do not share your OTP with anyone. ScholarPress will never ask you for this code.',
    '',
    'If you did not request a ScholarPress account, you can safely ignore this email.',
    '',
    getEmailSupportText(),
    '',
    '— ScholarPress Team',
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; background-color: #EEF4FF; padding: 28px 14px; color: #0A1E44;">
      <div style="max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 18px; overflow: hidden; border: 1px solid #DCE6F7; box-shadow: 0 12px 30px rgba(10, 30, 68, 0.08);">
        <div style="background: linear-gradient(135deg, #0A1647 0%, #0F52FC 100%); padding: 26px 28px; text-align: center; color: #FFFFFF;">
          ${getEmailBrandLogoHtml()}
          <div style="font-size: 24px; font-weight: 800; letter-spacing: -0.3px;">ScholarPress</div>
          <div style="font-size: 13px; color: #DBEAFE; margin-top: 4px; font-weight: 500;">Your Knowledge, Our Mission</div>
        </div>

        <div style="padding: 30px 28px;">
          <h1 style="margin: 0 0 10px 0; font-size: 20px; font-weight: 700; color: #0A1647;">Verify Your Email Address</h1>
          <p style="margin: 0 0 18px 0; font-size: 14px; line-height: 1.6; color: #334155;">
            Hello <strong>${escapeHtml(params.userName || 'Scholar')}</strong>, thank you for registering with <strong>ScholarPress</strong>. Enter the 4-digit verification code below to complete your account signup:
          </p>

          <div style="background: #F0F6FF; border: 1.5px solid #BFDBFE; border-radius: 14px; padding: 22px 16px; text-align: center; margin: 22px 0;">
            <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1.5px; color: #1D4ED8; margin-bottom: 8px;">Your 4-Digit Verification OTP</div>
            <div style="font-family: 'Courier New', Courier, monospace; font-size: 38px; font-weight: 800; letter-spacing: 14px; color: #0A1647; padding-left: 14px;">${escapeHtml(params.otpCode)}</div>
            <div style="font-size: 13px; font-weight: 600; color: #1E40AF; margin-top: 10px;">
              OTP will expire in ${expiresMinutes} minutes.
            </div>
          </div>

          <div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 10px; padding: 12px 14px; margin: 18px 0;">
            <div style="font-size: 12.5px; font-weight: 700; color: #991B1B; margin-bottom: 2px;">Security Warning</div>
            <div style="font-size: 12.5px; line-height: 1.5; color: #7F1D1D;">
              Do not share your OTP with anyone. ScholarPress staff will never call or email asking for your verification code.
            </div>
          </div>

          <p style="margin: 18px 0 0 0; font-size: 12.5px; line-height: 1.5; color: #64748B;">
            If you did not initiate this signup on ScholarPress, please disregard this email. No account will be created without OTP verification.
          </p>
          <p style="margin: 10px 0 0 0; font-size: 12px; line-height: 1.5; color: #64748B;">
            ${getEmailSupportHtml()}
          </p>
        </div>

        <div style="background: #F8FAFC; border-top: 1px solid #E2E8F0; padding: 16px 28px; text-align: center; font-size: 12px; color: #64748B;">
          &copy; ${new Date().getFullYear()} ScholarPress &bull; Secure Email Verification
        </div>
      </div>
    </div>
  `;

  return dispatchEmail({
    from,
    to: params.toEmail,
    subject,
    text,
    html,
  });
}

export async function sendPasswordResetEmail(params: {
  toEmail: string;
  userName?: string | null;
  resetUrl: string;
  expiresMinutes?: number;
}): Promise<EmailSendResult> {
  if (!isMailerConfigured()) {
    return {
      sent: false,
      configured: false,
      provider: 'smtp',
      note: 'Email credentials (BREVO_API_KEY, RESEND_API_KEY, or SMTP_USER/SMTP_PASS) are not configured on the server.',
      errorCode: 'NOT_CONFIGURED',
    };
  }

  const expiresMinutes = params.expiresMinutes ?? 15;
  const from = getConfiguredFromHeader('ScholarPress');
  const subject = 'Reset Your ScholarPress Password';
  const safeResetUrl = escapeHtml(params.resetUrl);

  const greetingName = sanitizeHeaderValue(params.userName || '');
  const text = [
    greetingName ? `Hello ${greetingName},` : 'Hello,',
    '',
    'We received a request to reset your ScholarPress account password.',
    '',
    'Click the link below to create a new password:',
    params.resetUrl,
    '',
    `This link will expire in ${expiresMinutes} minutes and can only be used once.`,
    'Security Warning: Do not share this password reset link with anyone.',
    '',
    'If you did not request this password reset, you can safely ignore this email. Your existing password will remain unchanged.',
    '',
    getEmailSupportText(params.resetUrl),
    '',
    'Regards,',
    'ScholarPress Team',
  ].join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; background-color: #EEF4FF; padding: 30px 14px; color: #0A1E44;">
      <div style="max-width: 560px; margin: 0 auto; background-color: #FFFFFF; border-radius: 18px; overflow: hidden; border: 1px solid #DCE6F7; box-shadow: 0 12px 30px rgba(10, 30, 68, 0.08);">
        <div style="background: linear-gradient(135deg, #0A1647 0%, #0F52FC 100%); padding: 28px 28px; text-align: center; color: #FFFFFF;">
          ${getEmailBrandLogoHtml(params.resetUrl)}
          <div style="font-size: 25px; font-weight: 800; letter-spacing: -0.3px;">ScholarPress</div>
          <div style="font-size: 13px; color: #DBEAFE; margin-top: 4px; font-weight: 500;">Your Knowledge, Our Mission</div>
        </div>

        <div style="padding: 32px 28px;">
          <h1 style="margin: 0 0 12px 0; font-size: 21px; font-weight: 700; color: #0A1647;">Reset Your Password</h1>
          <p style="margin: 0 0 14px 0; font-size: 14.5px; line-height: 1.65; color: #334155;">${greetingName ? `Hello <strong>${escapeHtml(greetingName)}</strong>,` : 'Hello,'}</p>
          <p style="margin: 0 0 14px 0; font-size: 14.5px; line-height: 1.65; color: #334155;">
            We received a request to reset your <strong>ScholarPress</strong> account password.
          </p>
          <p style="margin: 0 0 24px 0; font-size: 14.5px; line-height: 1.65; color: #334155;">
            Click the button below to create a new password.
          </p>

          <div style="text-align: center; margin: 28px 0;">
            <a
              href="${safeResetUrl}"
              target="_blank"
              rel="noopener noreferrer"
              style="display: inline-block; background: linear-gradient(135deg, #0F76FF 0%, #004AE2 55%, #002EC4 100%); background-color: #004AE2; color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 15px; padding: 14px 34px; border-radius: 12px; box-shadow: 0 8px 20px rgba(0, 62, 216, 0.28);"
            >
              Reset Password
            </a>
          </div>

          <div style="background: #F0F6FF; border: 1px solid #BFDBFE; border-radius: 10px; padding: 12px 15px; margin: 20px 0; text-align: center;">
            <span style="font-size: 13px; font-weight: 600; color: #1E40AF;">
              This link will expire in ${expiresMinutes} minutes and can only be used once.
            </span>
          </div>

          <div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 10px; padding: 12px 14px; margin: 18px 0;">
            <div style="font-size: 12.5px; font-weight: 700; color: #991B1B; margin-bottom: 2px;">Security Warning</div>
            <div style="font-size: 12.5px; line-height: 1.5; color: #7F1D1D;">
              Do not share this reset link with anyone. ScholarPress staff will never ask you for your password or reset link.
            </div>
          </div>

          <p style="margin: 18px 0 0 0; font-size: 13.5px; line-height: 1.6; color: #475569;">
            If you did not request this password reset, you can safely ignore this email. Your existing password will remain unchanged.
          </p>

          <p style="margin: 12px 0 0 0; font-size: 12.5px; line-height: 1.5; color: #64748B;">
            ${getEmailSupportHtml(params.resetUrl)}
          </p>

          <p style="margin: 22px 0 0 0; font-size: 14px; line-height: 1.6; color: #0A1647;">
            Regards,<br />
            <strong>ScholarPress Team</strong>
          </p>

          <div style="margin-top: 24px; padding-top: 16px; border-top: 1px solid #E2E8F0; font-size: 11.5px; color: #64748B; word-break: break-all;">
            If the button above does not work, copy and paste this secure link into your browser:<br />
            <a href="${safeResetUrl}" style="color: #0F52FC; text-decoration: underline;">${safeResetUrl}</a>
          </div>
        </div>

        <div style="background: #F8FAFC; border-top: 1px solid #E2E8F0; padding: 16px 28px; text-align: center; font-size: 12px; color: #64748B;">
          &copy; ${new Date().getFullYear()} ScholarPress &bull; Account Security
        </div>
      </div>
    </div>
  `;

  return dispatchEmail({
    from,
    to: params.toEmail,
    subject,
    text,
    html,
  });
}


