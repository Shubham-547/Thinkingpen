import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import { and, asc, count, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db, pingDatabase } from './src/db/index.ts';
import { categories, contentTags, contents, creatorProfiles, subjects, users } from './src/db/schema.ts';
import authRoutes, { purgeExpiredPasswordResetTokens, purgeExpiredPendingSignups } from './src/routes/auth.ts';
import catalogRoutes, { warmHomeCache } from './src/routes/catalog.ts';
import communityRoutes from './src/routes/community.ts';
import creatorRoutes, { purgeExpiredDeletedContents } from './src/routes/creator.ts';
import paymentRoutes from './src/routes/payments.ts';
import adminRoutes from './src/routes/admin.ts';
import { monitoringAdminRouter, monitoringVitalsRouter } from './src/routes/monitoring.ts';
import { discoveryRouter, searchRouter } from './src/routes/search.ts';
import { ensureBaselineCatalog } from './src/db/bootstrap.ts';
import { getOrCompute } from './src/lib/cache.ts';
import { backfillMissingEmbeddings } from './src/lib/embeddings.ts';
import { flushPendingViews } from './src/lib/jobs.ts';
import { resolvePublicAvatarUrl, resolvePublicCoverUrl } from './src/lib/media.ts';
import {
  createMonitoringMiddleware,
  flushMonitoringBuffers,
  startMonitoringCollector,
} from './src/lib/monitoring.ts';
import { getTrustedAppBaseUrl } from './src/lib/security.ts';

dotenv.config();

interface RouteSeoMeta {
  title: string;
  description: string;
  robots: string;
  canonicalPath: string;
  ogType: string;
  ogImage?: string;
  statusCode: number;
  ssrHtml?: string;
  jsonLd?: Record<string, unknown>;
}

const DEFAULT_OG_IMAGE_PATH = '/scholarpress-app-icon.png';

const PUBLIC_ROUTE_SEO_MAP: Record<string, { title: string; description: string }> = {
  '/': {
    title: 'ScholarPress — Educational Notes, PDFs & Knowledge Platform',
    description:
      'Discover and publish educational notes, PDFs, e-books, articles, and video lectures. Learn, share knowledge, and earn transparently on ScholarPress.',
  },
  '/explore': {
    title: 'Explore Study Library & Notes | ScholarPress',
    description:
      'Browse verified educational notes, PDFs, solved papers, e-books, articles, and recorded lectures across all subjects on ScholarPress.',
  },
  '/notes': {
    title: 'Educational Notes & Chapter Summaries | ScholarPress',
    description:
      'Read and download annotated lecture notes, exam revision booklets, and chapter summaries curated by top educators on ScholarPress.',
  },
  '/study-materials': {
    title: 'Study Materials, Exam Guides & Solved Papers | ScholarPress',
    description:
      'Access high-quality study materials, PDFs, tutorials, and exam preparation resources on ScholarPress.',
  },
  '/pdf-library': {
    title: 'PDF Document Library & Handbooks | ScholarPress',
    description:
      'Download academic PDF documents, monographs, question banks, and study handbooks from ScholarPress.',
  },
  '/articles': {
    title: 'Educational Articles & Research Essays | ScholarPress',
    description:
      'Explore deep-dive educational articles, concept explainers, and academic commentary on ScholarPress.',
  },
  '/videos': {
    title: 'Video Lectures & Online Courses | ScholarPress',
    description:
      'Watch recorded video lectures, concept walkthroughs, and tutorial classes by educators on ScholarPress.',
  },
  '/poems-stories': {
    title: 'Poems & Short Stories | ScholarPress',
    description:
      'Read original poems, short fiction, and literary anthologies published by creators on ScholarPress.',
  },
  '/categories': {
    title: 'Browse Subjects & Academic Categories | ScholarPress',
    description:
      'Explore ScholarPress study resources organized by subject, exam board, class level, and academic discipline.',
  },
  '/creators': {
    title: 'Verified Educators & Authors | ScholarPress',
    description:
      'Discover top educators, teachers, researchers, and study-note creators publishing on ScholarPress.',
  },
  '/about': {
    title: 'About ScholarPress — Your Knowledge, Our Mission',
    description:
      'Learn how ScholarPress empowers students and creators to share verified study notes, PDFs, and educational media.',
  },
  '/contact': {
    title: 'Contact ScholarPress Support',
    description:
      'Get help with your ScholarPress account, publications, purchases, or creator payouts.',
  },
  '/privacy': {
    title: 'Privacy Policy | ScholarPress',
    description:
      'Read the ScholarPress Privacy Policy and user data protection & deletion guidelines.',
  },
  '/terms': {
    title: 'Terms & Conditions | ScholarPress',
    description:
      'Review ScholarPress platform Terms of Service, reader rights, and creator publishing policies.',
  },
  '/copyright': {
    title: 'Copyright & DMCA Policy | ScholarPress',
    description:
      'Learn about intellectual property protection and content ownership guidelines on ScholarPress.',
  },
};

const PRIVATE_ROUTE_SEO_MAP: Record<string, { title: string; description: string; robots: string }> = {
  '/login': {
    title: 'Sign In to ScholarPress | Study Notes, Library & Creator Studio',
    description:
      'Sign in securely to your ScholarPress account to access saved study notes, unlocked PDFs, creator analytics, and payouts.',
    robots: 'noindex, follow',
  },
  '/signup': {
    title: 'Create a ScholarPress Account | Learn, Create, Share & Earn',
    description:
      'Join ScholarPress to read verified study notes, publish educational PDFs and lectures, and earn transparently.',
    robots: 'noindex, follow',
  },
  '/forgot-password': {
    title: 'Forgot Password | ScholarPress Account Recovery',
    description: 'Request a secure password reset link for your ScholarPress account.',
    robots: 'noindex, nofollow',
  },
  '/reset-password': {
    title: 'Reset Password | ScholarPress',
    description: 'Set a new password securely for your ScholarPress account.',
    robots: 'noindex, nofollow',
  },
  '/verify-otp': {
    title: 'Verify Your Email Code | ScholarPress',
    description: 'Enter your one-time verification code to activate your ScholarPress account.',
    robots: 'noindex, nofollow',
  },
  '/verify-email': {
    title: 'Verify Email Address | ScholarPress',
    description: 'Confirm your email address on ScholarPress.',
    robots: 'noindex, nofollow',
  },
  '/complete-profile': {
    title: 'Complete Your Profile | ScholarPress',
    description: 'Choose your ScholarPress Unique ID and complete your reader or creator profile.',
    robots: 'noindex, nofollow',
  },
  '/become-creator': {
    title: 'Become a Creator & Publisher | ScholarPress',
    description: 'Activate your ScholarPress Creator Studio to publish notes, PDFs, lectures, and articles.',
    robots: 'noindex, follow',
  },
};

const PRIVATE_ROUTE_PREFIXES = ['/dashboard', '/creator', '/admin'];

