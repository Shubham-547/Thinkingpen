import crypto from 'node:crypto';
import path from 'node:path';

export const MIN_PRODUCTION_SESSION_SECRET_BYTES = 32;

const OBVIOUS_PLACEHOLDER_SECRET_RE = /^(change[-_]?me|placeholder|replace[-_]?me|example|<.+>)/i;

export function resolveSessionSecret(env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.SESSION_SECRET || '').trim();
  const isProd = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';

  if (isProd) {
    if (!configured) {
      throw new Error(
        'SESSION_SECRET must be explicitly configured in production (minimum 32 bytes).'
      );
    }
    if (OBVIOUS_PLACEHOLDER_SECRET_RE.test(configured)) {
      throw new Error(
        'SESSION_SECRET cannot use a placeholder value in production.'
      );
    }
    if (Buffer.byteLength(configured, 'utf8') < MIN_PRODUCTION_SESSION_SECRET_BYTES) {
      throw new Error(
        `SESSION_SECRET must contain at least ${MIN_PRODUCTION_SESSION_SECRET_BYTES} bytes in production.`
      );
    }
    return configured;
  }

  if (configured && configured.length >= 16) return configured;
  // Stable dev-only secret derived from local workspace path (never reusing DB passwords)
  return crypto
    .createHash('sha256')
    .update(`scholarpress-local-dev:${process.cwd()}`)
    .digest('hex');
}

export function assertProductionSessionSecret(env: NodeJS.ProcessEnv = process.env): void {
  if (String(env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    resolveSessionSecret(env);
  }
}

const SESSION_SECRET = resolveSessionSecret();

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const keyBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

/**
 * Non-blocking async scrypt password hashing (runs on libuv threadpool so concurrent logins never block Express).
 */
export function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err) reject(err);
      else resolve(`${salt}:${derived.toString('hex')}`);
    });
  });
}

/**
 * Non-blocking async scrypt password verification with timing-safe comparison.
 */
export function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return Promise.resolve(false);
  const [salt, keyHex] = parts;
  const keyBuf = Buffer.from(keyHex, 'hex');
  return new Promise((resolve) => {
    crypto.scrypt(password, salt, 64, (err, derived) => {
      if (err || derived.length !== keyBuf.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(derived, keyBuf));
    });
  });
}

export interface SessionPayload {
  uid: string;
  userId: number;
  email: string;
  role: string;
  sv?: number;
  exp: number;
}

