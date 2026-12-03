import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import { categories, contents, subjects, users } from './src/db/schema.ts';
import authRoutes, { purgeExpiredPasswordResetTokens, purgeExpiredPendingSignups } from './src/routes/auth.ts';
import catalogRoutes, { warmHomeCache } from './src/routes/catalog.ts';
import communityRoutes from './src/routes/community.ts';
import creatorRoutes, { purgeExpiredDeletedContents } from './src/routes/creator.ts';
import paymentRoutes from './src/routes/payments.ts';
import adminRoutes from './src/routes/admin.ts';
import { discoveryRouter, searchRouter } from './src/routes/search.ts';
import { ensureBaselineCatalog } from './src/db/bootstrap.ts';
import { getOrCompute } from './src/lib/cache.ts';
import { backfillMissingEmbeddings } from './src/lib/embeddings.ts';
import { flushPendingViews } from './src/lib/jobs.ts';
import { resolvePublicCoverUrl } from './src/lib/media.ts';
import { getTrustedAppBaseUrl } from './src/lib/security.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;

/**
 * Automatic AVIF / WebP content negotiation middleware for static raster images.
 * Serves pre-generated `.avif` or `.webp` sibling files when supported by the browser's `Accept` header,
 * dramatically cutting bandwidth (up to 95%+) without changing image URLs.
 */
function createImageNegotiationMiddleware(baseDir: string) {
  const siblingExistsCache = new Map<string, boolean>();
  const resolvedBase = path.resolve(baseDir);

  async function checkFileExists(filePath: string): Promise<boolean> {
    const cached = siblingExistsCache.get(filePath);
    if (cached !== undefined) return cached;
    let exists = false;
    try {
      await fs.promises.access(filePath, fs.constants.R_OK);
      exists = true;
    } catch {
      exists = false;
    }
    if (siblingExistsCache.size >= 1000) {
      const firstKey = siblingExistsCache.keys().next().value;
      if (firstKey) siblingExistsCache.delete(firstKey);
    }
    siblingExistsCache.set(filePath, exists);
    return exists;
  }

  return async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const ext = path.extname(req.path).toLowerCase();
      if (!['.png', '.jpg', '.jpeg'].includes(ext)) return next();

      const accept = String(req.headers.accept || '').toLowerCase();
      const cleanRel = req.path.replace(/^\/+/, '');
      const origPath = path.resolve(baseDir, cleanRel);
      if (!origPath.startsWith(resolvedBase + path.sep)) return next();

      const stem = origPath.slice(0, -ext.length);
      const candidates: Array<{ file: string; mime: string }> = [];
      if (accept.includes('image/avif')) {
        candidates.push({ file: `${stem}.avif`, mime: 'image/avif' });
      }
      if (accept.includes('image/webp')) {
        candidates.push({ file: `${stem}.webp`, mime: 'image/webp' });
      }

      for (const c of candidates) {
        if (await checkFileExists(c.file)) {
          res.setHeader('Content-Type', c.mime);
          res.setHeader('Vary', 'Accept');
          res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
          return res.sendFile(c.file, (err) => {
            if (err && !res.headersSent) next();
          });
        }
      }

      res.setHeader('Vary', 'Accept');
      return next();
    } catch {
      return next();
    }
  };
}

/**
 * Same-origin CSRF defense for mutating API endpoints (exempts third-party HMAC webhooks).
 */