function escapeHtmlAttr(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function toAbsoluteUrl(baseUrl: string, relOrAbs?: string | null): string | undefined {
  const val = String(relOrAbs || '').trim();
  if (!val) return undefined;
  if (/^https?:\/\//i.test(val)) return val;
  return `${baseUrl}${val.startsWith('/') ? val : `/${val}`}`;
}

function stripBetweenMarkers(html: string, startMarker: string, endMarker: string): string {
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return html;
  return html.slice(0, startIdx) + html.slice(endIdx + endMarker.length);
}

const EXPLORE_SSR_ROUTES = new Set([
  '/explore',
  '/notes',
  '/study-materials',
  '/pdf-library',
  '/articles',
  '/videos',
  '/poems-stories',
]);

const BASE_CRITICAL_CSS = `
  @font-face{font-family:"Inter Fallback";src:local("Arial"),local("Helvetica Neue"),local("Liberation Sans"),local("DejaVu Sans");size-adjust:107.4%;ascent-override:90.2%;descent-override:22.48%;line-gap-override:0%}
  @layer sp_critical{
    html,body{margin:0;font-family:"Inter","Inter Fallback",system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;background:#F8FAFC;color:#0F172A;overflow-x:clip}
    html.dark,html.dark body{background:#0B1120;color:#F1F5F9}
    *,::before,::after{box-sizing:border-box}
    #app-shell{min-height:100vh;display:flex;flex-direction:column}
    .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
    .hidden{display:none}
    #sp-header-spacer,#sp-ssr-header-spacer{height:56px;width:100%;flex-shrink:0;background:#eaf1ff;border-bottom:1px solid rgba(224,231,255,.9)}
    html.dark #sp-header-spacer,html.dark #sp-ssr-header-spacer{background:#0B1120;border-bottom-color:#1e293b}
    #site-header-slot header{position:fixed;top:0;left:0;right:0;z-index:40;width:100%;max-width:100%;background:rgba(234,241,255,.95);border-bottom:1px solid rgba(224,231,255,.9)}
    html.dark #site-header-slot header{background:rgba(11,17,32,.95);border-bottom-color:#1e293b}
    #site-header-slot header>div:first-child{width:100%;max-width:1440px;margin:0 auto;padding:0 .625rem;height:56px;display:flex;align-items:center;justify-content:space-between;gap:.375rem}
    #site-header-slot header>div:first-child>div{display:flex;align-items:center;gap:.25rem;min-width:0}
    #site-header-slot header a{text-decoration:none}
    #site-header-slot header a.whitespace-nowrap{display:flex;align-items:center;gap:.375rem;white-space:nowrap;min-width:0}
    #site-header-slot header svg{flex-shrink:0;width:1rem;height:1rem}
    #site-header-slot header #mobile-nav-btn svg{width:1.25rem;height:1.25rem}
    #site-header-slot header a.whitespace-nowrap svg{width:1.75rem;height:1.5rem}
    #site-header-slot header .text-\\[15px\\]{font-size:15px;font-weight:800;line-height:1}
    #site-header-slot header .text-\\[8\\.5px\\]{display:block;font-size:8.5px;font-weight:600;margin-top:2px;color:#1b1b3a}
    html.dark #site-header-slot header .text-\\[8\\.5px\\]{color:#cbd5e1}
    #mobile-nav-btn,#mobile-search-trigger,#theme-toggle-btn{background:transparent;border:0;padding:0;display:inline-flex;align-items:center;justify-content:center;width:2rem;height:2rem;border-radius:9999px;color:#0f0f4d;flex-shrink:0}
    html.dark #theme-toggle-btn{color:#fff}
    html.dark #mobile-nav-btn{background:rgba(221,214,254,.22);border:1px solid rgba(221,214,254,.3);border-radius:.5rem;color:#f5f3ff}
    #mobile-search-trigger{background:rgba(255,255,255,.9);border:1px solid #e0e7ff}
    #site-header-slot header a[href="#/login"],#site-header-slot header a[href="#/signup"]{display:inline-flex;align-items:center;justify-content:center;min-height:34px;padding:.375rem .625rem;border-radius:9999px;font-size:11px;font-weight:600;white-space:nowrap}
    #site-header-slot header a[href="#/login"]{background:#5a1fd8;color:#fff}
    #site-header-slot header a[href="#/signup"]{background:#fff;color:#0f0f4d;border:1px solid #5a1fd8}
    #site-header-slot header nav a{display:inline-flex;align-items:center;gap:.25rem;padding:.375rem .625rem;min-height:38px;border-radius:9999px;font-size:12.5px;font-weight:500;white-space:nowrap;color:#1b1b3a}
    html.dark #site-header-slot header nav a{color:#e2e8f0}
    #site-header-slot header nav a[aria-current="page"]{background:#5a1fd8;color:#fff;font-weight:600}
    #header-search-form{align-items:center;background:#fff;border:1px solid #e0e7ff;border-radius:9999px;height:40px;width:11rem;padding:0 .5rem 0 .875rem}
    #header-search-form input{flex:1;min-width:0;border:0;background:transparent;font-size:.75rem;outline:none}
    #header-search-form button{border:0;background:transparent;display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px}
    #mobile-bottom-nav-slot nav{position:fixed;bottom:0;left:0;right:0;z-index:40;height:56px;background:rgba(255,255,255,.95);border-top:1px solid #e0e7ff;display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
    html.dark #mobile-bottom-nav-slot nav{background:rgba(11,17,32,.95);border-top-color:#1e293b}
    #mobile-bottom-nav-slot nav a{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:11px;font-weight:600;text-decoration:none;color:#475569}
    #mobile-bottom-nav-slot nav svg{width:20px;height:20px;flex-shrink:0}
    #page-root{width:100%;min-width:0;flex:1 1 0%;min-height:calc(100dvh - 3.5rem)}
    #theme-toggle-btn.hidden,#site-header-slot nav.hidden,#header-search-form.hidden{display:none}
    @media(min-width:640px){#sp-header-spacer,#sp-ssr-header-spacer{height:68px}#site-header-slot header>div:first-child{padding:0 1.25rem;height:68px;gap:.75rem}#site-header-slot header>div:first-child>div{gap:.5rem}#site-header-slot header a.whitespace-nowrap svg{width:2.5rem;height:2rem}#site-header-slot header .text-\\[15px\\]{font-size:22px}#site-header-slot header .text-\\[8\\.5px\\]{font-size:10.5px}#site-header-slot header a[href="#/login"]{min-height:38px;padding:.375rem .875rem;font-size:.75rem}#site-header-slot header a[href="#/signup"]{min-height:38px;padding:.375rem 1rem;font-size:.75rem}#theme-toggle-btn.sm\\:flex{display:inline-flex;width:38px;height:38px}#mobile-search-trigger{width:36px;height:36px}.sm\\:inline{display:inline}.sm\\:hidden{display:none}#page-root{min-height:calc(100dvh - 68px)}}
    @media(min-width:768px){#mobile-bottom-nav-slot nav.md\\:hidden,.md\\:hidden{display:none}}
    @media(min-width:1024px){#site-header-slot header>div:first-child{padding:0 1.5rem}#site-header-slot header>div:first-child>div:first-child{flex-shrink:0}#site-header-slot header a.whitespace-nowrap svg{width:2.25rem;height:1.75rem}#site-header-slot header .text-\\[15px\\]{font-size:19px}#site-header-slot header .text-\\[8\\.5px\\]{font-size:9.5px}#site-header-slot header a[href="#/login"]{background:#fff;color:#5a1fd8;border:1px solid #5a1fd8}#site-header-slot header a[href="#/signup"]{background:#5a1fd8;color:#fff;border-color:transparent}#site-header-slot nav.lg\\:flex,.lg\\:flex{display:flex}#mobile-nav-btn.lg\\:hidden,.lg\\:hidden{display:none}}
    @media(min-width:1280px){#site-header-slot header>div:first-child{padding:0 2rem;gap:1rem}#site-header-slot header a.whitespace-nowrap svg{width:2.5rem;height:2rem}#site-header-slot header .text-\\[15px\\]{font-size:21px}#site-header-slot header .text-\\[8\\.5px\\]{font-size:10.5px}#header-search-form.xl\\:flex,.xl\\:flex{display:flex}#mobile-search-trigger.xl\\:hidden,.xl\\:hidden{display:none}}
    @media(min-width:1536px){#site-header-slot header a.whitespace-nowrap svg{width:2.75rem;height:2.25rem}#site-header-slot header .text-\\[15px\\]{font-size:23px}#site-header-slot header nav a{padding:.375rem .875rem;min-height:40px;font-size:13px}#header-search-form{height:44px;width:14rem;padding:0 .75rem 0 1rem}}
  }
`;

const CONTENT_CRITICAL_CSS = `
  ${BASE_CRITICAL_CSS}
  @layer sp_critical{
    #sp-ssr-content-article{max-width:64rem;margin:0 auto;padding:2rem 1rem}
    @media(min-width:640px){#sp-ssr-content-article{padding:2rem 1.5rem}}
    @media(min-width:1024px){#sp-ssr-content-article{padding:2rem 2rem}}
    #sp-ssr-content-article .sp-ssr-card{background:#fff;border:1px solid #e2e8f0;border-radius:1rem;padding:1.5rem;box-shadow:0 1px 2px rgba(15,23,42,.05)}
    @media(min-width:640px){#sp-ssr-content-article .sp-ssr-card{padding:2rem}}
    html.dark #sp-ssr-content-article .sp-ssr-card{background:#111A2E;border-color:#1e293b}
    #sp-ssr-content-article .sp-ssr-cover{position:relative;width:100%;aspect-ratio:16/8;max-height:24rem;border-radius:.75rem;overflow:hidden;background:#f1f5f9;margin-bottom:1.25rem}
    @media(min-width:640px){#sp-ssr-content-article .sp-ssr-cover{aspect-ratio:16/7}}
    html.dark #sp-ssr-content-article .sp-ssr-cover{background:#1e293b}
    #sp-ssr-content-article .sp-ssr-cover img{width:100%;height:100%;object-fit:cover;display:block}
    #sp-ssr-content-article h1{margin:0 0 .75rem;font-size:1.5rem;line-height:1.25;font-weight:700;color:#0f172a}
    @media(min-width:640px){#sp-ssr-content-article h1{font-size:1.875rem}}
    html.dark #sp-ssr-content-article h1{color:#fff}
    #sp-content-skeleton{max-width:80rem;margin:0 auto;padding:1.5rem 1rem}
    @media(min-width:640px){#sp-content-skeleton{padding:2.5rem 1.5rem}}
    @media(min-width:1024px){#sp-content-skeleton{padding:2.5rem 2rem}}
    #sp-content-skeleton .sp-sk-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:1.5rem;align-items:start}
    @media(min-width:1024px){#sp-content-skeleton .sp-sk-grid{grid-template-columns:repeat(12,minmax(0,1fr));gap:2.5rem}#sp-content-skeleton .sp-sk-main{grid-column:span 8 / span 8}#sp-content-skeleton .sp-sk-side{grid-column:span 4 / span 4}}
    #sp-content-skeleton .sp-sk-card{background:#fff;border:1px solid #e2e8f0;border-radius:.75rem;overflow:hidden}
    html.dark #sp-content-skeleton .sp-sk-card{background:#111A2E;border-color:#1e293b}
    #sp-content-skeleton .sp-sk-cover{width:100%;aspect-ratio:16/8;background:#e2e8f0}
    @media(min-width:640px){#sp-content-skeleton .sp-sk-cover{aspect-ratio:16/7}}
    html.dark #sp-content-skeleton .sp-sk-cover{background:#1e293b}
  }
`;

const HOME_CRITICAL_CSS = `
  ${BASE_CRITICAL_CSS}
  @layer sp_critical{
  :is(#sp-ssr-boot,#sp-home-root) svg{flex-shrink:0}
  :is(#sp-ssr-boot,#sp-home-root) svg.w-3\\.5{width:.875rem;height:.875rem}
  :is(#sp-ssr-boot,#sp-home-root) svg.w-4{width:1rem;height:1rem}
  :is(#sp-ssr-boot,#sp-home-root) svg.w-5{width:1.25rem;height:1.25rem}
  :is(#sp-ssr-boot,#sp-home-root) svg.w-6{width:1.5rem;height:1.5rem}
  :is(#sp-ssr-boot,#sp-home-root) svg.w-44{width:11rem;height:.625rem}
  :is(#sp-ssr-boot,#sp-home-root) .bg-gradient-to-b{background:linear-gradient(to bottom,#dceaff,#eef4ff,#f4f7ff);padding:.5rem 0 1.75rem}
  html.dark :is(#sp-ssr-boot,#sp-home-root) .bg-gradient-to-b{background:linear-gradient(to bottom,#0b152b,#0e182e,#0B1120)}
  :is(#sp-ssr-boot,#sp-home-root) :where(.max-w-\\[1440px\\]){max-width:1440px;margin:0 auto;padding:0 .75rem}
  :is(#sp-ssr-boot,#sp-home-root) .space-y-3\\.5{display:flex;flex-direction:column;gap:.875rem}
  :is(#sp-ssr-boot,#sp-home-root) section.relative{position:relative;border-radius:1rem;overflow:hidden;border:1px solid rgba(199,210,254,.75);background:linear-gradient(to bottom right,#e2eeff,#d7e8ff,#c7e0ff)}
  html.dark :is(#sp-ssr-boot,#sp-home-root) section.relative{border-color:#1e293b;background:linear-gradient(to bottom right,#0e1933,#111e3d,#0b152b)}
  :is(#sp-ssr-boot,#sp-home-root) section.relative img{position:absolute;right:0;top:0;height:230px;width:72%;object-fit:cover;pointer-events:none}
  :is(#sp-ssr-boot,#sp-home-root) section.relative .inset-0{position:absolute;inset:0;pointer-events:none}
  :is(#sp-ssr-boot,#sp-home-root) section.relative .inset-x-0.bottom-0{position:absolute;left:0;right:0;bottom:0;height:8rem;pointer-events:none}
  :is(#sp-ssr-boot,#sp-home-root) .relative.z-10{position:relative;z-index:10;padding:1rem .875rem 1.25rem}
  :is(#sp-ssr-boot,#sp-home-root) .relative.z-10>.inline-flex{display:inline-flex;align-items:center;gap:.375rem;font-size:11px;line-height:1.4;font-weight:700;color:#14143c;background:rgba(255,255,255,.95);border:1px solid #e0e7ff;border-radius:9999px;padding:.25rem .75rem;margin-bottom:.625rem}
  :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\]{max-width:58%}
  :is(#sp-ssr-boot,#sp-home-root) h1{margin:0;font-weight:800;letter-spacing:-.015em;color:#0f0f4d;font-size:1.75rem;line-height:1.06}
  html.dark :is(#sp-ssr-boot,#sp-home-root) h1{color:#fff}
  :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(1){margin:.25rem 0 0;font-size:15px;font-weight:700;line-height:1.375;color:#14143c}
  :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(2){margin:.375rem 0 0;font-size:11.5px;line-height:1.375;max-width:32rem;color:#2b2b4a}
  html.dark :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(1){color:#f1f5f9}
  html.dark :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(2){color:#cbd5e1}
  :is(#sp-ssr-boot,#sp-home-root) #hero-search-form{display:flex;align-items:center;background:#fff;border:1px solid rgba(199,210,254,.8);border-radius:9999px;padding:.25rem;margin-top:1rem;width:100%}
  html.dark :is(#sp-ssr-boot,#sp-home-root) #hero-search-form{background:#0B1120;border-color:#334155}
  :is(#sp-ssr-boot,#sp-home-root) #hero-search-form input{flex:1;min-width:0;border:0;background:transparent;padding:.375rem .625rem;font-size:.75rem;color:#1e293b;outline:none}
  html.dark :is(#sp-ssr-boot,#sp-home-root) #hero-search-form input{color:#f1f5f9}
  :is(#sp-ssr-boot,#sp-home-root) #hero-search-form button{min-height:40px;padding:.375rem 1rem;border:0;border-radius:9999px;background:linear-gradient(to right,#5a1fd8,#7429e8);color:#fff;font-weight:700;font-size:.75rem;white-space:nowrap;flex-shrink:0}
  :is(#sp-ssr-boot,#sp-home-root) .grid.max-w-md{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.625rem;margin-top:.75rem;max-width:28rem}
  :is(#sp-ssr-boot,#sp-home-root) .grid.max-w-md a{display:inline-flex;align-items:center;justify-content:center;gap:.375rem;min-height:40px;padding:.5rem .75rem;border-radius:9999px;font-size:.75rem;font-weight:700;text-decoration:none;white-space:nowrap}
  :is(#sp-ssr-boot,#sp-home-root) #home-hero-upload-btn{background:linear-gradient(to right,#5a1fd8,#7429e8);color:#fff}
  :is(#sp-ssr-boot,#sp-home-root) .grid.max-w-md a[href="/explore"],:is(#sp-ssr-boot,#sp-home-root) .grid.max-w-md a[href="#/explore"]{background:rgba(255,255,255,.95);color:#0f0f4d;border:1px solid rgba(90,31,216,.55)}
  :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"] .grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:.625rem}
  :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"] a{display:flex;align-items:center;gap:.625rem;padding:.625rem;border-radius:1rem;text-decoration:none;border:1px solid #dbeafe;background:#eef5ff;color:#14143c}
  html.dark :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"] a{background:rgba(15,23,42,.6);border-color:#1e293b;color:#f1f5f9}
  :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"] .w-9{width:2.25rem;height:2.25rem;border-radius:.75rem;display:flex;align-items:center;justify-content:center;flex-shrink:0}
  :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"] .w-6{width:1.5rem;height:1.5rem;border-radius:9999px;display:flex;align-items:center;justify-content:center;flex-shrink:0}
  :is(#sp-ssr-boot,#sp-home-root) section.lg\\:grid{background:rgba(255,255,255,.95);border-radius:1rem;border:1px solid rgba(224,231,255,.9);overflow:hidden}
  html.dark :is(#sp-ssr-boot,#sp-home-root) section.lg\\:grid{background:#111A2E;border-color:#1e293b}
  :is(#sp-ssr-boot,#sp-home-root) section.lg\\:grid .grid-cols-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
  :is(#sp-ssr-boot,#sp-home-root) section.lg\\:grid .grid-cols-3>div{padding:.75rem .625rem;display:flex;align-items:center;gap:.5rem}
  :is(#sp-ssr-boot,#sp-home-root) section.lg\\:grid .w-8{width:2rem;height:2rem;border-radius:.5rem;display:flex;align-items:center;justify-content:center;flex-shrink:0}
  :is(#sp-ssr-boot,#sp-home-root) section.grid.lg\\:grid-cols-12{display:grid;grid-template-columns:repeat(1,minmax(0,1fr));gap:1rem}
  :is(#sp-ssr-boot,#sp-home-root) .flex.items-center.justify-between{display:flex;align-items:center;justify-content:space-between;gap:1rem}
  #home-trending-slot{display:flex;gap:.75rem;overflow-x:auto}
  #home-trending-slot>*{flex-shrink:0;width:195px;border-radius:1rem;overflow:hidden;border:1px solid rgba(224,231,255,.9);background:#fff;display:flex;flex-direction:column}
  html.dark #home-trending-slot>*{background:#0D1629;border-color:#1e293b}
  #home-trending-slot .aspect-\\[16\\/10\\]{aspect-ratio:16/10;width:100%;display:block;position:relative;overflow:hidden;background:rgba(226,232,240,.75)}
  #home-trending-slot .aspect-\\[16\\/10\\] img{width:100%;height:100%;object-fit:cover;display:block}
  html.dark #home-trending-slot .aspect-\\[16\\/10\\]{background:#1e293b}
  #home-categories-slot{list-style:none;margin:0;padding:0}
  #home-categories-slot li{display:flex;align-items:center;justify-content:space-between;min-height:38px;padding:0}
  #home-categories-slot li>a{width:100%}
  #home-latest-feed-slot{min-height:430px}
  @media(min-width:640px){
    :is(#sp-ssr-boot,#sp-home-root) .bg-gradient-to-b{padding:1rem 0 2.5rem}
    :is(#sp-ssr-boot,#sp-home-root) :where(.max-w-\\[1440px\\]){padding:0 1.25rem}
    :is(#sp-ssr-boot,#sp-home-root) .space-y-3\\.5{gap:1.25rem}
    :is(#sp-ssr-boot,#sp-home-root) section.relative img{height:285px;width:68%}
    :is(#sp-ssr-boot,#sp-home-root) .relative.z-10{padding:2rem 1.75rem}
    :is(#sp-ssr-boot,#sp-home-root) .relative.z-10>.inline-flex{font-size:.75rem;margin-bottom:1rem}
    :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\]{max-width:56%}
    :is(#sp-ssr-boot,#sp-home-root) h1{font-size:2.25rem}
    :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(1){font-size:1.25rem;margin-top:.375rem}
    :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(2){font-size:.875rem;line-height:1.625;margin-top:.625rem}
    :is(#sp-ssr-boot,#sp-home-root) #hero-search-form{margin-top:1.5rem}
    :is(#sp-ssr-boot,#sp-home-root) #hero-search-form button{min-height:44px;padding:.5rem 1.75rem;font-size:.875rem}
    :is(#sp-ssr-boot,#sp-home-root) .grid.max-w-md{display:flex;flex-wrap:wrap;gap:.875rem;margin-top:1rem;max-width:none}
    :is(#sp-ssr-boot,#sp-home-root) .grid.max-w-md a{min-height:44px;padding:.5rem 1.5rem;font-size:.875rem}
    #home-trending-slot>*{width:225px}
  }
  @media(min-width:1024px){
    :is(#sp-ssr-boot,#sp-home-root) .bg-gradient-to-b{padding:1.25rem 0 2.5rem}
    :is(#sp-ssr-boot,#sp-home-root) :where(.max-w-\\[1440px\\]){padding:0 2rem}
    :is(#sp-ssr-boot,#sp-home-root) section.relative{border-radius:1.5rem}
    :is(#sp-ssr-boot,#sp-home-root) section.relative img{height:100%;width:100%}
    :is(#sp-ssr-boot,#sp-home-root) .relative.z-10{padding:2.75rem 3rem}
    :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\]{max-width:55%}
    :is(#sp-ssr-boot,#sp-home-root) h1{font-size:3.4rem}
    :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(1){font-size:1.75rem}
    :is(#sp-ssr-boot,#sp-home-root) .max-w-\\[58\\%\\] p:nth-of-type(2){font-size:15px}
    :is(#sp-ssr-boot,#sp-home-root) #hero-search-form{max-width:540px}
    :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"]{background:#fff;border-radius:1rem;padding:.75rem;border:1px solid rgba(224,231,255,.9)}
    html.dark :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"]{background:#111A2E;border-color:#1e293b}
    :is(#sp-ssr-boot,#sp-home-root) section[aria-label="Quick Categories"] .grid{grid-template-columns:repeat(6,minmax(0,1fr));gap:.75rem}
    :is(#sp-ssr-boot,#sp-home-root) section.lg\\:grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr))}
    :is(#sp-ssr-boot,#sp-home-root) .lg\\:col-span-7{grid-column:span 7 / span 7;grid-template-columns:repeat(4,minmax(0,1fr))}
    :is(#sp-ssr-boot,#sp-home-root) .lg\\:col-span-5{grid-column:span 5 / span 5;display:flex;background:linear-gradient(to right,#2863eb,#4a36dc,#6320df);color:#fff;padding:.875rem 1.25rem;align-items:center;justify-content:space-between;gap:1rem;border-top-left-radius:9999px;border-bottom-left-radius:9999px}
    :is(#sp-ssr-boot,#sp-home-root) section.grid.lg\\:grid-cols-12{grid-template-columns:repeat(12,minmax(0,1fr));gap:1.25rem}
    :is(#sp-ssr-boot,#sp-home-root) .lg\\:col-span-8{grid-column:span 8 / span 8;background:#fff;border-radius:1rem;border:1px solid rgba(224,231,255,.9);padding:1.25rem}
    html.dark :is(#sp-ssr-boot,#sp-home-root) .lg\\:col-span-8{background:#111A2E;border-color:#1e293b}
    :is(#sp-ssr-boot,#sp-home-root) .lg\\:col-span-4{grid-column:span 4 / span 4;background:#fff;border-radius:1rem;border:1px solid rgba(224,231,255,.9);padding:1.25rem}
    html.dark :is(#sp-ssr-boot,#sp-home-root) .lg\\:col-span-4{background:#111A2E;border-color:#1e293b}
    #home-trending-slot{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.875rem;overflow:visible}
    #home-trending-slot>*{width:auto}
  }
  @media(min-width:1280px){
    :is(#sp-ssr-boot,#sp-home-root) .xl\\:col-span-9{grid-column:span 9 / span 9}
    :is(#sp-ssr-boot,#sp-home-root) .xl\\:col-span-3{grid-column:span 3 / span 3}
  }
  }
`;

const EXPLORE_CRITICAL_CSS = `
  ${BASE_CRITICAL_CSS}
  @layer sp_critical{
  #sp-ssr-explore-boot{max-width:80rem;margin:0 auto;padding:.25rem .875rem 1.5rem}
  #sp-ssr-explore-boot svg{width:1.25rem;height:1.25rem;flex-shrink:0}
  @media(min-width:640px){#sp-ssr-explore-boot{padding:.5rem 1.5rem 2rem}}
  @media(min-width:1024px){#sp-ssr-explore-boot{padding:.5rem 2rem 2rem}}
  #sp-ssr-explore-boot .sp-ex-bar{display:flex;align-items:center;gap:.5rem;padding:.625rem 0;margin-bottom:1rem;border-bottom:1px solid rgba(226,232,240,.8)}
  html.dark #sp-ssr-explore-boot .sp-ex-bar{border-bottom-color:rgba(30,41,59,.8)}
  #sp-ssr-explore-boot .sp-ex-pill{flex:1;min-width:0;height:44px;display:flex;align-items:center;padding:0 1rem;border-radius:9999px;border:1px solid #cbd5e1;background:#fff}
  html.dark #sp-ssr-explore-boot .sp-ex-pill{border-color:#334155;background:#111A2E}
  #sp-ssr-explore-boot .sp-ex-btn{width:44px;height:44px;border-radius:9999px;display:flex;align-items:center;justify-content:center;color:#334155;flex-shrink:0}
  html.dark #sp-ssr-explore-boot .sp-ex-btn{color:#e2e8f0}
  #sp-ssr-explore-boot .sp-ex-head{margin-bottom:.75rem}
  #sp-ssr-explore-boot .sp-ex-h1{margin:0;font-size:1.25rem;line-height:1.75rem;font-weight:600;color:#0f172a}
  @media(min-width:640px){#sp-ssr-explore-boot .sp-ex-h1{font-size:1.5rem;line-height:2rem}}
  html.dark #sp-ssr-explore-boot .sp-ex-h1{color:#fff}
  #sp-ssr-explore-boot .sp-ex-sub{margin:.125rem 0 0;font-size:.75rem;line-height:1.15rem;color:#475569}
  @media(min-width:640px){#sp-ssr-explore-boot .sp-ex-sub{font-size:.875rem;line-height:1.25rem}}
  html.dark #sp-ssr-explore-boot .sp-ex-sub{color:#94a3b8}
  #sp-ssr-explore-boot .sp-ex-meta{min-height:1.25rem;font-size:.75rem;line-height:1.25rem;color:#475569;margin-bottom:1rem}
  html.dark #sp-ssr-explore-boot .sp-ex-meta{color:#94a3b8}
  #sp-ssr-explore-boot .sp-ex-grid{display:grid;grid-template-columns:repeat(1,minmax(0,1fr));gap:1.5rem}
  @media(min-width:640px){#sp-ssr-explore-boot .sp-ex-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
  @media(min-width:1024px){#sp-ssr-explore-boot .sp-ex-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
  #sp-ssr-explore-boot .sp-ex-card{background:#fff;border:1px solid #e2e8f0;border-radius:.75rem;overflow:hidden;display:flex;flex-direction:column}
  html.dark #sp-ssr-explore-boot .sp-ex-card{background:#111A2E;border-color:#1e293b}
  #sp-ssr-explore-boot .sp-ex-media{width:100%;aspect-ratio:4/3;background:rgba(226,232,240,.8)}
  #sp-ssr-explore-boot .sp-ex-media-video{aspect-ratio:16/9}
  html.dark #sp-ssr-explore-boot .sp-ex-media{background:#1e293b}
  #sp-ssr-explore-boot .sp-ex-body{padding:1.25rem;display:flex;flex-direction:column;gap:.75rem}
  #sp-ssr-explore-boot .sp-ex-line{height:.75rem;border-radius:.25rem;background:#e2e8f0}
  html.dark #sp-ssr-explore-boot .sp-ex-line{background:#1e293b}
  }
`;

interface ExploreSsrCard {
  id: number;
  title: string;
  slug: string;
  shortDescription: string;
  coverImageUrl: string | null;
  contentType: string;
  language: string;
  isFree: boolean;
  priceInr: string;
  creatorId: number;
  creatorName: string;
  categoryName: string | null;
}

const EXPLORE_SSR_HEADINGS: Record<string, { title: string; subtitle: string; types?: string[]; isVideo?: boolean }> = {
  '/explore': {
    title: 'Explore Educational Catalog',
    subtitle: 'Smart educational search across notes, PDFs, articles, e-books, research papers, video lectures, poems, and stories.',
  },
  '/notes': {
    title: 'Educational Notes',
    subtitle: 'Annotated lecture notes, exam revision booklets, and chapter summaries.',
    types: ['Notes', 'Educational Notes', 'Study Material'],
  },
  '/study-materials': {
    title: 'Study Materials',
    subtitle: 'Notes, PDF documents, e-books, tutorials, and research papers.',
    types: [
      'Notes',
      'Educational Notes',
      'Study Material',
      'PDF / Documents',
      'PDF Document',
      'E-books',
      'E-book',
      'Online Tutorials',
      'Online Course',
      'Tutorial',
      'Research Papers',
      'Research Paper',
    ],
  },
  '/pdf-library': {
    title: 'PDF Document Library',
    subtitle: 'Downloadable monographs, solved question sets, and academic handbooks.',
    types: ['PDF / Documents', 'PDF Document'],
  },
  '/articles': {
    title: 'Articles & Essays',
    subtitle: 'Deep-dive explanatory articles and scholarly commentary.',
    types: ['Articles', 'Article'],
  },
  '/videos': {
    title: 'Video Lectures & Recorded Classes',
    subtitle: 'Recorded courses, conceptual walkthroughs, and tutorial sessions.',
    types: ['Video Lectures', 'Video Lecture', 'YouTube Video', 'YouTube Playlist', 'Recorded Class'],
    isVideo: true,
  },
  '/poems-stories': {
    title: 'Poems & Short Stories',
    subtitle: 'Original verse anthologies, short fiction, and literary craft essays.',
    types: ['Poems', 'Poem', 'Stories', 'Story'],
  },
};

function renderExploreSsrBootHtml(normPath: string, items: ExploreSsrCard[] = []): string {
  const h = EXPLORE_SSR_HEADINGS[normPath] || EXPLORE_SSR_HEADINGS['/explore'];
  const mediaCls = h.isVideo
    ? 'sp-ex-media sp-ex-media-video aspect-video w-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden'
    : 'sp-ex-media aspect-[4/3] w-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden';

  const cards = items.length > 0
    ? items
        .map((item) => {
          const itemHref = `/content/${encodeURIComponent(item.slug)}`;
          const priceLabel = item.isFree ? 'Free' : `INR ${Number(item.priceInr || 0)}`;
          const desc = String(item.shortDescription || '').replace(/\s+/g, ' ').trim().slice(0, 180);
          return `<article class="sp-ex-card bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden flex flex-col">
            <a href="${escapeHtmlAttr(itemHref)}" class="block ${mediaCls}">
              ${
                item.coverImageUrl
                  ? `<img src="${escapeHtmlAttr(item.coverImageUrl)}" alt="${escapeHtmlAttr(item.title)}" class="w-full h-full object-cover" loading="lazy" />`
                  : `<div class="w-full h-full flex items-center justify-center text-xs font-semibold text-slate-600 dark:text-slate-300 px-4 text-center">${escapeHtmlText(item.contentType)}</div>`
              }
            </a>
            <div class="sp-ex-body p-5 flex-1 flex flex-col justify-between gap-3">
              <div>
                <div class="text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">${escapeHtmlText([item.contentType, item.categoryName, item.language].filter(Boolean).join(' · '))}</div>
                <h2 class="font-display text-base font-semibold text-slate-900 dark:text-white leading-snug mb-1.5">
                  <a href="${escapeHtmlAttr(itemHref)}" class="hover:underline">${escapeHtmlText(item.title)}</a>
                </h2>
                <p class="text-xs text-slate-600 dark:text-slate-400 line-clamp-2">${escapeHtmlText(desc)}</p>
              </div>
              <div class="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs">
                <a href="/creator-profile/${item.creatorId}" class="text-slate-700 dark:text-slate-300 hover:underline truncate">${escapeHtmlText(item.creatorName)}</a>
                <span class="font-semibold text-slate-900 dark:text-white shrink-0">${escapeHtmlText(priceLabel)}</span>
              </div>
            </div>
          </article>`;
        })
        .join('')
    : `<div class="col-span-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#111A2E] p-8 text-center">
        <p class="text-sm text-slate-600 dark:text-slate-400 mb-4">Browse all verified study resources in our educational library.</p>
        <div class="flex flex-wrap items-center justify-center gap-3 text-xs font-semibold">
          <a href="/explore" class="px-4 py-2 rounded-lg bg-[#0F2547] text-white">Explore Catalog</a>
          <a href="/categories" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">Browse Categories</a>
          <a href="/" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">Return to Home</a>
        </div>
      </div>`;

  const metaText =
    items.length > 0
      ? `Showing ${items.length} published ${items.length === 1 ? 'publication' : 'publications'}`
      : 'Educational publications directory';

  return `<div id="sp-ssr-explore-boot" class="max-w-7xl mx-auto px-3.5 sm:px-6 lg:px-8 pb-6 sm:pb-8 pt-1 sm:pt-2">
    <div class="sp-ex-bar py-2.5 mb-4 sm:mb-5 border-b border-slate-200/80 dark:border-slate-800/80 flex items-center gap-2">
      <a href="/" class="sp-ex-btn w-11 h-11 rounded-full shrink-0 text-xs font-semibold" aria-label="Home">Home</a>
      <div class="sp-ex-pill flex-1 h-11 rounded-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E] px-4 flex items-center text-sm text-slate-500 dark:text-slate-400">Search notes, lectures, chapters, topics...</div>
      <a href="/categories" class="sp-ex-btn w-11 h-11 rounded-full shrink-0 text-xs font-semibold" aria-label="Categories">All</a>
    </div>
    <div class="sp-ex-head mb-3">
      <h1 class="sp-ex-h1 font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">${escapeHtmlText(h.title)}</h1>
      <p class="sp-ex-sub text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-0.5">${escapeHtmlText(h.subtitle)}</p>
    </div>
    <div class="sp-ex-meta min-h-[1.25rem] text-xs text-slate-600 dark:text-slate-400 mb-4">${escapeHtmlText(metaText)}</div>
    <div class="sp-ex-grid grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">${cards}</div>
  </div>`;
}

function renderNotFoundSsrHtml(heading: string, message: string): string {
  return `<section class="max-w-3xl mx-auto px-4 sm:px-6 py-14 sm:py-20 text-center">
    <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-10 shadow-sm">
      <h1 class="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white mb-3">${escapeHtmlText(heading)}</h1>
      <p class="text-sm sm:text-base text-slate-600 dark:text-slate-400 max-w-xl mx-auto mb-6">${escapeHtmlText(message)}</p>
      <nav aria-label="Recovery links" class="flex flex-wrap items-center justify-center gap-3">
        <a href="/" class="inline-flex items-center justify-center min-h-[42px] px-5 py-2.5 rounded-lg bg-[#0F2547] text-white text-sm font-semibold">Return to Home</a>
        <a href="/explore" class="inline-flex items-center justify-center min-h-[42px] px-5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-semibold text-slate-800 dark:text-slate-200">Browse Catalog</a>
        <a href="/categories" class="inline-flex items-center justify-center min-h-[42px] px-5 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-semibold text-slate-800 dark:text-slate-200">View Categories</a>
      </nav>
    </div>
  </section>`;
}

function renderStaticPageSsrHtml(normPath: string, title: string, description: string): string {
  const headings: Record<string, string> = {
    '/about': 'About ScholarPress',
    '/contact': 'Contact ScholarPress Editorial Desk',
    '/privacy': 'Privacy Policy',
    '/terms': 'Terms & Creator Agreement',
    '/copyright': 'Copyright, DMCA & Refund Policy',
  };
  const h1 = headings[normPath] || title;
  return `<article class="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-10">
    <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-8 shadow-sm">
      <nav aria-label="Breadcrumb" class="text-xs text-slate-600 dark:text-slate-400 mb-3">
        <a href="/" class="hover:underline">Home</a> / <span>${escapeHtmlText(h1)}</span>
      </nav>
      <h1 class="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white mb-3">${escapeHtmlText(h1)}</h1>
      <p class="text-sm sm:text-base text-slate-700 dark:text-slate-300 leading-relaxed mb-6">${escapeHtmlText(description)}</p>
      <div class="flex flex-wrap gap-3 text-xs font-semibold">
        <a href="/explore" class="px-4 py-2 rounded-lg bg-[#0F2547] text-white">Explore Study Library</a>
        <a href="/categories" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">Browse Categories</a>
        <a href="/" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">Return to Home</a>
      </div>
    </div>
  </article>`;
}

const LOGIN_CRITICAL_CSS = `
  @layer sp_critical{
    html,body{margin:0;font-family:"Inter",system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;background:#F8FAFC;color:#0F172A;overflow-x:clip}
    html.dark,html.dark body{background:#0B1120;color:#F1F5F9}
    #app-shell{min-height:100vh;display:flex;flex-direction:column}
    #page-root{width:100%;min-width:0;flex:1 1 0%}
    #sp-ssr-header-spacer{height:56px;width:100%;background:#eaf1ff;border-bottom:1px solid rgba(224,231,255,.9)}
    @media(min-width:640px){#sp-ssr-header-spacer{height:68px}}
    html.dark #sp-ssr-header-spacer{background:#0B1120;border-bottom-color:#1e293b}
    #sp-ssr-login-boot :where(.sp-l-wrap){max-width:28rem;margin:0 auto;padding:2rem 1rem}
    @media(min-width:640px){#sp-ssr-login-boot :where(.sp-l-wrap){padding:3rem 1rem}}
    #sp-ssr-login-boot :where(.sp-l-card){background:#fff;border:1px solid #e2e8f0;border-radius:.75rem;padding:1.25rem;box-shadow:0 1px 2px rgba(15,23,42,.05)}
    @media(min-width:640px){#sp-ssr-login-boot :where(.sp-l-card){padding:2rem}}
    html.dark #sp-ssr-login-boot :where(.sp-l-card){background:#111A2E;border-color:#334155}
    #sp-ssr-login-boot :where(.sp-l-h1){font-size:1.5rem;line-height:2rem;font-weight:600;color:#0f172a;margin:0 0 .375rem;letter-spacing:-.015em}
    html.dark #sp-ssr-login-boot :where(.sp-l-h1){color:#fff}
    #sp-ssr-login-boot :where(.sp-l-sub){font-size:.875rem;line-height:1.25rem;color:#334155;margin:0 0 1.5rem}
    html.dark #sp-ssr-login-boot :where(.sp-l-sub){color:#cbd5e1}
    #sp-ssr-login-boot :where(.sp-l-btns){display:flex;flex-direction:column;gap:.625rem;margin-bottom:1.25rem}
    #sp-ssr-login-boot :where(.sp-l-sbtn){width:100%;min-height:44px;padding:.625rem 1rem;font-size:.875rem;font-weight:600;border-radius:.5rem;border:1px solid #cbd5e1;background:#fff;color:#0f172a;display:flex;align-items:center;justify-content:center;gap:.625rem;box-sizing:border-box}
    html.dark #sp-ssr-login-boot :where(.sp-l-sbtn){background:#0B1120;border-color:#475569;color:#fff}
    #sp-ssr-login-boot :where(.sp-l-div){display:flex;align-items:center;gap:.75rem;margin:1.25rem 0;font-size:.75rem;font-weight:500;color:#334155}
    html.dark #sp-ssr-login-boot :where(.sp-l-div){color:#cbd5e1}
    #sp-ssr-login-boot :where(.sp-l-div)::before,#sp-ssr-login-boot :where(.sp-l-div)::after{content:"";flex:1;height:1px;background:#e2e8f0}
    html.dark #sp-ssr-login-boot :where(.sp-l-div)::before,html.dark #sp-ssr-login-boot :where(.sp-l-div)::after{background:#334155}
    #sp-ssr-login-boot :where(.sp-l-field){margin-bottom:1rem}
    #sp-ssr-login-boot :where(.sp-l-lbl){display:block;font-size:.75rem;font-weight:600;color:#1e293b;margin-bottom:.375rem}
    html.dark #sp-ssr-login-boot :where(.sp-l-lbl){color:#e2e8f0}
    #sp-ssr-login-boot :where(.sp-l-inp){width:100%;min-height:44px;padding:.625rem .875rem;font-size:.875rem;border-radius:.5rem;border:1px solid #cbd5e1;background:#f8fafc;color:#0f172a;box-sizing:border-box}
    html.dark #sp-ssr-login-boot :where(.sp-l-inp){background:#0B1120;border-color:#475569;color:#f1f5f9}
    #sp-ssr-login-boot :where(.sp-l-subbtn){width:100%;min-height:44px;padding:.625rem 1rem;font-size:.875rem;font-weight:600;border-radius:.5rem;border:0;background:#0F2547;color:#fff}
    html.dark #sp-ssr-login-boot :where(.sp-l-subbtn){background:#38bdf8;color:#020617}
    #sp-ssr-login-boot :where(.sp-l-foot){font-size:.75rem;color:#334155;margin-top:1.5rem;text-align:center}
    html.dark #sp-ssr-login-boot :where(.sp-l-foot){color:#cbd5e1}
  }
`;

const LOGIN_SSR_BOOT_HTML = `<div id="sp-ssr-login-boot">
  <section aria-labelledby="login-page-heading" class="sp-l-wrap max-w-md mx-auto px-4 py-8 sm:py-12">
    <div class="sp-l-card bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-700 rounded-xl p-5 sm:p-8 shadow-sm">
      <h1 id="login-page-heading" class="sp-l-h1 font-display text-2xl font-semibold text-slate-900 dark:text-white mb-1.5">Sign in to ScholarPress</h1>
      <p class="sp-l-sub text-sm text-slate-700 dark:text-slate-300 mb-6">Access your library, profile, creator studio, and payouts.</p>
      <div class="sp-l-btns space-y-2.5 mb-5" role="group" aria-label="Quick sign-in options">
        <button type="button" disabled class="sp-l-sbtn w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#0B1120] text-slate-900 dark:text-white flex items-center justify-center gap-2.5 whitespace-nowrap">Continue with Google</button>
        <button type="button" disabled class="sp-l-sbtn w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#0B1120] text-slate-900 dark:text-white flex items-center justify-center gap-2.5 whitespace-nowrap">Continue with Facebook</button>
        <button type="button" disabled class="sp-l-sbtn w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-[#0B1120] text-slate-900 dark:text-white flex items-center justify-center gap-2.5 whitespace-nowrap">Continue with Twitter</button>
      </div>
      <div class="sp-l-div relative my-5" aria-hidden="true"><span>or continue with email</span></div>
      <form class="space-y-4" action="#/login">
        <div class="sp-l-field">
          <label for="ssr-login-identifier" class="sp-l-lbl block text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5">Email Address or Unique ID</label>
          <input id="ssr-login-identifier" name="email" type="text" autocomplete="username" placeholder="you@university.edu" class="sp-l-inp w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100" />
        </div>
        <div class="sp-l-field">
          <div class="flex items-center justify-between gap-2 mb-1.5">
            <label for="ssr-login-password" class="sp-l-lbl text-xs font-semibold text-slate-800 dark:text-slate-200">Password</label>
            <a href="#/forgot-password" class="text-xs font-semibold text-[#1B3B6F] dark:text-sky-300">Forgot password?</a>
          </div>
          <input id="ssr-login-password" name="password" type="password" autocomplete="current-password" placeholder="Enter your password" class="sp-l-inp w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-600 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-slate-100" />
        </div>
        <button type="submit" class="sp-l-subbtn w-full min-h-[44px] py-2.5 px-4 text-sm font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-400 text-white dark:text-slate-950">Sign In</button>
      </form>
      <p class="sp-l-foot text-xs text-slate-700 dark:text-slate-300 mt-6 text-center">New to ScholarPress? <a href="#/signup" class="font-semibold text-[#1B3B6F] dark:text-sky-300">Create an account</a></p>
    </div>
  </section>
</div>`;

async function resolveRouteSeoMeta(reqPath: string, baseUrl: string): Promise<RouteSeoMeta> {
  const normPath = (reqPath || '/').replace(/\/+$/, '') || '/';

  if (normPath === '/') {
    const pubMeta = PUBLIC_ROUTE_SEO_MAP['/'];
    return {
      ...pubMeta,
      robots: 'index, follow',
      canonicalPath: '/',
      ogType: 'website',
      statusCode: 200,
    };
  }

  if (EXPLORE_SSR_ROUTES.has(normPath)) {
    const pubMeta = PUBLIC_ROUTE_SEO_MAP[normPath] || PUBLIC_ROUTE_SEO_MAP['/explore'];
    const presetCfg = EXPLORE_SSR_HEADINGS[normPath] || EXPLORE_SSR_HEADINGS['/explore'];
    const items = await getOrCompute<ExploreSsrCard[]>(`catalog:ssr_explore_v1:${normPath}`, 90_000, async () => {
      try {
        const conds = [
          eq(contents.status, 'approved'),
          isNull(contents.deletedAt),
          eq(contents.visibility, 'public'),
        ];
        if (presetCfg.types && presetCfg.types.length > 0) {
          conds.push(inArray(contents.contentType, presetCfg.types));
        }
        const rows = await db
          .select({
            id: contents.id,
            title: contents.title,
            slug: contents.slug,
            shortDescription: contents.shortDescription,
            coverImageUrl: contents.coverImageUrl,
            contentType: contents.contentType,
            language: contents.language,
            isFree: contents.isFree,
            priceInr: contents.priceInr,
            creatorId: contents.creatorId,
            creatorName: sql<string>`COALESCE(NULLIF(TRIM(${contents.authorName}), ''), ${creatorProfiles.displayName}, ${users.name})`,
            categoryName: categories.name,
          })
          .from(contents)
          .innerJoin(users, eq(contents.creatorId, users.id))
          .leftJoin(creatorProfiles, eq(creatorProfiles.userId, users.id))
          .leftJoin(categories, eq(contents.categoryId, categories.id))
          .where(and(...conds))
          .orderBy(desc(contents.isFeatured), desc(contents.publishedAt), desc(contents.id))
          .limit(12);
        return rows.map((r) => ({
          ...r,
          coverImageUrl: resolvePublicCoverUrl(r.id, r.coverImageUrl),
        }));
      } catch {
        return [];
      }
    });

    const jsonLd = {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
            { '@type': 'ListItem', position: 2, name: presetCfg.title, item: `${baseUrl}${normPath}` },
          ],
        },
        {
          '@type': 'CollectionPage',
          name: presetCfg.title,
          description: pubMeta.description,
          url: `${baseUrl}${normPath}`,
          mainEntity: {
            '@type': 'ItemList',
            numberOfItems: items.length,
            itemListElement: items.map((item, idx) => ({
              '@type': 'ListItem',
              position: idx + 1,
              name: item.title,
              url: `${baseUrl}/content/${encodeURIComponent(item.slug)}`,
            })),
          },
        },
      ],
    };

    return {
      ...pubMeta,
      robots: 'index, follow',
      canonicalPath: normPath,
      ogType: 'website',
      statusCode: 200,
      ssrHtml: renderExploreSsrBootHtml(normPath, items),
      jsonLd,
    };
  }

  if (normPath === '/categories') {
    const pubMeta = PUBLIC_ROUTE_SEO_MAP['/categories'];
    const catData = await getOrCompute<{
      categories: Array<{
        id: number;
        name: string;
        slug: string;
        description: string | null;
        contentCount: number;
        subjects: Array<{ name: string; slug: string }>;
      }>;
    }>('catalog:ssr_categories_v1', 120_000, async () => {
      try {
        const [cats, subjs, counts] = await Promise.all([
          db.select().from(categories).orderBy(asc(categories.displayOrder), asc(categories.name)),
          db.select({ id: subjects.id, categoryId: subjects.categoryId, name: subjects.name, slug: subjects.slug }).from(subjects).orderBy(asc(subjects.id)),
          db
            .select({ categoryId: contents.categoryId, total: count() })
            .from(contents)
            .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
            .groupBy(contents.categoryId),
        ]);
        const countMap = new Map(counts.filter((c) => c.categoryId).map((c) => [c.categoryId as number, Number(c.total)]));
        return {
          categories: cats.map((c) => ({
            id: c.id,
            name: c.name,
            slug: c.slug,
            description: c.description,
            contentCount: countMap.get(c.id) || 0,
            subjects: subjs.filter((s) => s.categoryId === c.id).map((s) => ({ name: s.name, slug: s.slug })),
          })),
        };
      } catch {
        return { categories: [] };
      }
    });

    const ssrHtml = `<section class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <nav aria-label="Breadcrumb" class="text-xs text-slate-600 dark:text-slate-400 mb-3">
        <a href="/" class="hover:underline">Home</a> / <span>Categories</span>
      </nav>
      <h1 class="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white mb-2">Browse Subjects &amp; Academic Categories</h1>
      <p class="text-sm text-slate-600 dark:text-slate-400 mb-6">${escapeHtmlText(pubMeta.description)}</p>
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
        ${catData.categories
          .map(
            (cat) => `<article class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
              <h2 class="font-display text-lg font-semibold text-slate-900 dark:text-white mb-1">
                <a href="/explore?category=${encodeURIComponent(cat.slug)}" class="hover:underline">${escapeHtmlText(cat.name)}</a>
              </h2>
              <p class="text-xs text-slate-600 dark:text-slate-400 mb-3">${escapeHtmlText(cat.description || `${cat.contentCount} published resources`)}</p>
              ${
                cat.subjects.length > 0
                  ? `<ul class="flex flex-wrap gap-2 text-xs">
                      ${cat.subjects
                        .slice(0, 12)
                        .map(
                          (s) =>
                            `<li><a href="/explore?category=${encodeURIComponent(cat.slug)}&subject=${encodeURIComponent(s.slug)}" class="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:underline">${escapeHtmlText(s.name)}</a></li>`
                        )
                        .join('')}
                    </ul>`
                  : ''
              }
            </article>`
          )
          .join('')}
      </div>
    </section>`;

    return {
      ...pubMeta,
      robots: 'index, follow',
      canonicalPath: '/categories',
      ogType: 'website',
      statusCode: 200,
      ssrHtml,
      jsonLd: {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
              { '@type': 'ListItem', position: 2, name: 'Categories', item: `${baseUrl}/categories` },
            ],
          },
          {
            '@type': 'CollectionPage',
            name: pubMeta.title,
            description: pubMeta.description,
            url: `${baseUrl}/categories`,
            mainEntity: {
              '@type': 'ItemList',
              numberOfItems: catData.categories.length,
              itemListElement: catData.categories.map((cat, idx) => ({
                '@type': 'ListItem',
                position: idx + 1,
                name: cat.name,
                url: `${baseUrl}/explore?category=${encodeURIComponent(cat.slug)}`,
              })),
            },
          },
        ],
      },
    };
  }

  if (normPath === '/creators') {
    const pubMeta = PUBLIC_ROUTE_SEO_MAP['/creators'];
    const creatorsList = await getOrCompute<
      Array<{
        id: number;
        displayName: string;
        tagline: string | null;
        expertise: string | null;
        bio: string | null;
        publishedCount: number;
      }>
    >('catalog:ssr_creators_v1', 120_000, async () => {
      try {
        const [rows, counts] = await Promise.all([
          db
            .select({
              id: users.id,
              name: users.name,
              bio: users.bio,
              displayName: creatorProfiles.displayName,
              tagline: creatorProfiles.tagline,
              expertise: creatorProfiles.expertise,
            })
            .from(creatorProfiles)
            .innerJoin(users, eq(creatorProfiles.userId, users.id))
            .where(and(eq(users.status, 'active'), inArray(users.role, ['creator', 'admin'])))
            .orderBy(desc(creatorProfiles.followerCount), desc(creatorProfiles.totalSales))
            .limit(48),
          db
            .select({ creatorId: contents.creatorId, total: count() })
            .from(contents)
            .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
            .groupBy(contents.creatorId),
        ]);
        const countMap = new Map(counts.map((c) => [c.creatorId, Number(c.total)]));
        return rows.map((r) => ({
          id: r.id,
          displayName: r.displayName || r.name,
          tagline: r.tagline,
          expertise: r.expertise,
          bio: r.bio,
          publishedCount: countMap.get(r.id) || 0,
        }));
      } catch {
        return [];
      }
    });

    const ssrHtml = `<section class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
      <nav aria-label="Breadcrumb" class="text-xs text-slate-600 dark:text-slate-400 mb-3">
        <a href="/" class="hover:underline">Home</a> / <span>Creators</span>
      </nav>
      <h1 class="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white mb-2">Verified Educators &amp; Authors</h1>
      <p class="text-sm text-slate-600 dark:text-slate-400 mb-6">${escapeHtmlText(pubMeta.description)}</p>
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
        ${creatorsList
          .map(
            (cr) => `<article class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
              <h2 class="font-display text-lg font-semibold text-slate-900 dark:text-white mb-1">
                <a href="/creator-profile/${cr.id}" class="hover:underline">${escapeHtmlText(cr.displayName)}</a>
              </h2>
              ${cr.tagline ? `<p class="text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">${escapeHtmlText(cr.tagline)}</p>` : ''}
              ${cr.expertise ? `<p class="text-xs text-slate-600 dark:text-slate-400 mb-2">${escapeHtmlText(cr.expertise)}</p>` : ''}
              <div class="text-xs text-slate-600 dark:text-slate-400">${cr.publishedCount} published ${cr.publishedCount === 1 ? 'work' : 'works'}</div>
            </article>`
          )
          .join('')}
      </div>
    </section>`;

    return {
      ...pubMeta,
      robots: 'index, follow',
      canonicalPath: '/creators',
      ogType: 'website',
      statusCode: 200,
      ssrHtml,
      jsonLd: {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
              { '@type': 'ListItem', position: 2, name: 'Creators', item: `${baseUrl}/creators` },
            ],
          },
          {
            '@type': 'CollectionPage',
            name: pubMeta.title,
            description: pubMeta.description,
            url: `${baseUrl}/creators`,
            mainEntity: {
              '@type': 'ItemList',
              numberOfItems: creatorsList.length,
              itemListElement: creatorsList.map((cr, idx) => ({
                '@type': 'ListItem',
                position: idx + 1,
                name: cr.displayName,
                url: `${baseUrl}/creator-profile/${cr.id}`,
              })),
            },
          },
        ],
      },
    };
  }

  const pubMeta = PUBLIC_ROUTE_SEO_MAP[normPath];
  if (pubMeta) {
    return {
      ...pubMeta,
      robots: 'index, follow',
      canonicalPath: normPath,
      ogType: 'website',
      statusCode: 200,
      ssrHtml: renderStaticPageSsrHtml(normPath, pubMeta.title, pubMeta.description),
      jsonLd: {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'BreadcrumbList',
            itemListElement: [
              { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
              { '@type': 'ListItem', position: 2, name: pubMeta.title, item: `${baseUrl}${normPath}` },
            ],
          },
          {
            '@type': 'WebPage',
            name: pubMeta.title,
            description: pubMeta.description,
            url: `${baseUrl}${normPath}`,
          },
        ],
      },
    };
  }

  const privMeta = PRIVATE_ROUTE_SEO_MAP[normPath];
  if (privMeta) {
    return {
      ...privMeta,
      canonicalPath: normPath,
      ogType: 'website',
      statusCode: 200,
    };
  }

  if (PRIVATE_ROUTE_PREFIXES.some((p) => normPath === p || normPath.startsWith(`${p}/`))) {
    return {
      title: 'ScholarPress Account',
      description: 'Manage your ScholarPress library, creator studio, and account preferences.',
      robots: 'noindex, nofollow',
      canonicalPath: normPath,
      ogType: 'website',
      statusCode: 200,
    };
  }

  if (normPath.startsWith('/content/')) {
    const rawSegment = normPath.slice('/content/'.length).split('/')[0];
    let slug = '';
    try {
      slug = decodeURIComponent(rawSegment).trim();
    } catch {
      slug = '';
    }

    if (slug) {
      const ssrEntry = await getOrCompute<{
        kind: 'found' | 'members' | 'missing';
        data?: {
          id: number;
          title: string;
          slug: string;
          shortDescription: string;
          coverImageUrl: string | null;
          contentType: string;
          language: string;
          classLevel: string | null;
          authorName: string;
          publisherName: string | null;
          isFree: boolean;
          priceInr: string;
          avgRating: string;
          reviewsCount: number;
          readingTimeMins: number;
          durationSeconds: number | null;
          publishedAt: string | null;
          updatedAt: string | null;
          creatorId: number;
          categoryName: string | null;
          categorySlug: string | null;
          subjectName: string | null;
          tags: string[];
        };
      }>(`catalog:ssr_content_v1:${slug}`, 120_000, async () => {
        try {
          const [row] = await db
            .select({
              id: contents.id,
              title: contents.title,
              slug: contents.slug,
              shortDescription: contents.shortDescription,
              coverImageUrl: contents.coverImageUrl,
              contentType: contents.contentType,
              language: contents.language,
              classLevel: contents.classLevel,
              authorName: contents.authorName,
              publisherName: contents.publisherName,
              visibility: contents.visibility,
              isFree: contents.isFree,
              priceInr: contents.priceInr,
              avgRating: contents.avgRating,
              reviewsCount: contents.reviewsCount,
              readingTimeMins: contents.readingTimeMins,
              durationSeconds: contents.durationSeconds,
              publishedAt: contents.publishedAt,
              updatedAt: contents.updatedAt,
              creatorId: contents.creatorId,
              userName: users.name,
              displayName: creatorProfiles.displayName,
              categoryName: categories.name,
              categorySlug: categories.slug,
              subjectName: subjects.name,
            })
            .from(contents)
            .innerJoin(users, eq(contents.creatorId, users.id))
            .leftJoin(creatorProfiles, eq(creatorProfiles.userId, users.id))
            .leftJoin(categories, eq(contents.categoryId, categories.id))
            .leftJoin(subjects, eq(contents.subjectId, subjects.id))
            .where(
              and(
                eq(contents.slug, slug),
                eq(contents.status, 'approved'),
                isNull(contents.deletedAt),
                ne(contents.visibility, 'private')
              )
            )
            .limit(1);

          if (!row) return { kind: 'missing' };
          if (row.visibility === 'members') return { kind: 'members' };

          const tagRows = await db
            .select({ tag: contentTags.tag })
            .from(contentTags)
            .where(eq(contentTags.contentId, row.id))
            .limit(20);

          const resolvedAuthor = (row.authorName || '').trim() || (row.displayName || '').trim() || row.userName;
          return {
            kind: 'found',
            data: {
              id: row.id,
              title: row.title,
              slug: row.slug,
              shortDescription: row.shortDescription,
              coverImageUrl: resolvePublicCoverUrl(row.id, row.coverImageUrl),
              contentType: row.contentType,
              language: row.language,
              classLevel: row.classLevel,
              authorName: resolvedAuthor,
              publisherName: row.publisherName,
              isFree: row.isFree,
              priceInr: String(row.priceInr || '0'),
              avgRating: String(row.avgRating || '0'),
              reviewsCount: Number(row.reviewsCount || 0),
              readingTimeMins: Number(row.readingTimeMins || 5),
              durationSeconds: row.durationSeconds ? Number(row.durationSeconds) : null,
              publishedAt: row.publishedAt ? new Date(row.publishedAt).toISOString() : null,
              updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
              creatorId: row.creatorId,
              categoryName: row.categoryName,
              categorySlug: row.categorySlug,
              subjectName: row.subjectName,
              tags: tagRows.map((t) => t.tag),
            },
          };
        } catch {
          return { kind: 'missing' };
        }
      });

      if (ssrEntry.kind === 'members') {
        return {
          title: 'Members-Only Publication | ScholarPress',
          description: 'Sign in to ScholarPress to access this members-only educational publication.',
          robots: 'noindex, nofollow',
          canonicalPath: normPath,
          ogType: 'website',
          statusCode: 200,
          ssrHtml: `<section class="max-w-3xl mx-auto px-4 sm:px-6 py-14 text-center">
            <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-10 shadow-sm">
              <h1 class="font-display text-2xl font-bold text-slate-900 dark:text-white mb-2">Members-Only Publication</h1>
              <p class="text-sm text-slate-600 dark:text-slate-400 mb-6">This resource is available exclusively to signed-in ScholarPress members.</p>
              <nav aria-label="Account and catalog navigation" class="flex flex-wrap justify-center gap-3">
                <a href="#/login" class="inline-flex items-center min-h-[42px] px-5 py-2 rounded-lg bg-[#0F2547] text-white text-sm font-semibold">Sign In</a>
                <a href="/explore" class="inline-flex items-center min-h-[42px] px-5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-semibold">Browse Catalog</a>
                <a href="/" class="inline-flex items-center min-h-[42px] px-5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-semibold">Return to Home</a>
              </nav>
            </div>
          </section>`,
        };
      }

      if (ssrEntry.kind === 'found' && ssrEntry.data) {
        const d = ssrEntry.data;
        const canonicalPath = `/content/${encodeURIComponent(d.slug)}`;
        const canonicalFullUrl = `${baseUrl}${canonicalPath}`;
        const ogImageRel = d.coverImageUrl || DEFAULT_OG_IMAGE_PATH;
        const absImg = toAbsoluteUrl(baseUrl, ogImageRel) || `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`;
        const cleanDesc =
          String(d.shortDescription || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160) || `${d.title} (${d.contentType || 'Study Resource'}) on ScholarPress.`;
        const isVideo = /video|lecture|tutorial|recorded class/i.test(d.contentType || '');
        const isArticle = /article|research|essay|poem|story/i.test(d.contentType || '');
        const priceNum = d.isFree ? '0' : String(Number(d.priceInr || 0));
        const priceLabel = d.isFree ? 'Free Access' : `INR ${Number(d.priceInr || 0)}`;

        const breadcrumbItems: Array<Record<string, unknown>> = [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
          { '@type': 'ListItem', position: 2, name: 'Explore', item: `${baseUrl}/explore` },
        ];
        if (d.categoryName && d.categorySlug) {
          breadcrumbItems.push({
            '@type': 'ListItem',
            position: 3,
            name: d.categoryName,
            item: `${baseUrl}/explore?category=${encodeURIComponent(d.categorySlug)}`,
          });
        }
        breadcrumbItems.push({
          '@type': 'ListItem',
          position: breadcrumbItems.length + 1,
          name: d.title,
          item: canonicalFullUrl,
        });

        const authorObj = {
          '@type': 'Person',
          name: d.authorName,
          url: `${baseUrl}/creator-profile/${d.creatorId}`,
        };
        const publisherObj = {
          '@type': 'Organization',
          name: d.publisherName || 'ScholarPress',
          url: `${baseUrl}/`,
        };

        const primaryEntity: Record<string, unknown> = isVideo
          ? {
              '@type': 'VideoObject',
              name: d.title,
              description: cleanDesc,
              thumbnailUrl: [absImg],
              ...(d.publishedAt ? { uploadDate: d.publishedAt } : {}),
              inLanguage: d.language || 'English',
              author: authorObj,
              publisher: publisherObj,
              isAccessibleForFree: Boolean(d.isFree),
              url: canonicalFullUrl,
            }
          : isArticle
          ? {
              '@type': 'Article',
              headline: d.title,
              description: cleanDesc,
              image: [absImg],
              ...(d.publishedAt ? { datePublished: d.publishedAt } : {}),
              ...(d.updatedAt ? { dateModified: d.updatedAt } : {}),
              inLanguage: d.language || 'English',
              author: authorObj,
              publisher: publisherObj,
              mainEntityOfPage: canonicalFullUrl,
            }
          : {
              '@type': 'LearningResource',
              name: d.title,
              description: cleanDesc,
              image: [absImg],
              learningResourceType: d.contentType || 'Educational Resource',
              ...(d.classLevel ? { educationalLevel: d.classLevel } : {}),
              inLanguage: d.language || 'English',
              ...(d.publishedAt ? { datePublished: d.publishedAt } : {}),
              ...(d.updatedAt ? { dateModified: d.updatedAt } : {}),
              author: authorObj,
              publisher: publisherObj,
              isAccessibleForFree: Boolean(d.isFree),
              offers: {
                '@type': 'Offer',
                price: priceNum,
                priceCurrency: 'INR',
                availability: 'https://schema.org/InStock',
                url: canonicalFullUrl,
              },
              url: canonicalFullUrl,
            };

        if (d.reviewsCount > 0 && Number(d.avgRating) > 0) {
          primaryEntity.aggregateRating = {
            '@type': 'AggregateRating',
            ratingValue: Number(d.avgRating).toFixed(1),
            reviewCount: d.reviewsCount,
          };
        }

        const ssrHtml = `<article id="sp-ssr-content-article" class="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <nav aria-label="Breadcrumb" class="text-xs text-slate-600 dark:text-slate-400 mb-4 flex flex-wrap gap-1.5">
            <a href="/" class="hover:underline">Home</a><span>/</span>
            <a href="/explore" class="hover:underline">Explore</a>
            ${
              d.categoryName && d.categorySlug
                ? `<span>/</span><a href="/explore?category=${encodeURIComponent(d.categorySlug)}" class="hover:underline">${escapeHtmlText(d.categoryName)}</a>`
                : ''
            }
          </nav>
          <div class="sp-ssr-card bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-8 shadow-sm">
            <div class="text-xs font-medium text-slate-600 dark:text-slate-400 mb-2">
              ${escapeHtmlText([d.contentType, d.categoryName, d.subjectName, d.classLevel, d.language, priceLabel].filter(Boolean).join(' · '))}
            </div>
            <h1 class="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white mb-3">${escapeHtmlText(d.title)}</h1>
            <p class="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mb-4">
              By <a href="/creator-profile/${d.creatorId}" class="font-semibold text-slate-900 dark:text-white hover:underline">${escapeHtmlText(d.authorName)}</a>
              ${d.publishedAt ? ` · Published ${escapeHtmlText(d.publishedAt.slice(0, 10))}` : ''}
              ${d.reviewsCount > 0 ? ` · Rated ${escapeHtmlText(Number(d.avgRating).toFixed(1))} (${d.reviewsCount} reviews)` : ''}
            </p>
            ${
              d.coverImageUrl
                ? `<div class="sp-ssr-cover mb-5 rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 aspect-[16/8] sm:aspect-[16/7] max-h-96"><img src="${escapeHtmlAttr(d.coverImageUrl)}" alt="${escapeHtmlAttr(d.title)}" width="1280" height="560" class="w-full h-full object-cover" loading="eager" fetchpriority="high" /></div>`
                : ''
            }
            <p class="text-sm sm:text-base text-slate-700 dark:text-slate-300 leading-relaxed mb-5">${escapeHtmlText(d.shortDescription)}</p>
            ${
              d.tags.length > 0
                ? `<div class="flex flex-wrap gap-2 mb-5">
                    ${d.tags
                      .map(
                        (tag) =>
                          `<a href="/explore?q=${encodeURIComponent(tag)}" class="px-2.5 py-1 rounded-full bg-slate-100 dark:bg-slate-800 text-xs text-slate-700 dark:text-slate-300 hover:underline">#${escapeHtmlText(tag)}</a>`
                      )
                      .join('')}
                  </div>`
                : ''
            }
            <div class="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-wrap gap-3 text-xs font-semibold">
              <a href="/explore" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">Browse More Resources</a>
              <a href="/creator-profile/${d.creatorId}" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">View Creator Profile</a>
              <a href="/" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700">Return to Home</a>
            </div>
          </div>
        </article>`;

        return {
          title: `${d.title} | ScholarPress`,
          description: cleanDesc,
          robots: 'index, follow',
          canonicalPath,
          ogType: isVideo ? 'video.other' : 'article',
          ogImage: ogImageRel,
          statusCode: 200,
          ssrHtml,
          jsonLd: {
            '@context': 'https://schema.org',
            '@graph': [
              {
                '@type': 'BreadcrumbList',
                itemListElement: breadcrumbItems,
              },
              primaryEntity,
            ],
          },
        };
      }
    }

    return {
      title: 'Publication Not Found | ScholarPress',
      description: 'The requested publication could not be found on ScholarPress.',
      robots: 'noindex, nofollow',
      canonicalPath: normPath,
      ogType: 'website',
      statusCode: 404,
      ssrHtml: renderNotFoundSsrHtml(
        'Publication Not Found',
        'This study resource may have been unpublished, removed, or moved to a new URL.'
      ),
    };
  }

  if (normPath.startsWith('/creator-profile/')) {
    const rawId = normPath.slice('/creator-profile/'.length).split('/')[0];
    const isStrictInt = /^\d+$/.test(rawId);
    const idNum = isStrictInt ? Number.parseInt(rawId, 10) : 0;
    if (isStrictInt && Number.isSafeInteger(idNum) && idNum > 0) {
      const creatorSsr = await getOrCompute<{
        found: boolean;
        creator?: {
          id: number;
          name: string;
          bio: string | null;
          tagline: string | null;
          expertise: string | null;
          avatarUrl: string | null;
        };
        works: Array<{
          title: string;
          slug: string;
          shortDescription: string;
          contentType: string;
          isFree: boolean;
          priceInr: string;
        }>;
      }>(`catalog:ssr_creator_profile_v1:${idNum}`, 120_000, async () => {
        try {
          const [[row], workRows] = await Promise.all([
            db
              .select({
                id: users.id,
                name: users.name,
                bio: users.bio,
                avatarUrl: users.avatarUrl,
                displayName: creatorProfiles.displayName,
                tagline: creatorProfiles.tagline,
                expertise: creatorProfiles.expertise,
              })
              .from(users)
              .leftJoin(creatorProfiles, eq(creatorProfiles.userId, users.id))
              .where(and(eq(users.id, idNum), eq(users.status, 'active'), inArray(users.role, ['creator', 'admin'])))
              .limit(1),
            db
              .select({
                title: contents.title,
                slug: contents.slug,
                shortDescription: contents.shortDescription,
                contentType: contents.contentType,
                isFree: contents.isFree,
                priceInr: contents.priceInr,
              })
              .from(contents)
              .where(
                and(
                  eq(contents.creatorId, idNum),
                  eq(contents.status, 'approved'),
                  isNull(contents.deletedAt),
                  eq(contents.visibility, 'public')
                )
              )
              .orderBy(desc(contents.publishedAt), desc(contents.id))
              .limit(24),
          ]);
          if (!row) return { found: false, works: [] };
          return {
            found: true,
            creator: {
              id: row.id,
              name: (row.displayName || '').trim() || row.name,
              bio: row.bio,
              tagline: row.tagline,
              expertise: row.expertise,
              avatarUrl: resolvePublicAvatarUrl(row.id, row.avatarUrl),
            },
            works: workRows.map((w) => ({
              title: w.title,
              slug: w.slug,
              shortDescription: w.shortDescription,
              contentType: w.contentType,
              isFree: w.isFree,
              priceInr: String(w.priceInr || '0'),
            })),
          };
        } catch {
          return { found: false, works: [] };
        }
      });

      if (creatorSsr.found && creatorSsr.creator) {
        const cr = creatorSsr.creator;
        const canonicalPath = `/creator-profile/${cr.id}`;
        const canonicalFullUrl = `${baseUrl}${canonicalPath}`;
        const cleanBio =
          String(cr.bio || cr.tagline || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 155) || `Explore educational publications and notes by ${cr.name} on ScholarPress.`;
        const absAvatar = toAbsoluteUrl(baseUrl, cr.avatarUrl || DEFAULT_OG_IMAGE_PATH);

        const ssrHtml = `<section class="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
          <nav aria-label="Breadcrumb" class="text-xs text-slate-600 dark:text-slate-400 mb-4 flex gap-1.5">
            <a href="/" class="hover:underline">Home</a><span>/</span>
            <a href="/creators" class="hover:underline">Creators</a><span>/</span>
            <span>${escapeHtmlText(cr.name)}</span>
          </nav>
          <header class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 mb-6 shadow-sm">
            <h1 class="font-display text-2xl sm:text-3xl font-bold text-slate-900 dark:text-white mb-1">${escapeHtmlText(cr.name)}</h1>
            ${cr.tagline ? `<p class="text-sm font-medium text-slate-700 dark:text-slate-300 mb-2">${escapeHtmlText(cr.tagline)}</p>` : ''}
            ${cr.expertise ? `<p class="text-xs text-slate-600 dark:text-slate-400 mb-2">Expertise: ${escapeHtmlText(cr.expertise)}</p>` : ''}
            <p class="text-sm text-slate-600 dark:text-slate-400">${escapeHtmlText(cleanBio)}</p>
          </header>
          <section>
            <h2 class="font-display text-lg font-semibold text-slate-900 dark:text-white mb-4">Published Resources (${creatorSsr.works.length})</h2>
            ${
              creatorSsr.works.length > 0
                ? `<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                    ${creatorSsr.works
                      .map(
                        (w) => `<article class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
                          <div class="text-xs text-slate-600 dark:text-slate-400 mb-1">${escapeHtmlText(w.contentType)} · ${w.isFree ? 'Free' : `INR ${Number(w.priceInr || 0)}`}</div>
                          <h3 class="font-display text-base font-semibold text-slate-900 dark:text-white mb-1.5">
                            <a href="/content/${encodeURIComponent(w.slug)}" class="hover:underline">${escapeHtmlText(w.title)}</a>
                          </h3>
                          <p class="text-xs text-slate-600 dark:text-slate-400">${escapeHtmlText(String(w.shortDescription || '').slice(0, 160))}</p>
                        </article>`
                      )
                      .join('')}
                  </div>`
                : `<p class="text-sm text-slate-600 dark:text-slate-400">No public works published yet. <a href="/explore" class="underline">Explore other resources</a>.</p>`
            }
          </section>
        </section>`;

        return {
          title: `${cr.name} — Educator Profile | ScholarPress`,
          description: cleanBio,
          robots: 'index, follow',
          canonicalPath,
          ogType: 'profile',
          ogImage: cr.avatarUrl || DEFAULT_OG_IMAGE_PATH,
          statusCode: 200,
          ssrHtml,
          jsonLd: {
            '@context': 'https://schema.org',
            '@graph': [
              {
                '@type': 'BreadcrumbList',
                itemListElement: [
                  { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
                  { '@type': 'ListItem', position: 2, name: 'Creators', item: `${baseUrl}/creators` },
                  { '@type': 'ListItem', position: 3, name: cr.name, item: canonicalFullUrl },
                ],
              },
              {
                '@type': 'Person',
                name: cr.name,
                description: cleanBio,
                url: canonicalFullUrl,
                ...(absAvatar ? { image: absAvatar } : {}),
                ...(cr.expertise ? { knowsAbout: cr.expertise } : {}),
              },
            ],
          },
        };
      }
    }
    return {
      title: 'Educator Profile Not Found | ScholarPress',
      description: 'The requested educator profile could not be found on ScholarPress.',
      robots: 'noindex, nofollow',
      canonicalPath: normPath,
      ogType: 'website',
      statusCode: 404,
      ssrHtml: renderNotFoundSsrHtml(
        'Educator Profile Not Found',
        'This creator profile is unavailable or no longer active.'
      ),
    };
  }

  return {
    title: 'Page Not Found | ScholarPress',
    description: 'The requested ScholarPress page could not be found.',
    robots: 'noindex, nofollow',
    canonicalPath: normPath,
    ogType: 'website',
    statusCode: 404,
    ogImage: `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`,
    ssrHtml: renderNotFoundSsrHtml(
      'Page Not Found',
      'The requested page does not exist or may have been moved.'
    ),
  };
}