export function createSessionToken(payload: Omit<SessionPayload, 'exp'>, ttlHours = 168): string {
  const fullPayload: SessionPayload = {
    ...payload,
    sv: payload.sv ?? 1,
    exp: Date.now() + ttlHours * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `sp1.${encoded}.${signature}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  if (!token || !token.startsWith('sp1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Short-lived HMAC-signed file access token scoped strictly to (fileId, userId) for inline media/PDF rendering
 * without exposing long-lived session tokens in URLs or server logs.
 */
export function createSignedFileToken(fileId: number, userId: number, ttlSeconds = 900): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = `${fileId}.${userId}.${exp}`;
  const sig = crypto.createHmac('sha256', `${SESSION_SECRET}:file`).update(body).digest('base64url');
  return `sf1.${body}.${sig}`;
}

export function verifySignedFileToken(
  token: string,
  expectedFileId: number
): { fileId: number; userId: number } | null {
  if (!token || !token.startsWith('sf1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 5) return null;
  const [, fileIdStr, userIdStr, expStr, sig] = parts;
  const fileId = Number(fileIdStr);
  const userId = Number(userIdStr);
  const exp = Number(expStr);
  if (
    !Number.isInteger(fileId) ||
    !Number.isInteger(userId) ||
    fileId !== expectedFileId ||
    !Number.isFinite(exp) ||
    Math.floor(Date.now() / 1000) > exp
  ) {
    return null;
  }
  const body = `${fileIdStr}.${userIdStr}.${expStr}`;
  const expectedSig = crypto
    .createHmac('sha256', `${SESSION_SECRET}:file`)
    .update(body)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { fileId, userId };
}

/**
 * Signed first-party visit identifier used to enforce at most 1 counted 5-minute view per visit.
 */
export function createSignedVisitToken(visitId: string): string {
  const cleanId = String(visitId || '').trim();
  const sig = crypto
    .createHmac('sha256', `${SESSION_SECRET}:visit`)
    .update(cleanId)
    .digest('base64url');
  return `sv1.${cleanId}.${sig}`;
}

export function verifySignedVisitToken(token: string | null | undefined): string | null {
  if (!token || typeof token !== 'string' || !token.startsWith('sv1.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, visitId, sig] = parts;
  if (!/^[a-f0-9-]{16,64}$/i.test(visitId) || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', `${SESSION_SECRET}:visit`)
    .update(visitId)
    .digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return visitId;
}

export function generateViewSessionToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function hashViewSessionToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

export function generateRandomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateNumericOtp(digits = 4): string {
  const max = 10 ** digits;
  return crypto.randomInt(0, max).toString().padStart(digits, '0');
}

export function hashOtpCode(pendingToken: string, otpCode: string): string {
  return crypto
    .createHmac('sha256', `${SESSION_SECRET}:signup-otp`)
    .update(`${pendingToken}:${otpCode}`)
    .digest('hex');
}

export function verifyOtpHash(pendingToken: string, otpCode: string, expectedHash: string): boolean {
  if (!/^\d{4}$/.test(otpCode) || !expectedHash) return false;
  const computed = hashOtpCode(pendingToken, otpCode);
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function maskEmailAddress(email: string): string {
  const normalized = String(email || '').trim().toLowerCase();
  const atIndex = normalized.indexOf('@');
  if (atIndex <= 0) return '***';
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (local.length <= 1) return `*@${domain}`;
  if (local.length === 2) return `${local[0]}*@${domain}`;
  if (local.length <= 4) return `${local.slice(0, 2)}${'*'.repeat(local.length - 2)}@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(5, local.length - 3))}${local.slice(-1)}@${domain}`;
}

export function generatePasswordResetToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashPasswordResetToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Reads the Primary Super Admin email strictly from ADMIN_EMAIL environment config.
 * Never invents or hardcodes a production admin account; returns null if missing or invalid.
 */
export function getConfiguredSuperAdminEmail(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const raw = String(env.ADMIN_EMAIL || '').trim().toLowerCase();
  if (!raw || !BASIC_EMAIL_RE.test(raw)) return null;
  return raw;
}

export function getSuperAdminEmails(env: NodeJS.ProcessEnv = process.env): string[] {
  const primary = getConfiguredSuperAdminEmail(env);
  return primary ? [primary] : [];
}

/**
 * Parses ALLOWED_ORIGINS CSV strictly into normalized origins (scheme + host + optional port).
 * Rejects wildcard "*" entries and malformed URLs.
 */
export function parseAllowedOrigins(env: NodeJS.ProcessEnv = process.env): {
  origins: string[];
  invalid: string[];
} {
  const raw = String(env.ALLOWED_ORIGINS || '').trim();
  if (!raw) return { origins: [], invalid: [] };
  const isProd = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const origins: string[] = [];
  const invalid: string[] = [];

  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    if (entry === '*' || entry.includes('*')) {
      invalid.push(entry);
      continue;
    }
    try {
      const parsed = new URL(entry);
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        invalid.push(entry);
        continue;
      }
      if (isProd && parsed.protocol !== 'https:' && !isLocal) {
        invalid.push(entry);
        continue;
      }
      if (!origins.includes(parsed.origin.toLowerCase())) {
        origins.push(parsed.origin.toLowerCase());
      }
    } catch {
      invalid.push(entry);
    }
  }
  return { origins, invalid };
}

export function validateAppUrlConfig(env: NodeJS.ProcessEnv = process.env): {
  valid: boolean;
  configuredUrl: string | null;
  issues: string[];
} {
  const isProd = String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const issues: string[] = [];
  let configuredUrl: string | null = null;

  for (const [key, raw] of [
    ['APP_BASE_URL', env.APP_BASE_URL],
    ['APP_URL', env.APP_URL],
    ['PUBLIC_APP_URL', env.PUBLIC_APP_URL],
    ['RENDER_EXTERNAL_URL', env.RENDER_EXTERNAL_URL],
  ] as const) {
    const val = String(raw || '').trim();
    if (!val) continue;
    try {
      const parsed = new URL(val);
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        issues.push(`${key} must use http:// or https://.`);
        continue;
      }
      if (isProd && parsed.protocol !== 'https:') {
        issues.push(`${key} must use https:// in production.`);
        continue;
      }
      if (isProd && isLocal) {
        issues.push(`${key} must not point to localhost/127.0.0.1 in production.`);
        continue;
      }
      if (!configuredUrl) configuredUrl = parsed.origin;
    } catch {
      issues.push(`${key} is not a valid URL.`);
    }
  }

  if (isProd && !configuredUrl) {
    issues.push('APP_BASE_URL (or APP_URL / RENDER_EXTERNAL_URL) must be configured with a valid https:// origin in production.');
  }

  const allowed = parseAllowedOrigins(env);
  if (allowed.invalid.length > 0) {
    issues.push(
      `ALLOWED_ORIGINS contains invalid or disallowed entries (${allowed.invalid.length} rejected; wildcards and non-HTTPS origins in production are forbidden).`
    );
  }

  return {
    valid: issues.length === 0,
    configuredUrl,
    issues,
  };
}