function csrfOriginGuard(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (req.originalUrl.startsWith('/api/payments/webhook/')) {
    return next();
  }
  const origin = req.headers.origin;
  if (!origin) return next();

  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const extraOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  try {
    const parsedOrigin = new URL(origin);
    const originHost = parsedOrigin.host.toLowerCase();
    if (
      originHost === forwardedHost ||
      extraOrigins.includes(origin.toLowerCase()) ||
      (process.env.NODE_ENV !== 'production' &&
        (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1'))
    ) {
      return next();
    }
  } catch {
    return res.status(403).json({ error: 'Invalid request origin.' });
  }

  return res.status(403).json({ error: 'Cross-origin request blocked by security policy.' });
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Fast Gzip/Deflate compression for JSON APIs, HTML, CSS, and JS bundles
  app.use(compression({ threshold: 512 }));

  // Production HTTP security headers (iframe-safe & Google Sign-In popup compatible)
  app.use(
    helmet({
      frameguard: false,
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
      },
      noSniff: true,
    })
  );

  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com")'
    );
    next();
  });

  // Allow up to 10mb JSON strictly on creator manuscript save/update; enforce tight 1mb cap everywhere else
  const richContentJsonParser = express.json({ limit: '10mb' });
  app.use('/api/creator/contents', richContentJsonParser);

  // Capture raw body for Razorpay webhook HMAC verification with tight 1mb DoS-safe limit
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // Same-origin CSRF check for mutating API routes
  app.use('/api', csrfOriginGuard);

  // Strict brute-force protection on sensitive auth actions (login/register/password reset)
  const strictAuthLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please wait 15 minutes and try again.' },
  });

  // Dedicated OTP endpoint rate limiters
  const otpInitiateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 12,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many signup verification requests. Please wait 15 minutes and try again.' },
  });

  const otpVerifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many OTP verification attempts. Please try again later.' },
  });

  const otpResendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many OTP resend requests. Please wait before trying again.' },
  });

  // Dedicated Password Reset rate limiters (anti-abuse + anti-brute-force)
  const passwordResetRequestLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many password reset requests. Please wait 15 minutes and try again.' },
  });

  const passwordResetValidateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many token validation attempts. Please try again later.' },
  });

  // General auth session limiter
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many authentication requests. Please try again shortly.' },
  });

  // Anti-spam limiter on public contact submissions
  const contactLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many inquiries submitted. Please try again later.' },
  });

  // Dedicated upload abuse protection (supports chunked + batch gallery uploads cleanly)
  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Upload rate limit reached. Please wait a few minutes and retry.' },
  });

  const apiLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
  });

  // Strict Referrer-Policy & no-store caching on the password reset landing route so tokens never leak via Referer
  app.use('/reset-password', (_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    next();
  });

  app.post('/api/auth/login', strictAuthLimiter);
  app.post('/api/auth/register', strictAuthLimiter);
  app.post('/api/auth/signup/initiate', otpInitiateLimiter);
  app.post('/api/auth/otp/verify', otpVerifyLimiter);
  app.post('/api/auth/otp/resend', otpResendLimiter);
  app.post('/api/auth/forgot-password', passwordResetRequestLimiter);
  app.post('/api/auth/reset-password/validate', passwordResetValidateLimiter);
  app.post('/api/auth/reset-password', strictAuthLimiter);
  app.use('/api/catalog/contact', contactLimiter);
  app.use('/api/creator/uploads', uploadLimiter);
  app.use('/api/creator/editor-image', uploadLimiter);

  const searchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many search requests. Please slow down briefly.' },
  });

  app.use('/api/auth', authLimiter, authRoutes);
  app.use('/api/catalog', apiLimiter, catalogRoutes);
  app.use('/api/search', searchLimiter, searchRouter);
  app.use('/api/community', apiLimiter, communityRoutes);
  app.use('/api/creator', apiLimiter, creatorRoutes);
  app.use('/api/payments', apiLimiter, paymentRoutes);
  app.use('/api/admin', apiLimiter, adminRoutes);
  app.use('/api', apiLimiter, discoveryRouter);

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, service: 'scholarpress-api' });
  });

  app.get('/robots.txt', (req, res) => {
    const originHint = `${req.protocol}://${req.get('host') || ''}`;
    const baseUrl = getTrustedAppBaseUrl(originHint);
    res.type('text/plain');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(
      [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        'Disallow: /admin',
        'Disallow: /dashboard',
        'Disallow: /creator',
        'Disallow: /reset-password',
        'Disallow: /verify-otp',
        'Disallow: /complete-profile',
        '',
        `Sitemap: ${baseUrl}/sitemap.xml`,
      ].join('\n')
    );
  });

  app.get('/sitemap.xml', async (req, res) => {
    const originHint = `${req.protocol}://${req.get('host') || ''}`;
    const baseUrl = getTrustedAppBaseUrl(originHint);
    const escapeXml = (s: string) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

    try {
      const xmlPayload = await getOrCompute(`catalog:sitemap_xml_v1:${baseUrl}`, 900_000, async () => {
        const today = new Date().toISOString().slice(0, 10);
        const staticEntries: Array<{ loc: string; changefreq: string; priority: string; lastmod: string }> = [
          { loc: `${baseUrl}/`, changefreq: 'daily', priority: '1.0', lastmod: today },
          { loc: `${baseUrl}/explore`, changefreq: 'daily', priority: '0.9', lastmod: today },
          { loc: `${baseUrl}/notes`, changefreq: 'daily', priority: '0.9', lastmod: today },
          { loc: `${baseUrl}/study-materials`, changefreq: 'daily', priority: '0.9', lastmod: today },
          { loc: `${baseUrl}/pdf-library`, changefreq: 'daily', priority: '0.9', lastmod: today },
          { loc: `${baseUrl}/articles`, changefreq: 'daily', priority: '0.8', lastmod: today },
          { loc: `${baseUrl}/videos`, changefreq: 'daily', priority: '0.8', lastmod: today },
          { loc: `${baseUrl}/poems-stories`, changefreq: 'weekly', priority: '0.7', lastmod: today },
          { loc: `${baseUrl}/categories`, changefreq: 'weekly', priority: '0.8', lastmod: today },
          { loc: `${baseUrl}/creators`, changefreq: 'daily', priority: '0.8', lastmod: today },
          { loc: `${baseUrl}/about`, changefreq: 'monthly', priority: '0.5', lastmod: today },
          { loc: `${baseUrl}/contact`, changefreq: 'monthly', priority: '0.5', lastmod: today },
          { loc: `${baseUrl}/privacy`, changefreq: 'monthly', priority: '0.4', lastmod: today },
          { loc: `${baseUrl}/terms`, changefreq: 'monthly', priority: '0.4', lastmod: today },
          { loc: `${baseUrl}/copyright`, changefreq: 'monthly', priority: '0.4', lastmod: today },
        ];

        try {
          const [publishedRows, creatorRows] = await Promise.all([
            db
              .select({ slug: contents.slug, updatedAt: contents.updatedAt })
              .from(contents)
              .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt)))
              .orderBy(desc(contents.updatedAt))
              .limit(500),
            db
              .select({ id: users.id, updatedAt: users.updatedAt })
              .from(users)
              .where(and(eq(users.status, 'active'), inArray(users.role, ['creator', 'admin'])))
              .orderBy(desc(users.updatedAt))
              .limit(200),
          ]);

          for (const item of publishedRows) {
            if (!item.slug) continue;
            staticEntries.push({
              loc: `${baseUrl}/content/${encodeURIComponent(item.slug)}`,
              changefreq: 'weekly',
              priority: '0.8',
              lastmod: (item.updatedAt ? new Date(item.updatedAt) : new Date()).toISOString().slice(0, 10),
            });
          }
          for (const cr of creatorRows) {
            staticEntries.push({
              loc: `${baseUrl}/creator-profile/${cr.id}`,
              changefreq: 'weekly',
              priority: '0.6',
              lastmod: (cr.updatedAt ? new Date(cr.updatedAt) : new Date()).toISOString().slice(0, 10),
            });
          }
        } catch (err) {
          console.warn('Sitemap dynamic lookup fallback:', (err as Error).message);
        }

        return [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          ...staticEntries.map(
            (u) =>
              `  <url>\n    <loc>${escapeXml(u.loc)}</loc>\n    <lastmod>${escapeXml(u.lastmod)}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
          ),
          '</urlset>',
        ].join('\n');
      });

      res.type('application/xml');
      res.setHeader('Cache-Control', 'public, max-age=900');
      return res.send(xmlPayload);
    } catch (error) {
      console.error('Sitemap generation fallback error:', error);
      const today = new Date().toISOString().slice(0, 10);
      res.type('application/xml');
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${escapeXml(baseUrl)}/</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>\n</urlset>`
      );
    }
  });

  // Agentic browsing manifest per llms.txt specification (cached under catalog: prefix for auto-invalidation)
  app.get('/llms.txt', async (req, res) => {
    try {
      const originHint = `${req.protocol}://${req.get('host') || ''}`;
      const baseUrl = getTrustedAppBaseUrl(originHint);
      const body = await getOrCompute(`catalog:llms_txt:${baseUrl}`, 1_800_000, async () => {
        const [catRows, topWorks] = await Promise.all([
          db
            .select({ name: categories.name, slug: categories.slug, description: categories.description })
            .from(categories)
            .orderBy(asc(categories.displayOrder), asc(categories.name))
            .limit(30),
          db
            .select({
              id: contents.id,
              title: contents.title,
              slug: contents.slug,
              shortDescription: contents.shortDescription,
              contentType: contents.contentType,
              language: contents.language,
              isFree: contents.isFree,
              priceInr: contents.priceInr,
              categoryName: categories.name,
            })
            .from(contents)
            .leftJoin(categories, eq(contents.categoryId, categories.id))
            .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt)))
            .orderBy(desc(contents.isFeatured), desc(contents.viewsCount), desc(contents.id))
            .limit(15),
        ]);

        const cleanLine = (v: string | null | undefined, max = 160) =>
          String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);

        return [
          '# ScholarPress',
          '',
          '> ScholarPress is an academic publishing and digital study marketplace for curated notes, PDF study guides, research papers, e-books, tutorials, and literature across school, university, and competitive exam tracks.',
          '',
          '## Discovery & Machine-Readable Feeds',
          '',
          `- [AI Catalog JSON](${baseUrl}/ai-catalog.json): Structured JSON directory of public ScholarPress publications and categories.`,
          `- [XML Sitemap](${baseUrl}/sitemap.xml): Canonical index of public pages, publications, and creator profiles.`,
          `- [Explore Catalog](${baseUrl}/explore): Searchable catalog of public academic publications.`,
          `- [Academic Notes](${baseUrl}/notes): Curated classroom and exam study notes.`,
          `- [PDF Study Library](${baseUrl}/pdf-library): Downloadable PDF textbooks and revision sheets.`,
          `- [Creator Directory](${baseUrl}/creators): Public educator and author profiles.`,
          '',
          '## Subject Categories',
          '',
          ...catRows.map(
            (c) =>
              `- [${cleanLine(c.name, 80)}](${baseUrl}/explore?category=${encodeURIComponent(c.slug)})${c.description ? `: ${cleanLine(c.description, 140)}` : ''}`
          ),
          '',
          '## Featured & Popular Publications',
          '',
          ...topWorks.map((w) => {
            const pricingLabel = w.isFree ? 'Free' : `INR ${w.priceInr}`;
            const meta = [w.contentType, w.language, w.categoryName, pricingLabel].filter(Boolean).join(', ');
            const descText = cleanLine(w.shortDescription, 140);
            return `- [${cleanLine(w.title, 120)}](${baseUrl}/content/${encodeURIComponent(w.slug)}): ${descText}${meta ? ` (${meta})` : ''}`;
          }),
          '',
          '## Access & Policy Notes',
          '',
          '- Only approved public metadata, summaries, and open access previews are indexed here.',
          '- Protected user accounts, private dashboards, and paid full-text manuscripts require authenticated access.',
        ].join('\n');
      });

      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=1800, stale-while-revalidate=3600');
      return res.status(200).send(body);
    } catch (error) {
      console.error('llms.txt generation error:', error);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.status(200).send('# ScholarPress\n\n> Independent Academic Publishing & Study Material Platform.\n');
    }
  });

  // Machine-readable JSON catalog for agentic browsing (zero PII, zero base64, zero full paid bodies)
  app.get('/ai-catalog.json', async (req, res) => {
    try {
      const originHint = `${req.protocol}://${req.get('host') || ''}`;
      const baseUrl = getTrustedAppBaseUrl(originHint);
      const payload = await getOrCompute(`catalog:ai_catalog_v1:${baseUrl}`, 300_000, async () => {
        const [catRows, pubRows] = await Promise.all([
          db
            .select({
              id: categories.id,
              name: categories.name,
              slug: categories.slug,
              description: categories.description,
            })
            .from(categories)
            .orderBy(asc(categories.displayOrder), asc(categories.name))
            .limit(40),
          db
            .select({
              id: contents.id,
              title: contents.title,
              slug: contents.slug,
              authorName: contents.authorName,
              publisherName: contents.publisherName,
              shortDescription: contents.shortDescription,
              coverImageUrl: contents.coverImageUrl,
              contentType: contents.contentType,
              language: contents.language,
              classLevel: contents.classLevel,
              isFree: contents.isFree,
              priceInr: contents.priceInr,
              avgRating: contents.avgRating,
              reviewsCount: contents.reviewsCount,
              viewsCount: contents.viewsCount,
              publishedAt: contents.publishedAt,
              categoryName: categories.name,
              categorySlug: categories.slug,
              subjectName: subjects.name,
              creatorName: sql<string>`COALESCE(NULLIF(TRIM(${contents.authorName}), ''), ${users.name})`,
            })
            .from(contents)
            .innerJoin(users, eq(contents.creatorId, users.id))
            .leftJoin(categories, eq(contents.categoryId, categories.id))
            .leftJoin(subjects, eq(contents.subjectId, subjects.id))
            .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt)))
            .orderBy(desc(contents.isFeatured), desc(contents.viewsCount), desc(contents.id))
            .limit(50),
        ]);

        return {
          schemaVersion: '1.0',
          platform: 'ScholarPress',
          description:
            'Independent academic publishing and curated study material catalog for students, educators, and researchers.',
          baseUrl,
          generatedAt: new Date().toISOString(),
          llmsTxt: `${baseUrl}/llms.txt`,
          sitemapUrl: `${baseUrl}/sitemap.xml`,
          categories: catRows.map((c) => ({
            id: c.id,
            name: c.name,
            slug: c.slug,
            description: c.description || null,
            url: `${baseUrl}/explore?category=${encodeURIComponent(c.slug)}`,
          })),
          publications: pubRows.map((p) => {
            const relCover = resolvePublicCoverUrl(p.id, p.coverImageUrl);
            const fullCoverUrl = relCover
              ? relCover.startsWith('/')
                ? `${baseUrl}${relCover}`
                : relCover
              : null;
            const descText = String(p.shortDescription || '').replace(/\s+/g, ' ').trim();
            return {
              id: p.id,
              title: p.title,
              slug: p.slug,
              url: `${baseUrl}/content/${encodeURIComponent(p.slug)}`,
              authorName: p.creatorName,
              publisherName: p.publisherName || null,
              contentType: p.contentType,
              language: p.language,
              classLevel: p.classLevel || null,
              category: p.categoryName || null,
              categorySlug: p.categorySlug || null,
              subject: p.subjectName || null,
              shortDescription: descText.length > 240 ? `${descText.slice(0, 237)}...` : descText,
              coverImageUrl: fullCoverUrl,
              isFree: p.isFree,
              priceInr: Number(p.priceInr || 0),
              avgRating: Number(p.avgRating || 0),
              reviewsCount: Number(p.reviewsCount || 0),
              viewsCount: Number(p.viewsCount || 0),
              publishedAt: p.publishedAt ? new Date(p.publishedAt).toISOString() : null,
            };
          }),
        };
      });

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
      return res.status(200).json(payload);
    } catch (error) {
      console.error('ai-catalog.json generation error:', error);
      return res.status(500).json({ error: 'Unable to generate AI catalog manifest.' });
    }
  });

  // Return clean JSON errors for unknown API routes & multer/payload errors
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use(
    (
      err: Error & { code?: string; type?: string; status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (err.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Request payload is too large.' });
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Uploaded file exceeds the maximum allowed size limit.' });
      }
      if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ error: 'You can select up to 20 images/videos/files at once.' });
      }
      if (err.message && (err.message.startsWith('Unsupported file') || err.message.startsWith('Only JPG'))) {
        return res.status(400).json({ error: err.message });
      }
      console.error('Unhandled server error:', err);
      return res.status(500).json({ error: 'Internal server error. Please try again.' });
    }
  );

  const setModernImageMime = (res: express.Response, filePath: string) => {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.avif')) {
      res.setHeader('Content-Type', 'image/avif');
    } else if (lower.endsWith('.webp')) {
      res.setHeader('Content-Type', 'image/webp');
    }
  };

  // Cache static images/assets aggressively + automatic AVIF/WebP negotiation
  const publicAssetsDir = path.resolve(process.cwd(), 'public/assets');
  app.use('/assets', createImageNegotiationMiddleware(publicAssetsDir));
  app.use(
    '/assets',
    express.static(publicAssetsDir, {
      maxAge: '30d',
      etag: true,
      setHeaders: (res, filePath) => {
        setModernImageMime(res, filePath);
        res.setHeader('Vary', 'Accept');
        const base = path.basename(filePath);
        const isImmutableAsset =
          /-(?:\d+w)\.(?:avif|webp)$/i.test(base) || /_[a-f0-9]{6,}\./i.test(base);
        res.setHeader(
          'Cache-Control',
          isImmutableAsset
            ? 'public, max-age=31536000, immutable'
            : 'public, max-age=2592000, stale-while-revalidate=86400'
        );
      },
    })
  );

  const srcImagesDir = path.resolve(process.cwd(), 'src/assets/images');
  app.use('/src/assets/images', createImageNegotiationMiddleware(srcImagesDir));
  app.use(
    '/src/assets/images',
    express.static(srcImagesDir, {
      maxAge: '365d',
      etag: true,
      setHeaders: (res, filePath) => {
        setModernImageMime(res, filePath);
        res.setHeader('Vary', 'Accept');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      },
    })
  );

  // Serve public root icon assets with 30-day SWR cache lifetime in both dev and production
  app.get('/scholarpress-app-icon.png', (_req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
    return res.sendFile(path.resolve(process.cwd(), 'public/scholarpress-app-icon.png'));
  });

  // Frontend delivery: Vite dev middleware in development, static dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        maxAge: '30d',
        etag: true,
        setHeaders: (res, filePath) => {
          setModernImageMime(res, filePath);
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else if (filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (/\.(?:png|webp|avif|svg|jpe?g|ico|woff2)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
          }
        },
      })
    );
    app.get('*', (req, res) => {
      if (req.path.startsWith('/assets/') || req.path.startsWith('/src/assets/')) {
        return res.status(404).end();
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(path.join(distDir, 'index.html'), (err) => {
        if (err && !res.headersSent) res.status(404).end();
      });
    });
  }

  // Open the HTTP port immediately so Render health checks and cold-start traffic never time out with 502
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`ScholarPress server listening on http://0.0.0.0:${PORT}`);
  });

  // Match/exceed Render & Cloudflare reverse proxy idle keep-alive (typically 60-90s)
  // to prevent intermittent ECONNRESET / 502 Bad Gateway socket race conditions
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  server.requestTimeout = 60_000;
  server.on('clientError', (err, socket) => {
    if ((err as NodeJS.ErrnoException).code === 'ECONNRESET' || !socket.writable) {
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  server.on('error', (err) => {
    console.error('HTTP server socket error:', err);
  });

  // Run idempotent catalog bootstrap & cache warmup immediately in background, then stagger heavy maintenance
  ensureBaselineCatalog()
    .then(() => warmHomeCache().catch(() => {}))
    .catch((err) => {
      console.warn('Background catalog bootstrap warning:', err);
    });

  const startupMaintenanceTimer = setTimeout(() => {
    backfillMissingEmbeddings().catch((err) => {
      console.warn('Initial embedding backfill warning:', err);
    });
    purgeExpiredDeletedContents().catch((err) => {
      console.warn('Initial 15-day soft-delete purge warning:', err);
    });
    purgeExpiredPendingSignups().catch((err) => {
      console.warn('Initial pending signup purge warning:', err);
    });
    purgeExpiredPasswordResetTokens().catch((err) => {
      console.warn('Initial password reset token purge warning:', err);
    });
  }, 3000);
  startupMaintenanceTimer.unref?.();

  const purgeTimer = setInterval(() => {
    purgeExpiredDeletedContents().catch((err) => {
      console.warn('Scheduled 15-day soft-delete purge warning:', err);
    });
    purgeExpiredPendingSignups().catch((err) => {
      console.warn('Scheduled pending signup purge warning:', err);
    });
    purgeExpiredPasswordResetTokens().catch((err) => {
      console.warn('Scheduled password reset token purge warning:', err);
    });
  }, 60 * 60 * 1000);
  purgeTimer.unref?.();

  // Graceful shutdown: flush buffered view increments before container terminates
  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, flushing batched views and shutting down...`);
    await flushPendingViews().catch(() => {});
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Promise Rejection (prevented container crash):', reason);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EADDRINUSE' || code === 'EACCES') {
    process.exit(1);
  }
});

startServer().catch((err) => {
  console.error('Fatal error starting server:', err);
  process.exit(1);
});