let cachedLoginPreloadFiles: string[] | null = null;
function getLoginChunkPreloads(distAssetsDir: string): string[] {
  if (cachedLoginPreloadFiles !== null) return cachedLoginPreloadFiles;
  try {
    const files = fs.readdirSync(distAssetsDir);
    cachedLoginPreloadFiles = files.filter(
      (f) => f.endsWith('.js') && (/^page-login-/.test(f) || /^auth-shared-/.test(f) || /^vendor-firebase-/.test(f))
    );
  } catch {
    cachedLoginPreloadFiles = [];
  }
  return cachedLoginPreloadFiles;
}

let cachedPublicPreloadFiles: string[] | null = null;
function getPublicChunkPreloads(distAssetsDir: string): string[] {
  if (cachedPublicPreloadFiles !== null) return cachedPublicPreloadFiles;
  try {
    const files = fs.readdirSync(distAssetsDir);
    cachedPublicPreloadFiles = files.filter(
      (f) => f.endsWith('.js') && (/^index-/.test(f) || /^pages-public-/.test(f))
    );
  } catch {
    cachedPublicPreloadFiles = [];
  }
  return cachedPublicPreloadFiles;
}

let cachedReaderPreloadFiles: string[] | null = null;
function getReaderChunkPreloads(distAssetsDir: string): string[] {
  if (cachedReaderPreloadFiles !== null) return cachedReaderPreloadFiles;
  try {
    const files = fs.readdirSync(distAssetsDir);
    cachedReaderPreloadFiles = files.filter(
      (f) => f.endsWith('.js') && (/^index-/.test(f) || /^pages-reader-/.test(f))
    );
  } catch {
    cachedReaderPreloadFiles = [];
  }
  return cachedReaderPreloadFiles;
}