/**
 * Resolves the trusted application base URL from configured environment variables
 * (APP_BASE_URL, APP_URL, PUBLIC_APP_URL, or RENDER_EXTERNAL_URL), or a strictly
 * allowlisted request origin when env vars are unset.
 */
export function getTrustedAppBaseUrl(requestOriginHint?: string): string {
  const isTrustedHost = (hostname: string): boolean => {
    const h = hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === 'scholarpress.onrender.com' ||
      h.endsWith('.onrender.com') ||
      h.endsWith('.run.app')
    );
  };

  const candidates = [
    process.env.APP_BASE_URL,
    process.env.APP_URL,
    process.env.PUBLIC_APP_URL,
    process.env.RENDER_EXTERNAL_URL,
  ];

  for (const raw of candidates) {
    const val = String(raw || '').trim();
    if (!val) continue;
    try {
      const parsed = new URL(val);
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol === 'http:' && !isLocal) {
        parsed.protocol = 'https:';
      }
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed candidate and check next fallback
    }
  }

  if (requestOriginHint) {
    try {
      const parsed = new URL(String(requestOriginHint).trim());
      const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
      if (parsed.protocol === 'http:' && !isLocal) {
        parsed.protocol = 'https:';
      }
      if ((parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal)) && isTrustedHost(parsed.hostname)) {
        return parsed.origin;
      }
    } catch {
      // Ignore invalid origin hint
    }
  }

  if (process.env.NODE_ENV === 'production') {
    return 'https://scholarpress.onrender.com';
  }
  return `http://localhost:${Number(process.env.PORT) || 3000}`;
}

export function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 72);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base || 'resource'}-${suffix}`;
}

export function generateReceiptNumber(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `SP-${datePart}-${rand}`;
}

function decodeHtmlEntitiesForSchemeCheck(value: string): string {
  return value
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n');
}

function isSafeHtmlAttributeUri(attrName: string, rawUri: string): boolean {
  const trimmed = String(rawUri || '').trim();
  if (!trimmed) return true;
  const decoded = decodeHtmlEntitiesForSchemeCheck(trimmed);
  // Strip ASCII control characters & whitespace when checking URI scheme (catches java\tscript:, &#x09;, etc.)
  const schemeNormalized = decoded.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();

  if (schemeNormalized.startsWith('javascript:') || schemeNormalized.startsWith('vbscript:')) {
    return false;
  }

  if (schemeNormalized.startsWith('data:')) {
    const lowerAttr = attrName.toLowerCase();
    if (lowerAttr !== 'src' && lowerAttr !== 'poster') return false;
    return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed);
  }

  return true;
}

/**
 * Sanitizes rich-text HTML authored by creators to prevent XSS while preserving
 * clean academic formatting (headings, lists, tables, blockquotes, images, code).
 */
export function sanitizeHtml(raw: string | null | undefined): string {
  if (!raw) return '';
  let clean = String(raw);

  // Iteratively strip dangerous paired & self-closing/unclosed elements until fixed point
  // (defeats nested constructs like <scr<script>ipt> or unclosed <script src=...>)
  let prev = '';
  let passes = 0;
  while (clean !== prev && passes < 6) {
    prev = clean;
    passes += 1;
    clean = clean.replace(
      /<\s*(script|iframe|object|embed|style|form|input|button|textarea|select|meta|link|base|svg|math|foreignobject|frame|frameset|applet)(?:[\s/>][^>]*)?>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      ''
    );
    clean = clean.replace(
      /<\s*\/?\s*(script|iframe|object|embed|style|form|input|button|textarea|select|meta|link|base|svg|math|foreignobject|frame|frameset|applet)(?:[\s/>][^>]*)?\/?>/gi,
      ''
    );
  }

  // Remove inline event handlers (onclick=, /onerror=, etc.) and dangerous attributes
  // Note: [\s/]+ catches <img/onerror=alert(1)> bypasses in addition to whitespace-delimited attrs
  clean = clean.replace(
    /(?:[\s/]+)(?:on[a-z0-9_-]+|srcdoc|formaction|background|dynsrc|lowsrc)\s*(?:=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/gi,
    ''
  );

  // Sanitize style attributes: preserve only safe text-align while stripping CSS injection
  clean = clean.replace(
    /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (_m, dq?: string, sq?: string, uq?: string) => {
      const rawStyle = String(dq ?? sq ?? uq ?? '');
      const alignMatch = rawStyle.match(/(?:^|;)\s*text-align\s*:\s*(left|center|right|justify)\s*(?:;|$)/i);
      if (alignMatch?.[1]) {
        return ` style="text-align:${alignMatch[1].toLowerCase()}"`;
      }
      return '';
    }
  );

  // Neutralize dangerous URIs across quoted AND unquoted href, src, action, poster, xlink:href attributes
  clean = clean.replace(
    /(href|src|action|poster|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (_match, attr: string, dq?: string, sq?: string, uq?: string) => {
      const value = dq ?? sq ?? uq ?? '';
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : '"';
      if (!isSafeHtmlAttributeUri(attr, value)) {
        return `${attr}=${quote}#${quote}`;
      }
      return `${attr}=${quote}${value}${quote}`;
    }
  );

  return clean.trim();
}