async function transformHtmlForRequest(
  req: express.Request,
  res: express.Response,
  rawHtml: string,
  opts: { isProd: boolean; distAssetsDir?: string }
): Promise<{ html: string; statusCode: number }> {
  const normPath = (req.path || '/').replace(/\/+$/, '') || '/';
  const originHint = `${req.protocol}://${req.get('host') || ''}`;
  const baseUrl = getTrustedAppBaseUrl(originHint);
  const nonce = String(res.locals.cspNonce || '');
  const meta = await resolveRouteSeoMeta(normPath, baseUrl);
  const canonicalUrl = `${baseUrl}${meta.canonicalPath === '/' ? '/' : meta.canonicalPath}`;
  const ogImg = meta.ogImage
    ? meta.ogImage.startsWith('/')
      ? `${baseUrl}${meta.ogImage}`
      : meta.ogImage
    : `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`;

  if (meta.robots.includes('noindex')) {
    res.setHeader('X-Robots-Tag', meta.robots);
  }

  let html = rawHtml;

  // Strip homepage-only hero image preload & SSR boot skeleton on non-home routes
  if (normPath !== '/') {
    html = stripBetweenMarkers(html, '<!-- sp-ssr-hero-preload-start -->', '<!-- sp-ssr-hero-preload-end -->');
    html = stripBetweenMarkers(html, '<!-- sp-ssr-boot-start -->', '<!-- sp-ssr-boot-end -->');
    html = html.replace(/<script\s+type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/i, '');
  }

  // Update route-specific head metadata server-side
  html = html
    .replace(/<meta name="robots" content="[^"]*"\s*\/?>/i, `<meta name="robots" content="${escapeHtmlAttr(meta.robots)}" />`)
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlText(meta.title)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="description" content="${escapeHtmlAttr(meta.description)}" />`
    )
    .replace(/<link rel="canonical" href="[^"]*"\s*\/?>/i, `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl)}" />`)
    .replace(
      /<meta property="og:url" content="[^"]*"\s*\/?>/i,
      `<meta property="og:url" content="${escapeHtmlAttr(canonicalUrl)}" />`
    )
    .replace(
      /<meta property="og:title" content="[^"]*"\s*\/?>/i,
      `<meta property="og:title" content="${escapeHtmlAttr(meta.title)}" />`
    )
    .replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:description" content="${escapeHtmlAttr(meta.description)}" />`
    )
    .replace(
      /<meta property="og:type" content="[^"]*"\s*\/?>/i,
      `<meta property="og:type" content="${escapeHtmlAttr(meta.ogType)}" />`
    )
    .replace(
      /<meta property="og:image" content="[^"]*"\s*\/?>/i,
      `<meta property="og:image" content="${escapeHtmlAttr(ogImg)}" />`
    )
    .replace(
      /<meta name="twitter:title" content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:title" content="${escapeHtmlAttr(meta.title)}" />`
    )
    .replace(
      /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:description" content="${escapeHtmlAttr(meta.description)}" />`
    )
    .replace(
      /<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:image" content="${escapeHtmlAttr(ogImg)}" />`
    );

  // Critical CSS, route JSON-LD, modulepreload & non-blocking main stylesheet across routes
  const isLoginRoute = normPath === '/login';
  const isExploreRoute = EXPLORE_SSR_ROUTES.has(normPath);
  const isContentRoute = normPath.startsWith('/content/');
  const headAdditions: string[] = [];

  if (meta.jsonLd) {
    headAdditions.push(`<script type="application/ld+json">${serializeJsonLd(meta.jsonLd)}</script>`);
  }

  if (isLoginRoute) {
    headAdditions.push(`<style id="sp-login-critical-css">${LOGIN_CRITICAL_CSS}</style>`);
  } else if (normPath === '/') {
    headAdditions.push(`<style id="sp-home-critical-css">${HOME_CRITICAL_CSS}</style>`);
  } else if (isExploreRoute) {
    headAdditions.push(`<style id="sp-explore-critical-css">${EXPLORE_CRITICAL_CSS}</style>`);
  } else if (isContentRoute) {
    headAdditions.push(`<style id="sp-content-critical-css">${CONTENT_CRITICAL_CSS}</style>`);
  } else {
    headAdditions.push(`<style id="sp-base-critical-css">${BASE_CRITICAL_CSS}</style>`);
  }

  if (opts.isProd && opts.distAssetsDir) {
    const preloadFiles = isLoginRoute
      ? getLoginChunkPreloads(opts.distAssetsDir)
      : isContentRoute
      ? getReaderChunkPreloads(opts.distAssetsDir)
      : normPath === '/' || isExploreRoute
      ? getPublicChunkPreloads(opts.distAssetsDir)
      : [];
    for (const file of preloadFiles) {
      headAdditions.push(`<link rel="modulepreload" crossorigin href="/assets/${escapeHtmlAttr(file)}" />`);
    }

    // Load the built application stylesheet asynchronously so FCP & LCP never block on unused route styles
    let foundMainCss = false;
    html = html.replace(
      /<link\b(?=[^>]*\brel=["']stylesheet["'])(?=[^>]*\bhref=["'](\/assets\/[^"']+\.css)["'])[^>]*\/?>/gi,
      (_m, cssHref) => {
        foundMainCss = true;
        return (
          `<link rel="preload" as="style" crossorigin href="${cssHref}" />\n    ` +
          `<link rel="stylesheet" crossorigin href="${cssHref}" media="print" data-sp-async-style="1" />\n    ` +
          `<noscript><link rel="stylesheet" crossorigin href="${cssHref}" /></noscript>`
        );
      }
    );
    if (foundMainCss) {
      headAdditions.push(
        `<script>(function(){var ls=document.querySelectorAll('link[data-sp-async-style="1"]');for(var i=0;i<ls.length;i++){(function(l){if(l.sheet)l.media='all';else l.addEventListener('load',function(){l.media='all';},{once:true});})(ls[i]);}})();</script>`
      );
    }
  }

  if (headAdditions.length > 0) {
    html = html.replace('</head>', `    ${headAdditions.join('\n    ')}\n  </head>`);
  }

  if (isLoginRoute) {
    html = html.replace(
      /(<main id="page-root"[^>]*>)/i,
      `$1\n        ${LOGIN_SSR_BOOT_HTML}`
    );
  } else if (normPath !== '/' && meta.ssrHtml) {
    html = html.replace(
      /(<main id="page-root"[^>]*>)/i,
      `$1\n        ${meta.ssrHtml}`
    );
  }

  // Stamp per-request CSP nonce onto executable <script> and inline <style> tags
  if (nonce) {
    html = html.replace(/<script\b(?![^>]*application\/ld\+json)(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`);
    html = html.replace(/<style\b(?![^>]*\bnonce=)/gi, `<style nonce="${nonce}"`);
  }

  return { html, statusCode: meta.statusCode };
}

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
  const trustedConfiguredHosts = new Set<string>();
  for (const rawCandidate of [
    process.env.APP_BASE_URL,
    process.env.APP_URL,
    process.env.PUBLIC_APP_URL,
    process.env.RENDER_EXTERNAL_URL,
    process.env.RENDER_EXTERNAL_HOSTNAME
      ? `https://${process.env.RENDER_EXTERNAL_HOSTNAME}`
      : '',
  ]) {
    const val = String(rawCandidate || '').trim();
    if (!val) continue;
    try {
      trustedConfiguredHosts.add(new URL(val).host.toLowerCase());
    } catch {
      // Ignore malformed env URL
    }
  }

  try {
    const parsedOrigin = new URL(origin);
    const originHost = parsedOrigin.host.toLowerCase();
    const isDevPreviewRunApp =
      process.env.NODE_ENV !== 'production' &&
      parsedOrigin.protocol === 'https:' &&
      parsedOrigin.hostname.toLowerCase().endsWith('.run.app');
    if (
      originHost === forwardedHost ||
      trustedConfiguredHosts.has(originHost) ||
      extraOrigins.includes(origin.toLowerCase()) ||
      (process.env.NODE_ENV !== 'production' &&
        (parsedOrigin.hostname === 'localhost' || parsedOrigin.hostname === '127.0.0.1')) ||
      isDevPreviewRunApp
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
  const isProd = process.env.NODE_ENV === 'production';
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Safe correlation request ID (propagates X-Request-Id cleanly without logging tokens, cookies, or secrets)
  app.use((req, res, next) => {
    const incoming = String(req.headers['x-request-id'] || '').trim();
    const requestId =
      incoming && /^[a-zA-Z0-9._-]{6,48}$/.test(incoming)
        ? incoming
        : `sp-${crypto.randomBytes(6).toString('hex')}`;
    (req as express.Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  // Per-request cryptographic CSP nonce for inline boot/hydration scripts and styles
  app.use((_req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
    next();
  });

  // Fast Gzip/Deflate compression for JSON APIs, HTML, CSS, and JS bundles
  app.use(compression({ threshold: 512 }));

  // Production HTTP security headers (per-request nonce CSP, HSTS 2y, COOP popup-safe, AI Studio iframe compatible)
  app.use(
    helmet({
      frameguard: false,
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: {
        maxAge: 63072000,
        includeSubDomains: true,
      },
      noSniff: true,
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          objectSrc: ["'none'"],
          formAction: ["'self'", 'https://api.razorpay.com', 'https://accounts.google.com'],
          frameAncestors: ["'self'", 'https://aistudio.google.com', 'https://*.googleusercontent.com'],
          scriptSrc: [
            "'self'",
            (_req, res) => `'nonce-${(res as express.Response).locals.cspNonce}'`,
            'https://apis.google.com',
            'https://accounts.google.com',
            'https://www.gstatic.com',
            'https://checkout.razorpay.com',
            'https://www.youtube.com',
            'https://s.ytimg.com',
          ],
          scriptSrcAttr: ["'none'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          mediaSrc: ["'self'", 'blob:', 'https:'],
          connectSrc: [
            "'self'",
            'https://identitytoolkit.googleapis.com',
            'https://securetoken.googleapis.com',
            'https://www.googleapis.com',
            'https://apis.google.com',
            'https://accounts.google.com',
            'https://www.gstatic.com',
            'https://firebase.googleapis.com',
            'https://firebaseinstallations.googleapis.com',
            'https://*.firebaseapp.com',
            'https://lumberjack.razorpay.com',
            'https://api.razorpay.com',
            'https://*.r2.cloudflarestorage.com',
            'https://*.amazonaws.com',
            'https://storage.googleapis.com',
            'https://t3.storage.dev',
            'https://*.t3.storage.dev',
            ...(isProd ? [] : ['ws:', 'wss:']),
          ],
          frameSrc: [
            "'self'",
            'https://accounts.google.com',
            'https://scholar-press.firebaseapp.com',
            'https://scholarpress-app.firebaseapp.com',
            'https://*.firebaseapp.com',
            'https://checkout.razorpay.com',
            'https://api.razorpay.com',
            'https://www.youtube.com',
            'https://www.youtube-nocookie.com',
            'https://player.vimeo.com',
            'https://drive.google.com',
          ],
          workerSrc: ["'self'", 'blob:'],
          manifestSrc: ["'self'"],
        },
      },
    })
  );

  app.use((_req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(self "https://api.razorpay.com" "https://checkout.razorpay.com")'
    );
    next();
  });

  // Non-blocking Express telemetry & latency histogram collector (API + origin static)
  app.use(createMonitoringMiddleware());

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

  const viewStartLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 45,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many view initializations. Please wait briefly.' },
  });

  const viewPingLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many view telemetry updates. Please wait briefly.' },
  });

  const setPrivateNoStore = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
  app.use(['/api/auth', '/api/community', '/api/creator', '/api/payments', '/api/admin'], setPrivateNoStore);

  app.post('/api/catalog/views/start', viewStartLimiter);
  app.post('/api/catalog/views/ping', viewPingLimiter);

  app.use('/api/auth', authLimiter, authRoutes);
  app.use('/api/catalog', apiLimiter, catalogRoutes);
  app.use('/api/search', searchLimiter, searchRouter);
  app.use('/api/community', apiLimiter, communityRoutes);
  app.use('/api/creator', apiLimiter, creatorRoutes);
  app.use('/api/payments', apiLimiter, paymentRoutes);
  app.use('/api/admin/monitoring', apiLimiter, monitoringAdminRouter);
  app.use('/api/admin', apiLimiter, adminRoutes);
  app.use('/api/telemetry', monitoringVitalsRouter);
  app.use('/api', apiLimiter, discoveryRouter);

  app.get('/api/health', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const requestId = (req as express.Request & { requestId?: string }).requestId || '';
    const checkDb = req.query.check === 'db';
    if (!checkDb) {
      return res.json({
        ok: true,
        service: 'scholarpress-api',
        status: 'healthy',
        uptimeSec: Math.round(process.uptime()),
        requestId,
      });
    }
    const dbProbe = await pingDatabase(1500);
    return res.status(dbProbe.ok ? 200 : 503).json({
      ok: dbProbe.ok,
      service: 'scholarpress-api',
      status: dbProbe.ok ? 'healthy' : 'degraded',
      uptimeSec: Math.round(process.uptime()),
      db: dbProbe,
      requestId,
    });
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
        'Allow: /creators',
        'Allow: /creator-profile/',
        'Disallow: /api/',
        'Disallow: /admin',
        'Disallow: /dashboard',
        'Disallow: /creator$',
        'Disallow: /creator/',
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
              .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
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
            .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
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
            .where(and(eq(contents.status, 'approved'), isNull(contents.deletedAt), eq(contents.visibility, 'public')))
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

  // Serve valid W3C Web App Manifest with strict manifest+json content-type
  const manifestFilePath = path.resolve(process.cwd(), 'public/manifest.webmanifest');
  app.get(['/manifest.webmanifest', '/site.webmanifest', '/manifest.json'], (_req, res) => {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    return res.sendFile(manifestFilePath, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  // Serve public root icon assets with 30-day SWR cache lifetime in both dev and production
  app.get('/favicon.ico', (_req, res) => {
    res.setHeader('Content-Type', 'image/x-icon');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
    return res.sendFile(path.resolve(process.cwd(), 'public/favicon.ico'));
  });

  app.get('/scholarpress-app-icon.png', (_req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=2592000, stale-while-revalidate=86400');
    return res.sendFile(path.resolve(process.cwd(), 'public/scholarpress-app-icon.png'));
  });

  const isMissingMachineFileRequest = (reqPath: string): boolean => {
    if (reqPath.startsWith('/assets/') || reqPath.startsWith('/src/assets/') || reqPath.startsWith('/.well-known/')) {
      return true;
    }
    return /\.(?:json|webmanifest|xml)$/i.test(reqPath);
  };

  // Frontend delivery: Vite dev middleware in development, static dist/ in production
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.use(async (req, res, next) => {
      if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) return next();
      const isViteFirebaseConfigImport =
        req.path === '/firebase-applet-config.json' &&
        Object.prototype.hasOwnProperty.call(req.query, 'import');
      if (isViteFirebaseConfigImport) {
        return next();
      }
      if (isMissingMachineFileRequest(req.path)) return res.status(404).end();

      const accept = String(req.headers.accept || '');
      const hasViteModuleQuery =
        Object.prototype.hasOwnProperty.call(req.query, 'import') ||
        Object.prototype.hasOwnProperty.call(req.query, 't') ||
        Object.prototype.hasOwnProperty.call(req.query, 'v') ||
        Object.prototype.hasOwnProperty.call(req.query, 'raw');
      const looksLikeAssetOrInternal =
        hasViteModuleQuery ||
        req.path.startsWith('/@') ||
        req.path.startsWith('/src/') ||
        req.path.startsWith('/node_modules/') ||
        /\.[a-z0-9]{1,8}$/i.test(req.path);
      const wantsDocument =
        accept.includes('text/html') ||
        accept.includes('application/xhtml') ||
        accept === '*/*' ||
        accept === '';

      if (looksLikeAssetOrInternal || !wantsDocument) {
        return next();
      }

      try {
        const rawTemplate = await fs.promises.readFile(path.resolve(process.cwd(), 'index.html'), 'utf8');
        const viteHtml = await vite.transformIndexHtml(req.originalUrl, rawTemplate);
        const { html: finalHtml, statusCode } = await transformHtmlForRequest(req, res, viteHtml, { isProd: false });
        res.status(statusCode);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        return req.method === 'HEAD' ? res.end() : res.send(finalHtml);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        return next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const distAssetsDir = path.join(distDir, 'assets');
    const prodTemplatePromise = fs.promises.readFile(path.join(distDir, 'index.html'), 'utf8');

    app.use(
      express.static(distDir, {
        index: false,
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

    app.get('*', async (req, res) => {
      if (isMissingMachineFileRequest(req.path)) {
        return res.status(404).end();
      }
      try {
        const rawHtml = await prodTemplatePromise;
        const { html: finalHtml, statusCode } = await transformHtmlForRequest(req, res, rawHtml, {
          isProd: true,
          distAssetsDir,
        });
        res.status(statusCode);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        return res.send(finalHtml);
      } catch (err) {
        console.error('SSR HTML transform error:', err);
        if (!res.headersSent) return res.status(500).end();
      }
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

  // Start environment-scoped infrastructure telemetry collector (snapshots, rollups, cleanup)
  startMonitoringCollector();

  // Warm homepage cache & run idempotent catalog bootstrap concurrently so cold requests resolve quickly
  warmHomeCache().catch(() => {});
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

  // Graceful shutdown: flush buffered view increments & monitoring telemetry before container terminates
  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, flushing batched views & monitoring buffers and shutting down...`);
    await Promise.allSettled([flushPendingViews(), flushMonitoringBuffers()]);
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