export function sanitizeSafeUrl(
  raw: string | null | undefined,
  allowRelative = false,
  allowRasterDataUri = false
): string | null {
  const val = String(raw || '').trim();
  if (!val) return null;
  if (
    allowRasterDataUri &&
    /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(val)
  ) {
    return val;
  }
  if (allowRelative && /^\/(?!\/)[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(val)) {
    return val;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function parseVideoStartSeconds(raw: string | null): number {
  if (!raw) return 0;
  const trimmed = raw.trim().toLowerCase();
  if (/^\d+$/.test(trimmed)) return Math.min(86400, Number(trimmed));
  const match = trimmed.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!match) return 0;
  const h = Number(match[1] || 0);
  const m = Number(match[2] || 0);
  const s = Number(match[3] || 0);
  return Math.min(86400, h * 3600 + m * 60 + s);
}

export interface ParsedExternalVideoInfo {
  provider: 'youtube' | 'vimeo' | 'drive' | 'external';
  isPlaylist: boolean;
  videoId: string | null;
  playlistId: string | null;
  embedUrl: string;
  watchUrl: string;
}

export function parseExternalVideoInfo(raw: string | null | undefined): ParsedExternalVideoInfo | null {
  let text = String(raw || '').trim();
  if (!text) return null;

  // If the creator pasted a full <iframe ... src="..."> snippet, extract src
  const iframeSrcMatch = text.match(/<iframe[^>]+src=["']([^"']+)["']/i);
  if (iframeSrcMatch?.[1]) {
    text = iframeSrcMatch[1].trim();
  } else {
    // If pasted from YouTube mobile Share sheet with title text before/after URL, extract URL
    const embeddedUrlMatch = text.match(/https?:\/\/[^\s<>"']+/i);
    if (embeddedUrlMatch?.[0]) {
      text = embeddedUrlMatch[0].trim();
    } else if (/^(?:www\.)?(?:youtu\.be|youtube\.com|m\.youtube\.com|vimeo\.com|player\.vimeo\.com|drive\.google\.com)\//i.test(text)) {
      text = `https://${text}`;
    }
  }

  text = text.replace(/[),.;]+$/, '');
  const safe = sanitizeSafeUrl(text, false, false);
  if (!safe) return null;

  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathParts = parsed.pathname.split('/').filter(Boolean);

    // YouTube single videos & playlists
    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const rawListId = parsed.searchParams.get('list');
      const playlistId = rawListId && /^[a-zA-Z0-9_-]{8,80}$/.test(rawListId) ? rawListId : null;

      let videoId: string | null = null;
      if (host === 'youtu.be' && pathParts[0]) {
        videoId = pathParts[0];
      } else if (parsed.pathname === '/watch' || parsed.pathname === '/watch/') {
        videoId = parsed.searchParams.get('v');
      } else if (
        pathParts.length >= 2 &&
        ['embed', 'shorts', 'live', 'v'].includes(pathParts[0].toLowerCase()) &&
        pathParts[1].toLowerCase() !== 'videoseries'
      ) {
        videoId = pathParts[1];
      }

      if (videoId && !/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
        videoId = null;
      }

      // Dedicated playlist URL (/playlist?list=..., /embed/videoseries?list=...)
      if (playlistId && (!videoId || parsed.pathname === '/playlist' || pathParts[1]?.toLowerCase() === 'videoseries')) {
        const embedUrl = new URL('https://www.youtube.com/embed/videoseries');
        embedUrl.searchParams.set('list', playlistId);
        embedUrl.searchParams.set('rel', '0');
        return {
          provider: 'youtube',
          isPlaylist: true,
          videoId: null,
          playlistId,
          embedUrl: embedUrl.toString(),
          watchUrl: `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
        };
      }

      if (videoId) {
        const startSec = parseVideoStartSeconds(
          parsed.searchParams.get('start') || parsed.searchParams.get('t')
        );
        const embedUrl = new URL(`https://www.youtube.com/embed/${videoId}`);
        embedUrl.searchParams.set('rel', '0');
        if (playlistId) embedUrl.searchParams.set('list', playlistId);
        if (startSec > 0) embedUrl.searchParams.set('start', String(startSec));
        const watchUrl = playlistId
          ? `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&list=${encodeURIComponent(playlistId)}`
          : `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
        return {
          provider: 'youtube',
          isPlaylist: Boolean(playlistId),
          videoId,
          playlistId,
          embedUrl: embedUrl.toString(),
          watchUrl,
        };
      }
    }

    // Vimeo formats
    if (host === 'vimeo.com' || host === 'player.vimeo.com') {
      const idMatch = parsed.pathname.match(/\/(?:video\/)?(\d{5,15})/);
      if (idMatch?.[1]) {
        return {
          provider: 'vimeo',
          isPlaylist: false,
          videoId: idMatch[1],
          playlistId: null,
          embedUrl: `https://player.vimeo.com/video/${idMatch[1]}`,
          watchUrl: safe,
        };
      }
    }

    // Google Drive video preview link
    if (host === 'drive.google.com') {
      const fileMatch = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
      const driveId = fileMatch?.[1] || parsed.searchParams.get('id');
      if (driveId) {
        return {
          provider: 'drive',
          isPlaylist: false,
          videoId: driveId,
          playlistId: null,
          embedUrl: `https://drive.google.com/file/d/${driveId}/preview`,
          watchUrl: safe,
        };
      }
    }

    return {
      provider: 'external',
      isPlaylist: false,
      videoId: null,
      playlistId: null,
      embedUrl: safe,
      watchUrl: safe,
    };
  } catch {
    return null;
  }
}

/**
 * Converts pasted YouTube share links (youtu.be, watch?v=, playlist?list=, shorts, live, mobile, embed,
 * or pasted <iframe> HTML), Vimeo links, and Google Drive video links into clean,
 * iframe-embeddable HTTPS URLs.
 */
export function normalizeExternalVideoUrl(raw: string | null | undefined): string | null {
  return parseExternalVideoInfo(raw)?.embedUrl || null;
}

export function estimateReadingTime(html: string): number {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const words = text ? text.split(' ').length : 0;
  return Math.max(1, Math.ceil(words / 200));
}

export function createAutoPreview(html: string): string {
  const clean = sanitizeHtml(html)
    .replace(/<figure[\s\S]*?<\/figure>/gi, '')
    .replace(/<img[^>]*>/gi, '');
  const plain = clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260);
  return plain ? `<p>${plain}${plain.length >= 260 ? '...' : ''}</p>` : '';
}

export const ALLOWED_UPLOAD_MIMES: Record<
  string,
  { fileType: 'pdf' | 'video' | 'document' | 'cover' | 'image'; maxBytes: number }
> = {
  'application/pdf': { fileType: 'pdf', maxBytes: 100 * 1024 * 1024 },
  'video/mp4': { fileType: 'video', maxBytes: 100 * 1024 * 1024 },
  'video/webm': { fileType: 'video', maxBytes: 100 * 1024 * 1024 },
  'video/quicktime': { fileType: 'video', maxBytes: 100 * 1024 * 1024 },
  'image/jpeg': { fileType: 'image', maxBytes: 15 * 1024 * 1024 },
  'image/png': { fileType: 'image', maxBytes: 15 * 1024 * 1024 },
  'image/webp': { fileType: 'image', maxBytes: 15 * 1024 * 1024 },
  'image/gif': { fileType: 'image', maxBytes: 15 * 1024 * 1024 },
  'text/plain': { fileType: 'document', maxBytes: 10 * 1024 * 1024 },
  'text/markdown': { fileType: 'document', maxBytes: 10 * 1024 * 1024 },
  'application/msword': { fileType: 'document', maxBytes: 100 * 1024 * 1024 },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    fileType: 'document',
    maxBytes: 100 * 1024 * 1024,
  },
  'application/vnd.ms-powerpoint': { fileType: 'document', maxBytes: 100 * 1024 * 1024 },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': {
    fileType: 'document',
    maxBytes: 100 * 1024 * 1024,
  },
  'application/zip': { fileType: 'document', maxBytes: 100 * 1024 * 1024 },
  'application/x-zip-compressed': { fileType: 'document', maxBytes: 100 * 1024 * 1024 },
};

export function getStorageRoot(): string {
  return path.resolve(process.cwd(), process.env.UPLOAD_STORAGE_DIR || 'storage');
}
