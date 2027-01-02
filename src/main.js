import './index.css';
import {
  apiFetch,
  esc,
  getCurrentUrlKey,
  invalidateClientCache,
  loadGlobalCatalogMeta,
  loadStoredSessionToken,
  logoutAll,
  navigateTo,
  notifyStore,
  openImageLightbox,
  refreshCurrentUser,
  renderRecoveryCardHtml,
  showToast,
  store,
  subscribeStore,
  syncContentLikeStateInDom,
  updatePageSeo,
} from './js/api.js';
import {
  consumeFirebaseRedirectResult,
  formatFirebaseAuthError,
  hasPendingFirebaseRedirect,
  hasStoredFirebaseHint,
  isFirebaseCancellationError,
  signOutFirebase,
  subscribeFirebaseAuth,
} from './js/firebase.js';

import {
  getFriendlyChunkErrorMessage,
  importChunkWithRecovery,
  installGlobalChunkErrorHandlers,
  isChunkLoadError,
  wireChunkRecoveryActions,
} from './js/chunk-loader.js';

// Route-level dynamic code splitting caches (loads Admin, Creator Studio, Reader, Auth, Login, Search, Tracker strictly on demand)
let loadedPublicMod = null;
let loadedReaderMod = null;
let loadedAuthMod = null;
let loadedLoginMod = null;
let loadedTrackerMod = null;
let trackerPromise = null;

const loadPublicPages = () =>
  loadedPublicMod
    ? Promise.resolve(loadedPublicMod)
    : importChunkWithRecovery(() => import('./js/pages-public.js'), { moduleName: 'pages-public' }).then(
        (m) => (loadedPublicMod = m)
      );
const loadReaderPages = () =>
  loadedReaderMod
    ? Promise.resolve(loadedReaderMod)
    : importChunkWithRecovery(() => import('./js/pages-reader.js'), { moduleName: 'pages-reader' }).then(
        (m) => (loadedReaderMod = m)
      );
const loadAuthUserPages = () =>
  loadedAuthMod
    ? Promise.resolve(loadedAuthMod)
    : importChunkWithRecovery(() => import('./js/pages-auth-user.js'), { moduleName: 'pages-auth-user' }).then(
        (m) => (loadedAuthMod = m)
      );
const loadLoginPages = () =>
  loadedLoginMod
    ? Promise.resolve(loadedLoginMod)
    : importChunkWithRecovery(() => import('./js/page-login.js'), { moduleName: 'page-login' }).then(
        (m) => (loadedLoginMod = m)
      );
const loadCreatorPages = () =>
  importChunkWithRecovery(() => import('./js/pages-creator.js'), { moduleName: 'pages-creator' });
const loadAdminPages = () =>
  importChunkWithRecovery(() => import('./js/pages-admin.js'), { moduleName: 'pages-admin' });

function ensureTrackerStarted() {
  if (!store.user) return null;
  if (loadedTrackerMod) return Promise.resolve(loadedTrackerMod);
  if (!trackerPromise) {
    trackerPromise = importChunkWithRecovery(() => import('./js/tracker.js'), {
      moduleName: 'tracker',
      maxRetries: 1,
      allowAutoReload: false,
    })
      .then((m) => {
        loadedTrackerMod = m;
        m.startActivityTracker();
        return m;
      })
      .catch(() => {
        trackerPromise = null;
        return null;
      });
  }
  return trackerPromise;
}

function notifyLazyTrackerRoute(path, title) {
  if (!store.user) return;
  const p = ensureTrackerStarted();
  p?.then((m) => m?.notifyRouteChange?.(path, title));
}

function attachLazySmartSearch({ formEl, inputEl, dropdownAlign, minDropdownWidthClass }) {
  if (!formEl || !inputEl) return () => {};
  let active = true;
  let bound = false;
  let cleanup = null;

  const activate = () => {
    if (!active || bound) return;
    bound = true;
    importChunkWithRecovery(() => import('./js/smart-search.js'), {
      moduleName: 'smart-search',
      maxRetries: 1,
      allowAutoReload: false,
    })
      .then(({ attachSmartSearch }) => {
        if (!active || !formEl.isConnected || !inputEl.isConnected) return;
        cleanup = attachSmartSearch({ formEl, inputEl, dropdownAlign, minDropdownWidthClass });
      })
      .catch(() => {
        bound = false;
      });
  };

  inputEl.addEventListener('focus', activate, { once: true });
  inputEl.addEventListener('input', activate, { once: true });
  return () => {
    active = false;
    inputEl.removeEventListener('focus', activate);
    inputEl.removeEventListener('input', activate);
    if (typeof cleanup === 'function') cleanup();
  };
}

const routeScrollPositions = new Map();
let lastHashKey = typeof window !== 'undefined' ? getCurrentUrlKey() : '/';
let activePasswordResetToken = '';
let headerSearchCleanup = null;
let lastHeaderSignature = '';
let globalNavInitialized = false;

// ===== REAL BROWSER WEB VITALS & SPA TRANSITION TELEMETRY =====
let hasCompletedInitialRouteRender = false;
const spaTelemetryCooldowns = new Map();

function postTelemetryVitals(payload) {
  try {
    const body = JSON.stringify(payload);
    if (navigator.sendBeacon) {
      const blob = new Blob([body], { type: 'application/json' });
      navigator.sendBeacon('/api/telemetry/vitals', blob);
      return;
    }
    fetch('/api/telemetry/vitals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {}
}

function initHardLoadWebVitals() {
  if (typeof window === 'undefined' || typeof PerformanceObserver === 'undefined') return;
  const hardLoadRoute = getRoutePath();
  let fcpMs = null;
  let lcpMs = null;
  const interactionMaxById = new Map();
  let sent = false;

  const observeType = (type, cb) => {
    try {
      if (
        Array.isArray(PerformanceObserver.supportedEntryTypes) &&
        !PerformanceObserver.supportedEntryTypes.includes(type)
      ) {
        return null;
      }
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) cb(entry);
      });
      obs.observe(type === 'event' ? { type, buffered: true, durationThreshold: 40 } : { type, buffered: true });
      return obs;
    } catch {
      return null;
    }
  };

  const paintObs = observeType('paint', (entry) => {
    if (entry.name === 'first-contentful-paint') {
      fcpMs = Math.round(entry.startTime);
    }
  });
  const lcpObs = observeType('largest-contentful-paint', (entry) => {
    lcpMs = Math.round(entry.startTime);
  });
  const eventObs = observeType('event', (entry) => {
    const id = entry.interactionId;
    if (!id || id <= 0) return;
    const prev = interactionMaxById.get(id) || 0;
    if (entry.duration > prev) {
      interactionMaxById.set(id, entry.duration);
    }
  });

  const computeLifecycleInp = () => {
    if (interactionMaxById.size === 0) return null;
    const values = Array.from(interactionMaxById.values()).sort((a, b) => b - a);
    const idx = Math.min(values.length - 1, Math.floor(values.length * 0.02));
    return Math.round(values[idx]);
  };

  const flushHardLoadVitals = () => {
    if (sent) return;
    sent = true;
    try {
      paintObs?.disconnect();
      lcpObs?.disconnect();
      eventObs?.disconnect();
    } catch {}

    const nav = performance.getEntriesByType?.('navigation')?.[0];
    const ttfbMs =
      nav && nav.responseStart > 0 && nav.requestStart >= 0
        ? Math.round(Math.max(0, nav.responseStart - nav.requestStart))
        : null;
    const loadMs =
      nav && nav.loadEventEnd > 0 && nav.fetchStart >= 0
        ? Math.round(Math.max(0, nav.loadEventEnd - nav.fetchStart))
        : null;

    postTelemetryVitals({
      type: 'hard_load',
      route: hardLoadRoute,
      ttfbMs,
      fcpMs,
      lcpMs,
      inpMs: computeLifecycleInp(),
      loadMs,
    });
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushHardLoadVitals();
  });
  window.addEventListener('pagehide', flushHardLoadVitals, { once: true });
}

function reportSpaTransition(routePath, renderMs) {
  const now = Date.now();
  const prev = spaTelemetryCooldowns.get(routePath) || 0;
  if (now - prev < 5000) return;
  spaTelemetryCooldowns.set(routePath, now);
  postTelemetryVitals({
    type: 'spa_transition',
    route: routePath,
    spaRenderMs: Math.max(0, Math.round(renderMs)),
  });
}

function captureAndScrubPasswordResetToken() {
  const pathName = window.location.pathname;
  const hashRaw = window.location.hash || '';
  const searchQs = new URLSearchParams(window.location.search || '');
  const hashQueryIdx = hashRaw.indexOf('?');
  const hashQs =
    hashQueryIdx !== -1 ? new URLSearchParams(hashRaw.slice(hashQueryIdx + 1)) : new URLSearchParams();

  const token = (searchQs.get('token') || hashQs.get('token') || '').trim();
  const isResetPath =
    pathName === '/reset-password' ||
    pathName === '/reset-password/' ||
    hashRaw.startsWith('#/reset-password');

  if (token && isResetPath) {
    activePasswordResetToken = token;
    try {
      window.history.replaceState(null, '', '/#/reset-password');
    } catch {}
  } else if ((pathName === '/reset-password' || pathName === '/reset-password/') && !hashRaw) {
    try {
      window.history.replaceState(null, '', '/#/reset-password');
    } catch {}
  }
}

function applyReferrerPolicyForRoute(path) {
  let meta = document.querySelector('meta[name="referrer"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'referrer');
    document.head.appendChild(meta);
  }
  meta.setAttribute(
    'content',
    path === '/reset-password' ? 'no-referrer' : 'strict-origin-when-cross-origin'
  );
}

function getRoutePath() {
  const hash = window.location.hash || '';
  if (hash.startsWith('#/')) {
    const raw = hash.replace(/^#/, '') || '/';
    const [pathPart] = raw.split('?');
    return pathPart.replace(/\/+$/, '') || '/';
  }
  return window.location.pathname.replace(/\/+$/, '') || '/';
}

const KNOWN_PUBLIC_EXACT_ROUTES = new Set([
  '/',
  '/explore',
  '/notes',
  '/study-materials',
  '/pdf-library',
  '/articles',
  '/videos',
  '/poems-stories',
  '/categories',
  '/creators',
  '/login',
  '/signup',
  '/verify-otp',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/about',
  '/contact',
  '/terms',
  '/privacy',
  '/copyright',
]);

function isPrivateRoute(path) {
  return (
    path === '/complete-profile' ||
    path === '/become-creator' ||
    path === '/dashboard' ||
    path.startsWith('/dashboard/') ||
    path === '/creator' ||
    path.startsWith('/creator/') ||
    path === '/admin' ||
    path.startsWith('/admin/')
  );
}

// Public discovery & content summary policy: Home, Search/Explore, Categories, Content Summary Detail, Auth, and Legal pages are open to browse.
// Full study bodies/files/paid unlocks, Dashboard, Creator Studio, and Admin Console require verified authentication.
function isPublicRoute(path) {
  if (path === '/' || path === '') return true;
  if (path.startsWith('/content/') && path.length > '/content/'.length) return true;
  if (path.startsWith('/creator-profile/') && path.length > '/creator-profile/'.length) return true;
  return KNOWN_PUBLIC_EXACT_ROUTES.has(path);
}

function isKnownRoute(path) {
  return isPublicRoute(path) || isPrivateRoute(path);
}

function toggleTheme() {
  const isDark = document.documentElement.classList.toggle('dark');
  try {
    localStorage.setItem('sp_theme', isDark ? 'dark' : 'light');
  } catch {}
  renderHeaderAndFooter();
}

function renderBrandSvg(sizeCls = 'w-9 h-8 sm:w-11 sm:h-9', widthAttr = 36, heightAttr = 32) {
  return `
    <svg class="${sizeCls} shrink-0" width="${widthAttr}" height="${heightAttr}" viewBox="0 0 76 62" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <defs>
        <linearGradient id="spCapGrad" x1="8" y1="6" x2="66" y2="30" gradientUnits="userSpaceOnUse">
          <stop stop-color="#3563E9"/>
          <stop offset="1" stop-color="#6B21E8"/>
        </linearGradient>
        <linearGradient id="spBookL" x1="12" y1="30" x2="38" y2="56" gradientUnits="userSpaceOnUse">
          <stop stop-color="#3B82F6"/>
          <stop offset="1" stop-color="#6366F1"/>
        </linearGradient>
        <linearGradient id="spBookR" x1="38" y1="30" x2="64" y2="56" gradientUnits="userSpaceOnUse">
          <stop stop-color="#7C3AED"/>
          <stop offset="1" stop-color="#A855F7"/>
        </linearGradient>
      </defs>
      <path d="M38 6L6 20L38 33L70 20L38 6Z" fill="url(#spCapGrad)"/>
      <path d="M18 27V38C18 42.5 27 46 38 46C49 46 58 42.5 58 38V27L38 35.5L18 27Z" fill="#2563EB" fill-opacity="0.9"/>
      <path d="M65 22V35" stroke="#F59E0B" stroke-width="3" stroke-linecap="round"/>
      <circle cx="65" cy="37" r="3" fill="#F59E0B"/>
      <path d="M10 39C20 35.5 30 37.5 38 43.5V56C30 50.5 20 49 10 52V39Z" fill="url(#spBookL)"/>
      <path d="M66 39C56 35.5 46 37.5 38 43.5V56C46 50.5 56 49 66 52V39Z" fill="url(#spBookR)"/>
      <path d="M15 43C22 40.8 29.5 42 35.5 46.2" stroke="white" stroke-opacity="0.7" stroke-width="2" stroke-linecap="round"/>
      <path d="M61 43C54 40.8 46.5 42 40.5 46.2" stroke="white" stroke-opacity="0.7" stroke-width="2" stroke-linecap="round"/>
    </svg>
  `;
}

function renderHeaderHtml() {
  const user = store.user;
  const isDark = document.documentElement.classList.contains('dark');
  const route = getRoutePath();

  const navLinks = [
    {
      href: '/',
      label: 'Home',
      active: route === '/',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"/>',
    },
    {
      href: '/notes',
      label: 'Notes',
      active: route === '/notes',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>',
    },
    {
      href: '/videos',
      label: 'Lectures',
      active: route === '/videos',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z"/><path stroke-linecap="round" stroke-linejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>',
    },
    {
      href: '/articles',
      label: 'Articles',
      active: route === '/articles',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"/>',
    },
    {
      href: '/poems-stories',
      label: 'Stories',
      active: route === '/poems-stories',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/>',
    },
    ...(user?.role === 'admin'
      ? [
          {
            href: '#/admin',
            label: 'Admin',
            active: route.startsWith('/admin'),
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/>',
          },
        ]
      : user?.role === 'creator'
      ? [
          {
            href: '#/creator',
            label: 'Studio',
            active: route.startsWith('/creator'),
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"/>',
          },
        ]
      : [
          {
            href: '/creators',
            label: 'Community',
            active: route.startsWith('/creators'),
            icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"/>',
          },
        ]),
  ];

  const themeIcon = isDark
    ? `<svg class="w-4 h-4" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`
    : `<svg class="w-4 h-4" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>`;

  const headerAvatarHtml = user?.avatarUrl
    ? `<span class="w-6 h-6 rounded-full overflow-hidden bg-[#5a1fd8] dark:bg-sky-500 text-white dark:text-slate-950 font-bold text-[11px] flex items-center justify-center shrink-0"><img src="${esc(user.avatarUrl)}" alt="${esc(user.name)}" referrerpolicy="no-referrer" class="w-full h-full object-cover" data-sp-img-fallback="sibling" /><span style="display:none" class="w-full h-full items-center justify-center">${esc(user.name.slice(0, 1).toUpperCase())}</span></span>`
    : `<span class="w-6 h-6 rounded-full bg-[#5a1fd8] dark:bg-sky-500 text-white dark:text-slate-950 font-bold text-[11px] flex items-center justify-center shrink-0">${esc((user?.name || 'U').slice(0, 1).toUpperCase())}</span>`;

  const rightAction = user
    ? `
      <div class="relative flex items-center gap-1.5 sm:gap-2 shrink-0">
        <button type="button" id="mobile-search-trigger" aria-label="Search resources"
          class="xl:hidden w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-white/90 dark:bg-slate-800 border border-indigo-100 dark:border-slate-700 text-[#0f0f4d] dark:text-slate-200 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
        </button>
        <button type="button" id="theme-toggle-btn" aria-label="Toggle light and dark theme" title="${isDark ? 'Switch to light mode' : 'Switch to dark mode'}"
          class="hidden sm:flex min-w-[38px] min-h-[38px] 2xl:min-w-[40px] 2xl:min-h-[40px] items-center justify-center rounded-full text-slate-600 dark:text-white hover:bg-indigo-50 dark:hover:bg-slate-800 transition-colors shrink-0">
          ${themeIcon}
        </button>
        <button type="button" id="user-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-controls="user-menu-dropdown" class="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-2.5 2xl:px-3 py-1 sm:py-1.5 min-h-[34px] sm:min-h-[38px] 2xl:min-h-[40px] rounded-full border border-indigo-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-indigo-50/70 dark:hover:bg-slate-800 text-xs font-semibold text-[#0f0f4d] dark:text-white transition-colors whitespace-nowrap shrink-0">
          ${headerAvatarHtml}
          <span class="hidden sm:inline max-w-[96px] 2xl:max-w-[116px] truncate">${esc(user.name)}</span>
          ${user.unreadNotifications > 0 ? `<span class="font-mono text-[10px] text-amber-700 dark:text-amber-400">(${user.unreadNotifications})</span>` : ''}
        </button>
        <div id="user-menu-dropdown" role="menu" aria-label="Account menu" class="hidden absolute right-0 top-11 sm:top-12 w-60 rounded-xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 shadow-xl py-2 z-50 text-sm">
          <div class="px-4 py-2 border-b border-slate-100 dark:border-slate-800">
            <div class="font-semibold text-xs text-slate-900 dark:text-white truncate">${esc(user.name)}</div>
            <div class="text-[11px] text-slate-600 dark:text-slate-400 truncate">${user.username ? `@${esc(user.username)}` : esc(user.email)}</div>
            ${user.publicUid ? `<div class="text-[10px] font-mono text-slate-600 dark:text-slate-400 mt-0.5">UID: ${esc(user.publicUid)}</div>` : ''}
          </div>
          <a href="#/dashboard" class="block px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800">Reader Dashboard</a>
          <a href="#/dashboard/settings" class="block px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800">My Profile &amp; UID</a>
          <a href="#/dashboard/library" class="block px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800">My Library &amp; Purchases</a>
          <a href="#/dashboard/notifications" class="block px-4 py-2.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800">Notifications ${user.unreadNotifications > 0 ? `(${user.unreadNotifications})` : ''}</a>
          ${
            user.role === 'creator' || user.role === 'admin'
              ? `<a href="#/creator" class="block px-4 py-2.5 text-xs font-medium text-[#5a1fd8] dark:text-sky-400 hover:bg-slate-50 dark:hover:bg-slate-800">Creator Studio</a>`
              : `<a href="#/become-creator" class="block px-4 py-2.5 text-xs font-medium text-[#5a1fd8] dark:text-sky-400 hover:bg-slate-50 dark:hover:bg-slate-800">Become a Creator</a>`
          }
          ${user.role === 'admin' ? `<a href="#/admin" class="block px-4 py-2.5 text-xs font-semibold text-amber-700 dark:text-amber-400 hover:bg-slate-50 dark:hover:bg-slate-800">Admin Console</a>` : ''}
          <div class="mt-1 pt-1 border-t border-slate-100 dark:border-slate-800">
            <button type="button" id="nav-logout-btn" class="w-full text-left px-4 py-2.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-slate-50 dark:hover:bg-slate-800">Sign Out</button>
          </div>
        </div>
      </div>
    `
    : `
      <div class="flex items-center gap-1 sm:gap-1.5 xl:gap-2 shrink-0">
        <button type="button" id="mobile-search-trigger" aria-label="Search resources"
          class="xl:hidden w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-white/90 dark:bg-slate-800 border border-indigo-100 dark:border-slate-700 text-[#0f0f4d] dark:text-slate-200 flex items-center justify-center shrink-0">
          <svg class="w-4 h-4" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
        </button>
        <button type="button" id="theme-toggle-btn" aria-label="Toggle light and dark theme" title="${isDark ? 'Switch to light mode' : 'Switch to dark mode'}"
          class="hidden sm:flex min-w-[38px] min-h-[38px] 2xl:min-w-[40px] 2xl:min-h-[40px] items-center justify-center rounded-full text-slate-600 dark:text-white hover:bg-indigo-50 dark:hover:bg-slate-800 transition-colors shrink-0">
          ${themeIcon}
        </button>
        <!-- Mobile matches Image 1 (Login filled purple, Sign Up outlined); Desktop matches Image 2 (Login outlined, Sign Up filled purple) -->
        <a href="#/login" class="px-2.5 sm:px-3.5 2xl:px-4 py-1.5 min-h-[34px] sm:min-h-[38px] 2xl:min-h-[40px] inline-flex items-center justify-center text-[11px] sm:text-xs font-semibold rounded-full bg-[#5a1fd8] text-white lg:bg-white lg:text-[#5a1fd8] lg:border lg:border-[#5a1fd8] dark:lg:bg-slate-900 dark:lg:text-violet-300 dark:lg:border-violet-400 hover:opacity-95 transition-all whitespace-nowrap shrink-0">
          Login
        </a>
        <a href="#/signup" class="px-2.5 sm:px-4 2xl:px-5 py-1.5 min-h-[34px] sm:min-h-[38px] 2xl:min-h-[40px] inline-flex items-center justify-center text-[11px] sm:text-xs font-semibold rounded-full bg-white text-[#0f0f4d] border border-[#5a1fd8] lg:bg-[#5a1fd8] lg:text-white lg:border-transparent lg:shadow-[0_6px_14px_rgba(90,31,216,0.3)] dark:bg-slate-900 dark:text-white dark:lg:bg-violet-600 hover:opacity-95 transition-all whitespace-nowrap shrink-0">
          Sign Up
        </a>
      </div>
    `;

  return `
    <a href="#page-root" class="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[70] focus:px-4 focus:py-2 focus:rounded-lg focus:bg-[#0F2547] focus:text-white focus:text-xs focus:font-semibold focus:shadow-lg">Skip to main content</a>
    <header class="fixed top-0 inset-x-0 z-40 w-full max-w-full bg-[#eaf1ff]/95 dark:bg-[#0B1120]/95 backdrop-blur-md border-b border-indigo-100/90 dark:border-slate-800 shadow-[0_2px_10px_rgba(15,23,42,0.04)]">
      <div class="w-full max-w-[1440px] mx-auto px-2.5 sm:px-5 lg:px-6 xl:px-8 h-14 sm:h-[68px] flex items-center justify-between gap-1.5 sm:gap-3 xl:gap-4">
        <!-- Left Zone: Mobile Hamburger + Brand Logo & Wordmark -->
        <div class="flex items-center gap-1 sm:gap-2 min-w-0 lg:shrink-0">
          <button type="button" id="mobile-nav-btn" aria-label="Toggle navigation menu" aria-expanded="false" aria-controls="mobile-nav-drawer" class="lg:hidden w-8 h-8 sm:w-10 sm:h-10 flex items-center justify-center rounded-lg text-[#0f0f4d] hover:bg-white/70 dark:bg-violet-200/20 dark:border dark:border-violet-200/30 dark:text-violet-50 dark:hover:bg-violet-200/30 shrink-0">
            <svg class="w-5 h-5" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16"/></svg>
          </button>
          <a href="/" class="flex items-center gap-1.5 sm:gap-2 whitespace-nowrap min-w-0 lg:shrink-0">
            ${renderBrandSvg('w-7 h-6 sm:w-10 sm:h-8 lg:w-9 lg:h-7 xl:w-10 xl:h-8 2xl:w-11 2xl:h-9', 28, 24)}
            <div class="leading-none min-w-0">
              <div class="text-[15px] sm:text-[22px] lg:text-[19px] xl:text-[21px] 2xl:text-[23px] font-extrabold tracking-tight leading-none truncate">
                <span class="text-[#0f0f4d] dark:text-white lg:bg-gradient-to-r lg:from-[#3a1fc7] lg:to-[#7a2be2] lg:bg-clip-text lg:text-transparent dark:lg:from-sky-300 dark:lg:to-violet-400">Scholar</span><span class="text-[#5a1fd8] dark:text-violet-400 lg:bg-gradient-to-r lg:from-[#5a1fd8] lg:to-[#8b35e8] lg:bg-clip-text lg:text-transparent dark:lg:from-violet-400 dark:lg:to-fuchsia-400">Press</span>
              </div>
              <span class="block text-[8.5px] sm:text-[10.5px] lg:text-[9.5px] xl:text-[10.5px] font-semibold text-[#1b1b3a] dark:text-slate-300 mt-0.5 tracking-tight truncate">Learn. Create. Share. Earn.</span>
            </div>
          </a>
        </div>

        <!-- Center Zone: Desktop Navigation -->
        <nav aria-label="Primary navigation" class="hidden lg:flex items-center lg:gap-0.5 xl:gap-1 2xl:gap-1.5 min-w-0 text-[12.5px] 2xl:text-[13px] font-medium">
          ${navLinks
            .map(
              (l) => `
            <a href="${l.href}" class="inline-flex items-center gap-1 2xl:gap-1.5 lg:px-2.5 xl:px-2.5 2xl:px-3.5 py-1.5 min-h-[38px] 2xl:min-h-[40px] rounded-full whitespace-nowrap shrink-0 transition-all ${
              l.active
                ? 'bg-[#5a1fd8] text-white font-semibold shadow-[0_6px_14px_rgba(90,31,216,0.3)]'
                : 'text-[#1b1b3a] dark:text-slate-200 hover:bg-white/75 dark:hover:bg-slate-800/80'
            }"${l.active ? ' aria-current="page"' : ''}>
              <svg class="w-3.5 h-3.5 shrink-0 hidden xl:inline" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">${l.icon}</svg>
              <span>${esc(l.label)}</span>
            </a>
          `
            )
            .join('')}
        </nav>

        <!-- Right Zone: Desktop Compact Search + Auth / User Controls -->
        <div class="flex items-center gap-1.5 sm:gap-2 xl:gap-2.5 shrink-0">
          <form id="header-search-form" role="search" class="hidden xl:flex items-center bg-white rounded-full h-10 2xl:h-11 xl:w-44 2xl:w-56 pl-3.5 2xl:pl-4 pr-2 2xl:pr-3 border border-indigo-100 shadow-[0_3px_10px_rgba(80,80,160,0.08)] shrink-0">
            <input type="search" id="header-search-input" aria-label="Search notes, lectures, and resources" placeholder="Search notes, lectures..." class="flex-1 min-w-0 bg-white border-0 outline-none text-xs text-slate-900 placeholder:text-slate-800" />
            <button type="submit" aria-label="Search" class="min-w-[34px] min-h-[34px] flex items-center justify-center text-slate-700 hover:text-[#5a1fd8] shrink-0">
              <svg class="w-4 h-4" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
            </button>
          </form>
          ${rightAction}
        </div>
      </div>

      <!-- Mobile Navigation Drawer -->
      <div id="mobile-nav-drawer" class="hidden lg:hidden border-t border-indigo-100 dark:border-slate-800 bg-white dark:bg-[#0B1120] px-4 py-3 space-y-1 text-sm max-h-[calc(100vh-3.75rem)] overflow-y-auto shadow-lg">
        ${navLinks
          .map(
            (l) =>
              `<a href="${l.href}" class="mobile-nav-link flex items-center gap-2.5 min-h-[44px] px-3 rounded-xl font-medium ${
                l.active
                  ? 'bg-[#efe8ff] dark:bg-violet-950/60 text-[#5a1fd8] dark:text-violet-300 font-semibold'
                  : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
              }">
                <svg class="w-4 h-4 shrink-0" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">${l.icon}</svg>
                <span>${esc(l.label)}</span>
              </a>`
          )
          .join('')}
        <div class="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800 grid grid-cols-2 gap-1.5 text-xs">
          <a href="/explore" class="mobile-nav-link flex items-center min-h-[40px] px-3 rounded-lg bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-medium">Explore All</a>
          <a href="/categories" class="mobile-nav-link flex items-center min-h-[40px] px-3 rounded-lg bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-medium">Categories</a>
          <a href="/pdf-library" class="mobile-nav-link flex items-center min-h-[40px] px-3 rounded-lg bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200 font-medium">PDF Library</a>
          <button type="button" id="mobile-drawer-theme-btn" class="flex items-center gap-1.5 min-h-[40px] px-3 rounded-lg bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-white font-medium text-left">
            ${themeIcon}<span>${isDark ? 'Light Mode' : 'Dark Mode'}</span>
          </button>
        </div>
        ${
          user
            ? `<div class="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800 space-y-1">
                <a href="#/dashboard" class="mobile-nav-link flex items-center min-h-[44px] px-3 rounded-lg text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800">Reader Dashboard</a>
                ${user.role === 'creator' || user.role === 'admin' ? `<a href="#/creator" class="mobile-nav-link flex items-center min-h-[44px] px-3 rounded-lg font-semibold text-[#5a1fd8] dark:text-sky-400 hover:bg-slate-100 dark:hover:bg-slate-800">Creator Studio</a>` : `<a href="#/become-creator" class="mobile-nav-link flex items-center min-h-[44px] px-3 rounded-lg font-semibold text-[#5a1fd8] dark:text-sky-400 hover:bg-slate-100 dark:hover:bg-slate-800">Become a Creator</a>`}
                ${user.role === 'admin' ? `<a href="#/admin" class="mobile-nav-link flex items-center min-h-[44px] px-3 rounded-lg font-semibold text-amber-700 dark:text-amber-400 hover:bg-slate-100 dark:hover:bg-slate-800">Admin Console</a>` : ''}
              </div>`
            : `<div class="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800 flex gap-2">
                <a href="#/login" class="mobile-nav-link flex-1 flex items-center justify-center min-h-[44px] rounded-full bg-[#5a1fd8] text-white font-semibold text-xs">Login</a>
                <a href="#/signup" class="mobile-nav-link flex-1 flex items-center justify-center min-h-[44px] rounded-full border border-[#5a1fd8] text-[#5a1fd8] dark:text-violet-300 font-semibold text-xs">Sign Up</a>
              </div>`
        }
      </div>
    </header>
    <div id="sp-header-spacer" class="h-14 sm:h-[68px] w-full shrink-0" aria-hidden="true"></div>
  `;
}

function renderMobileBottomNavHtml() {
  const user = store.user;
  const route = getRoutePath();
  const earnHref = user?.role === 'creator' || user?.role === 'admin' ? '#/creator' : '#/become-creator';
  const profileHref = user ? '#/dashboard/settings' : '#/signup';

  const items = [
    {
      href: '/',
      label: 'Home',
      active: route === '/',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"/>',
    },
    {
      href: '/explore',
      label: 'Explore',
      active: ['/explore', '/notes', '/videos', '/articles', '/poems-stories', '/pdf-library', '/categories'].includes(route),
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/><path stroke-linecap="round" stroke-linejoin="round" d="M14.828 9.172l-2.121 4.243-4.243 2.121 2.121-4.243 4.243-2.121z"/>',
    },
    {
      href: earnHref,
      label: 'Earn',
      active: route.startsWith('/creator') || route === '/become-creator',
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M8 21h8m-4-4v4m-5-9a5 5 0 0010 0V5H7v7zm10-5h2a2 2 0 010 4h-2M7 7H5a2 2 0 000 4h2"/>',
    },
    {
      href: profileHref,
      label: 'Profile',
      active: route.startsWith('/dashboard') || route === '/login' || route === '/signup' || route.startsWith('/admin'),
      icon: '<path stroke-linecap="round" stroke-linejoin="round" d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z"/>',
    },
  ];

  return `
    <nav aria-label="Mobile Bottom Navigation" class="md:hidden fixed bottom-0 inset-x-0 z-40 h-14 bg-white/95 dark:bg-[#0B1120]/95 backdrop-blur border-t border-indigo-100 dark:border-slate-800 shadow-[0_-4px_18px_rgba(30,30,90,0.08)] grid grid-cols-4">
        ${items
          .map(
            (item) => `
        <a href="${item.href}" class="relative flex flex-col items-center justify-center gap-0.5 text-[11px] font-semibold transition-colors ${
          item.active
            ? 'text-[#5a1fd8] dark:text-violet-400'
            : 'text-slate-600 dark:text-slate-400 hover:text-[#0f0f4d] dark:hover:text-white'
        }">
          <svg class="w-5 h-5" width="20" height="20" fill="${item.active && item.label === 'Home' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="${item.active ? '2.2' : '1.9'}" viewBox="0 0 24 24">${item.icon}</svg>
          <span class="leading-none">${item.label}</span>
          ${item.active ? `<span class="absolute bottom-0 left-1/2 -translate-x-1/2 w-12 h-[3px] rounded-t-full bg-[#5a1fd8] dark:bg-violet-400"></span>` : ''}
        </a>
      `
          )
          .join('')}
    </nav>
  `;
}

function renderFooterHtml() {
  return `
    <footer class="mt-auto bg-white dark:bg-[#0F172A] border-t border-slate-200 dark:border-slate-800 pb-16 md:pb-0">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-7 sm:py-9">
        <div class="grid grid-cols-2 md:grid-cols-4 gap-6 sm:gap-8 text-sm">
          <div class="col-span-2 md:col-span-1">
            <a href="/" class="font-display text-xl font-bold text-[#0f0f4d] dark:text-white">ScholarPress</a>
            <p class="text-xs text-slate-600 dark:text-slate-400 mt-2 leading-relaxed">
              An open-access and monetized educational publishing marketplace for study notes, PDFs, research papers, lectures, poems, and stories.
            </p>
          </div>
          <div>
            <div class="text-xs font-semibold text-slate-900 dark:text-white mb-2">Library</div>
            <ul class="space-y-0.5 text-xs text-slate-600 dark:text-slate-400">
              <li><a href="/explore" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Explore All Content</a></li>
              <li><a href="/notes" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Educational Notes</a></li>
              <li><a href="/pdf-library" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">PDF Library</a></li>
              <li><a href="/articles" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Articles &amp; Papers</a></li>
              <li><a href="/videos" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Video Lectures</a></li>
              <li><a href="/poems-stories" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Poems &amp; Stories</a></li>
            </ul>
          </div>
          <div>
            <div class="text-xs font-semibold text-slate-900 dark:text-white mb-2">Publishing</div>
            <ul class="space-y-0.5 text-xs text-slate-600 dark:text-slate-400">
              <li><a href="#/become-creator" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Become a Creator</a></li>
              <li><a href="/creators" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Creator Directory</a></li>
              <li><a href="/categories" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Categories &amp; Subjects</a></li>
              <li><a href="/about" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">About Us</a></li>
              <li><a href="/contact" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Contact Editorial Desk</a></li>
            </ul>
          </div>
          <div class="col-span-2 sm:col-span-1">
            <div class="text-xs font-semibold text-slate-900 dark:text-white mb-2">Policies &amp; Safeguards</div>
            <ul class="space-y-0.5 text-xs text-slate-600 dark:text-slate-400">
              <li><a href="/terms" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Terms &amp; Creator Agreement</a></li>
              <li><a href="/privacy" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Privacy Policy</a></li>
              <li><a href="/copyright" class="inline-flex items-center min-h-[28px] py-0.5 leading-snug hover:text-[#5a1fd8] dark:hover:text-white">Copyright &amp; Refund Policy</a></li>
            </ul>
          </div>
        </div>
        <div class="mt-6 pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400 text-center sm:text-left">
          <span>© ${new Date().getFullYear()} ScholarPress Publishing Platform. All rights reserved.</span>
          <span>INR Payments powered by modular Razorpay architecture</span>
        </div>
      </div>
    </footer>
  `;
}

function computeHeaderSignature() {
  const user = store.user;
  const isDark = document.documentElement.classList.contains('dark') ? '1' : '0';
  const route = getRoutePath();
  const userSig = user
    ? `${user.id}:${user.role}:${user.name}:${user.username || ''}:${user.publicUid || ''}:${user.avatarUrl || ''}:${user.unreadNotifications || 0}`
    : 'guest';
  return `${userSig}|${isDark}|${route}`;
}

function renderShell() {
  const shell = document.getElementById('app-shell');
  if (!shell) return;
  lastHeaderSignature = computeHeaderSignature();
  const route = getRoutePath();

  const existingHeaderSlot = document.getElementById('site-header-slot');
  const existingPageRoot = document.getElementById('page-root');
  if (existingHeaderSlot && existingPageRoot) {
    existingHeaderSlot.innerHTML = renderHeaderHtml();
    if (route !== '/' && route !== '/login' && !existingPageRoot.querySelector('#sp-ssr-explore-boot')) {
      existingPageRoot.innerHTML = '';
    }
    if (!document.getElementById('site-footer-slot')) {
      existingPageRoot.insertAdjacentHTML(
        'afterend',
        `<div id="site-footer-slot">${renderFooterHtml()}</div><div id="mobile-bottom-nav-slot">${renderMobileBottomNavHtml()}</div>`
      );
    }
    wireHeaderEvents();
    return;
  }

  const existingSsrBoot = route === '/' ? document.getElementById('sp-ssr-boot') : null;
  if (existingSsrBoot && existingSsrBoot.parentNode) {
    existingSsrBoot.parentNode.removeChild(existingSsrBoot);
  }
  shell.innerHTML = `
    <div id="site-header-slot">${renderHeaderHtml()}</div>
    <main id="page-root" class="flex-1 w-full min-w-0 min-h-[calc(100dvh-3.5rem)] sm:min-h-[calc(100dvh-68px)]"></main>
    <div id="site-footer-slot">${renderFooterHtml()}</div>
    <div id="mobile-bottom-nav-slot">${renderMobileBottomNavHtml()}</div>
  `;
  if (existingSsrBoot) {
    const pageRoot = document.getElementById('page-root');
    if (pageRoot) pageRoot.appendChild(existingSsrBoot);
  }
  wireHeaderEvents();
}

function renderHeaderAndFooter(force = false) {
  const nextSig = computeHeaderSignature();
  if (!force && nextSig === lastHeaderSignature) return;
  lastHeaderSignature = nextSig;

  const h = document.getElementById('site-header-slot');
  if (h) {
    h.innerHTML = renderHeaderHtml();
    wireHeaderEvents();
  }
  const b = document.getElementById('mobile-bottom-nav-slot');
  if (b) {
    b.innerHTML = renderMobileBottomNavHtml();
  }
}

function initGlobalNavigation() {
  if (globalNavInitialized) return;
  globalNavInitialized = true;

  // Activate any non-blocking stylesheets safely without inline onload handlers
  document.querySelectorAll('link[data-sp-async-style="1"]').forEach((lnk) => {
    if (lnk.media === 'print') {
      if (lnk.sheet) lnk.media = 'all';
      else lnk.addEventListener('load', () => { lnk.media = 'all'; }, { once: true });
    }
  });

  // CSP-safe delegated image error fallback handler (replaces inline onerror="")
  document.addEventListener(
    'error',
    (e) => {
      const target = e.target;
      if (!(target instanceof HTMLImageElement)) return;
      const mode = target.dataset.spImgFallback;
      if (!mode) return;
      if (mode === 'cover-picture') {
        if (!target.dataset.retried && target.dataset.fullSrc && target.src !== target.dataset.fullSrc) {
          target.dataset.retried = '1';
          target.src = target.dataset.fullSrc;
          return;
        }
        const pic = target.closest('picture');
        if (pic) {
          pic.style.display = 'none';
          if (pic.nextElementSibling instanceof HTMLElement) {
            pic.nextElementSibling.style.display = 'flex';
          }
        }
      } else if (mode === 'sibling') {
        target.style.display = 'none';
        if (target.nextElementSibling instanceof HTMLElement) {
          target.nextElementSibling.style.display = 'flex';
        }
      } else if (mode === 'hide') {
        target.style.display = 'none';
      }
    },
    true
  );

  // Keyboard Escape support for mobile drawer and account dropdown
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const menuDrop = document.getElementById('user-menu-dropdown');
    const menuBtn = document.getElementById('user-menu-btn');
    if (menuDrop && !menuDrop.classList.contains('hidden')) {
      menuDrop.classList.add('hidden');
      menuBtn?.setAttribute('aria-expanded', 'false');
      menuBtn?.focus();
    }
    const mobileDrawer = document.getElementById('mobile-nav-drawer');
    const mobileBtn = document.getElementById('mobile-nav-btn');
    if (mobileDrawer && !mobileDrawer.classList.contains('hidden')) {
      mobileDrawer.classList.add('hidden');
      mobileBtn?.setAttribute('aria-expanded', 'false');
      mobileBtn?.focus();
    }
  });

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    const actionEl = target.closest('[data-sp-action]');
    if (actionEl) {
      const act = actionEl.getAttribute('data-sp-action');
      if (act === 'reload') {
        window.location.reload();
        return;
      }
      if (act === 'print') {
        window.print();
        return;
      }
      if (act === 'go-back') {
        e.preventDefault();
        if (window.history.length > 1) {
          window.history.back();
        } else {
          navigateTo('/');
        }
        return;
      }
      if (act === 'retry-route') {
        e.preventDefault();
        routeCurrentView();
        return;
      }
      if (act === 'stop-prop') {
        e.stopPropagation();
      }
    }

    const menuDrop = document.getElementById('user-menu-dropdown');
    const menuBtn = document.getElementById('user-menu-btn');
    if (menuDrop && !menuDrop.classList.contains('hidden')) {
      if (!target.closest('#user-menu-btn') && !target.closest('#user-menu-dropdown')) {
        menuDrop.classList.add('hidden');
        menuBtn?.setAttribute('aria-expanded', 'false');
      }
    }

    const mobileDrawer = document.getElementById('mobile-nav-drawer');
    const mobileBtn = document.getElementById('mobile-nav-btn');
    if (mobileDrawer && !mobileDrawer.classList.contains('hidden')) {
      if (!target.closest('#mobile-nav-drawer') && !target.closest('#mobile-nav-btn')) {
        mobileDrawer.classList.add('hidden');
        mobileBtn?.setAttribute('aria-expanded', 'false');
      }
    }

    const navAnchor = target.closest('a[href]');
    if (
      navAnchor &&
      !e.defaultPrevented &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      e.button === 0 &&
      !navAnchor.hasAttribute('download') &&
      (!navAnchor.target || navAnchor.target === '_self')
    ) {
      const targetHref = navAnchor.getAttribute('href') || '';
      const isHashNav = targetHref.startsWith('#/');
      const isCleanNav =
        targetHref.startsWith('/') &&
        !targetHref.startsWith('//') &&
        !targetHref.startsWith('/api/') &&
        !targetHref.startsWith('/assets/') &&
        !targetHref.startsWith('/uploads/');
      if (isHashNav || isCleanNav) {
        if (mobileDrawer && !mobileDrawer.classList.contains('hidden')) {
          mobileDrawer.classList.add('hidden');
          mobileBtn?.setAttribute('aria-expanded', 'false');
        }
        if (menuDrop && !menuDrop.classList.contains('hidden')) {
          menuDrop.classList.add('hidden');
          menuBtn?.setAttribute('aria-expanded', 'false');
        }
        if (isHashNav) {
          const currentHash = window.location.hash || '#/';
          if (targetHref === currentHash) {
            e.preventDefault();
            routeCurrentView();
          }
        } else if (isCleanNav) {
          e.preventDefault();
          navigateTo(targetHref);
        }
      }
    }
  });
}

function wireHeaderEvents() {
  if (typeof headerSearchCleanup === 'function') {
    headerSearchCleanup();
    headerSearchCleanup = null;
  }

  document.getElementById('theme-toggle-btn')?.addEventListener('click', toggleTheme);
  document.getElementById('mobile-drawer-theme-btn')?.addEventListener('click', toggleTheme);

  document.getElementById('mobile-search-trigger')?.addEventListener('click', () => {
    const exploreInput = document.getElementById('ex-q');
    const stickyBar = document.getElementById('home-sticky-search-bar');
    const stickyInput = document.getElementById('home-sticky-search-input');
    const heroInput = document.getElementById('hero-search-input');
    if (exploreInput) {
      exploreInput.focus();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else if (stickyBar && !stickyBar.classList.contains('hidden') && stickyInput) {
      stickyInput.focus();
    } else if (heroInput) {
      heroInput.focus();
      heroInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      navigateTo('/explore');
    }
  });

  const headerSearchForm = document.getElementById('header-search-form');
  const headerSearchInput = document.getElementById('header-search-input');
  headerSearchForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = headerSearchInput?.value.trim() || '';
    navigateTo(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore');
  });
  headerSearchCleanup = attachLazySmartSearch({
    formEl: headerSearchForm,
    inputEl: headerSearchInput,
    dropdownAlign: 'right',
    minDropdownWidthClass: 'w-[340px] sm:w-[390px] max-w-[calc(100vw-2rem)]',
  });

  const mobileBtn = document.getElementById('mobile-nav-btn');
  const mobileDrawer = document.getElementById('mobile-nav-drawer');
  mobileBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = mobileDrawer?.classList.toggle('hidden');
    mobileBtn.setAttribute('aria-expanded', String(!isHidden));
  });
  mobileDrawer?.querySelectorAll('.mobile-nav-link').forEach((link) => {
    link.addEventListener('click', () => {
      mobileDrawer.classList.add('hidden');
      mobileBtn?.setAttribute('aria-expanded', 'false');
    });
  });

  const menuBtn = document.getElementById('user-menu-btn');
  const menuDrop = document.getElementById('user-menu-dropdown');
  menuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = menuDrop?.classList.toggle('hidden');
    menuBtn.setAttribute('aria-expanded', String(!isHidden));
  });

  document.getElementById('nav-logout-btn')?.addEventListener('click', async () => {
    await logoutAll();
    showToast('Signed out.', 'info');
    navigateTo('/');
    routeCurrentView();
  });
}

let routeSeq = 0;
let activeRouteAbortController = null;

function syncRouteSeoMeta(path) {
  const routeSeoMap = {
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

  const privateMetaMap = {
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

  const privatePrefixes = [
    '/dashboard',
    '/creator',
    '/admin',
    '/login',
    '/signup',
    '/forgot-password',
    '/reset-password',
    '/verify-otp',
    '/verify-email',
    '/complete-profile',
    '/become-creator',
  ];

  const isPrivate = privatePrefixes.some((p) => path === p || path.startsWith(`${p}/`));
  const publicMeta = routeSeoMap[path];
  const privMeta = privateMetaMap[path];
  if (publicMeta) {
    updatePageSeo({ ...publicMeta, canonicalPath: path, robots: 'index, follow' });
  } else if (privMeta) {
    updatePageSeo({ ...privMeta, canonicalPath: path });
  } else if (isPrivate) {
    updatePageSeo({
      title: 'ScholarPress Account',
      description: 'Manage your ScholarPress library, creator studio, and account preferences.',
      canonicalPath: path,
      robots: 'noindex, nofollow',
    });
  } else if (isPublicRoute(path)) {
    updatePageSeo({ canonicalPath: path, robots: 'index, follow' });
  } else {
    updatePageSeo({
      title: 'Page Not Found | ScholarPress',
      description: 'The requested ScholarPress page could not be found.',
      canonicalPath: path,
      robots: 'noindex, nofollow',
    });
  }
}

async function routeCurrentView() {
  const mySeq = ++routeSeq;
  if (activeRouteAbortController) {
    try {
      activeRouteAbortController.abort();
    } catch {}
  }
  const routeController = new AbortController();
  activeRouteAbortController = routeController;
  const isStale = () => mySeq !== routeSeq || routeController.signal.aborted;
  const spaRenderStart = typeof performance !== 'undefined' ? performance.now() : 0;
  const isSpaTransition = hasCompletedInitialRouteRender;
  const main = document.getElementById('page-root');
  if (!main) return;

  try {
    captureAndScrubPasswordResetToken();
    const path = getRoutePath();
    applyReferrerPolicyForRoute(path);
    syncRouteSeoMeta(path);
    if (path !== '/reset-password') {
      activePasswordResetToken = '';
    }
    // Save previous route scroll position so navigating Back restores exact reading/feed position
    const nextUrlKey = getCurrentUrlKey();
    if (lastHashKey && lastHashKey !== nextUrlKey) {
      window.__spPrevRouteUrl = lastHashKey;
      window.__spPrevRouteHash = lastHashKey;
      routeScrollPositions.set(lastHashKey, window.scrollY);
    }
    lastHashKey = nextUrlKey;

    if (loadedReaderMod?.cleanupReaderProgress) {
      loadedReaderMod.cleanupReaderProgress();
    }
    if (loadedPublicMod?.cleanupExploreObservers) {
      loadedPublicMod.cleanupExploreObservers();
    }
    if (path !== '/verify-otp' && loadedAuthMod?.cleanupOtpVerificationTimer) {
      loadedAuthMod.cleanupOtpVerificationTimer();
    }
    if (path !== '/signup' && loadedAuthMod?.cleanupSignupPendingRequest) {
      loadedAuthMod.cleanupSignupPendingRequest();
    }
    renderHeaderAndFooter();

  if (!isKnownRoute(path)) {
    window.scrollTo({ top: 0 });
    main.innerHTML = renderRecoveryCardHtml({
      title: 'Page Not Found',
      message: 'The page you requested does not exist or may have been moved.',
      showRetry: false,
      showBack: true,
      catalogHref: '/explore',
      catalogLabel: 'Browse Catalog',
      homeHref: '/',
    });
    return;
  }

  // Strict frontend gate (backed by mandatory server-side HTTP 401 enforcement on every protected API)
  if (!isPublicRoute(path) && !store.user) {
    try {
      const intended = window.location.hash || `#${path}`;
      if (intended && !intended.startsWith('#/login') && !intended.startsWith('#/signup')) {
        sessionStorage.setItem('sp_post_login_redirect', intended);
      }
    } catch {}
    showToast('Please sign up or log in to explore, upload, and access full content.', 'info');
    window.location.hash = '#/signup';
    return;
  }

  const isExploreFeedRoute = [
    '/explore',
    '/notes',
    '/study-materials',
    '/pdf-library',
    '/articles',
    '/videos',
    '/poems-stories',
  ].includes(path);

  if (!isExploreFeedRoute) {
    window.scrollTo({ top: 0 });
  }

  if (!path.startsWith('/content/')) {
    const labelMap = {
      '/': 'Home Page',
      '/verify-otp': 'OTP Verification',
      '/forgot-password': 'Forgot Password',
      '/reset-password': 'Reset Password',
      '/explore': 'Explore Catalog',
      '/notes': 'Educational Notes',
      '/study-materials': 'Study Materials',
      '/pdf-library': 'PDF Library',
      '/articles': 'Articles & Essays',
      '/videos': 'Video Lectures',
      '/poems-stories': 'Poems & Stories',
      '/categories': 'Categories',
      '/creators': 'Creator Directory',
      '/dashboard': 'Reader Dashboard',
      '/dashboard/settings': 'Profile Settings',
      '/complete-profile': 'Complete Profile Setup',
      '/creator': 'Creator Studio',
      '/admin': 'Admin Console',
    };
    notifyLazyTrackerRoute(path, labelMap[path] || path);
  }

    if (path === '/' || path === '') {
      const { renderHomePage } = await loadPublicPages();
      if (isStale()) return;
      await renderHomePage(main, { isStale });
    } else if (path === '/explore') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(main, {}, { isStale });
    } else if (path === '/notes') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(
        main,
        {
          title: 'Educational Notes',
          subtitle: 'Annotated lecture notes, exam revision booklets, and chapter summaries.',
          contentType: 'Notes',
          lockType: true,
        },
        { isStale }
      );
    } else if (path === '/study-materials') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(
        main,
        {
          title: 'Study Materials',
          subtitle: 'Notes, PDF documents, e-books, tutorials, and research papers.',
          contentType: 'StudyMaterials',
          lockType: true,
        },
        { isStale }
      );
    } else if (path === '/pdf-library') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(
        main,
        {
          title: 'PDF Document Library',
          subtitle: 'Downloadable monographs, solved question sets, and academic handbooks.',
          contentType: 'PDF / Documents',
          lockType: true,
        },
        { isStale }
      );
    } else if (path === '/articles') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(
        main,
        {
          title: 'Articles & Essays',
          subtitle: 'Deep-dive explanatory articles and scholarly commentary.',
          contentType: 'Articles',
          lockType: true,
        },
        { isStale }
      );
    } else if (path === '/videos') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(
        main,
        {
          title: 'Video Lectures & Recorded Classes',
          subtitle: 'Recorded courses, conceptual walkthroughs, and tutorial sessions.',
          contentType: 'Video Lectures',
          lockType: true,
        },
        { isStale }
      );
    } else if (path === '/poems-stories') {
      const { renderExplorePage } = await loadPublicPages();
      if (isStale()) return;
      await renderExplorePage(
        main,
        {
          title: 'Poems & Short Stories',
          subtitle: 'Original verse anthologies, short fiction, and literary craft essays.',
          contentType: 'PoemsAndStories',
          lockType: true,
        },
        { isStale }
      );
    } else if (path === '/categories') {
      const { renderCategoriesPage } = await loadPublicPages();
      if (isStale()) return;
      await renderCategoriesPage(main, { isStale });
    } else if (path === '/creators') {
      const { renderCreatorsDirectoryPage } = await loadPublicPages();
      if (isStale()) return;
      await renderCreatorsDirectoryPage(main, { isStale });
    } else if (path.startsWith('/creator-profile/')) {
      const id = path.split('/')[2];
      const { renderCreatorPublicProfilePage } = await loadPublicPages();
      if (isStale()) return;
      await renderCreatorPublicProfilePage(main, id, { isStale });
    } else if (path.startsWith('/content/')) {
      const slug = path.slice('/content/'.length);
      const { renderContentDetailPage } = await loadReaderPages();
      if (isStale()) return;
      await renderContentDetailPage(main, slug, { isStale, signal: routeController.signal });
    } else if (['/about', '/contact', '/terms', '/privacy', '/copyright'].includes(path)) {
      const { renderStaticPage } = await loadPublicPages();
      if (isStale()) return;
      renderStaticPage(main, path.slice(1));
    } else if (path === '/verify-otp') {
      const { renderVerifyOtpPage } = await loadAuthUserPages();
      if (isStale()) return;
      await renderVerifyOtpPage(main);
    } else if (path === '/reset-password') {
      const { renderResetPasswordPage } = await loadAuthUserPages();
      if (isStale()) return;
      await renderResetPasswordPage(main, activePasswordResetToken, () => {
        activePasswordResetToken = '';
      });
    } else if (path === '/login') {
      const { renderLoginPage } = await loadLoginPages();
      if (isStale()) return;
      renderLoginPage(main);
    } else if (path === '/verify-email') {
      const { renderVerifyEmailPage } = await loadLoginPages();
      if (isStale()) return;
      renderVerifyEmailPage(main);
    } else if (['/signup', '/forgot-password'].includes(path)) {
      const modeMap = {
        '/signup': 'signup',
        '/forgot-password': 'forgot',
      };
      const { renderAuthPage } = await loadAuthUserPages();
      if (isStale()) return;
      renderAuthPage(main, modeMap[path]);
    } else if (path === '/complete-profile') {
      const { renderCompleteProfilePage } = await loadAuthUserPages();
      if (isStale()) return;
      renderCompleteProfilePage(main);
    } else if (path === '/become-creator') {
      const { renderBecomeCreatorPage } = await loadAuthUserPages();
      if (isStale()) return;
      renderBecomeCreatorPage(main);
    } else if (path === '/dashboard' || path.startsWith('/dashboard/')) {
      const tab = path.split('/')[2] || 'overview';
      const { renderUserDashboardPage } = await loadAuthUserPages();
      if (isStale()) return;
      await renderUserDashboardPage(main, tab);
    } else if (path.startsWith('/creator/edit/')) {
      const editId = path.split('/')[3];
      const { renderCreatorDashboardPage } = await loadCreatorPages();
      if (isStale()) return;
      await renderCreatorDashboardPage(main, 'upload', editId);
    } else if (path === '/creator' || path.startsWith('/creator/')) {
      const parts = path.split('/');
      const tab = parts[2] || 'overview';
      const subId = parts[3] || null;
      const subView = parts[4] || null;
      const { renderCreatorDashboardPage } = await loadCreatorPages();
      if (isStale()) return;
      await renderCreatorDashboardPage(main, tab, { subId, subView });
    } else if (path === '/admin' || path.startsWith('/admin/')) {
      const parts = path.split('/');
      const tab = parts[2] || 'overview';
      const subParam = parts[3] ? decodeURIComponent(parts.slice(3).join('/')) : null;
      const { renderAdminDashboardPage } = await loadAdminPages();
      if (isStale()) return;
      await renderAdminDashboardPage(main, tab, subParam);
    } else {
      main.innerHTML = renderRecoveryCardHtml({
        title: 'Page Not Found',
        message: 'The page you requested does not exist or may have been moved.',
        showRetry: false,
        showBack: true,
        catalogHref: '/explore',
        catalogLabel: 'Browse Catalog',
        homeHref: '/',
      });
      return;
    }

    if (isStale()) return;

    if (!hasCompletedInitialRouteRender) {
      hasCompletedInitialRouteRender = true;
    } else if (isSpaTransition && spaRenderStart > 0) {
      const targetPath = path;
      requestAnimationFrame(() => {
        if (!isStale()) {
          reportSpaTransition(targetPath, performance.now() - spaRenderStart);
        }
      });
    }

    // Restore saved scroll position for non-Explore routes if previously visited via Back
    if (!isExploreFeedRoute && routeScrollPositions.has(nextUrlKey)) {
      const savedY = routeScrollPositions.get(nextUrlKey);
      routeScrollPositions.delete(nextUrlKey);
      if (savedY > 0) {
        requestAnimationFrame(() => {
          try {
            window.scrollTo({ top: savedY, behavior: 'instant' });
          } catch {
            window.scrollTo(0, savedY);
          }
        });
      }
    }
  } catch (err) {
    if (isStale() || err?.name === 'AbortError') return;
    const chunkFailure = isChunkLoadError(err);
    const safeMsg = chunkFailure
      ? getFriendlyChunkErrorMessage(err)
      : err?.message || 'Unexpected navigation error.';
    if (!chunkFailure) {
      console.error('Navigation route render error:', err);
    }
    const reloadBtnHtml = chunkFailure
      ? `<button type="button" id="sp-route-reload" class="min-h-[42px] inline-flex items-center justify-center px-5 py-2 text-xs sm:text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors">Reload Latest Version</button>`
      : '';
    main.innerHTML = renderRecoveryCardHtml({
      title: chunkFailure ? 'Update or Connection Required' : 'Unable to load page',
      message: safeMsg,
      retryId: 'sp-route-retry',
      retryLabel: 'Try Again',
      showRetry: true,
      showBack: true,
      catalogHref: '/explore',
      catalogLabel: 'Browse Catalog',
      homeHref: '/',
      requestId: err?.requestId || '',
      extraHtml: reloadBtnHtml,
    });
    wireChunkRecoveryActions(main, {
      retryId: 'sp-route-retry',
      reloadId: 'sp-route-reload',
      moduleName: err?.moduleName || 'route',
      error: err,
      onRetry: () => routeCurrentView(),
    });
  }
}

async function bootstrap() {
  installGlobalChunkErrorHandlers();
  initGlobalNavigation();
  initHardLoadWebVitals();
  renderShell();
  loadStoredSessionToken();

  let lastMetaUserId = null;
  subscribeStore(() => {
    renderHeaderAndFooter();
    if (store.user && store.user.id !== lastMetaUserId) {
      lastMetaUserId = store.user.id;
      ensureTrackerStarted();
      loadGlobalCatalogMeta({ includePayments: true, force: false });
    }
  });

  window.addEventListener('hashchange', () => {
    routeCurrentView();
  });
  window.addEventListener('popstate', () => {
    routeCurrentView();
  });
  window.addEventListener('sp:navigate', () => {
    routeCurrentView();
  });

  captureAndScrubPasswordResetToken();
  const initialPath = getRoutePath();
  applyReferrerPolicyForRoute(initialPath);
  const needsAuthBeforeRender = isPrivateRoute(initialPath);
  const hasStoredTokenOnDetailOrAuth =
    Boolean(store.sessionToken) &&
    !needsAuthBeforeRender &&
    (initialPath.startsWith('/content/') || initialPath === '/login' || initialPath === '/signup');

  // Render Home & public routes IMMEDIATELY unless an active session token exists on /content/ (avoids duplicate guest+auth fetches)
  let initialRouted = false;
  if (!needsAuthBeforeRender && !hasStoredTokenOnDetailOrAuth) {
    initialRouted = true;
    store.authReady = true;
    routeCurrentView();
  }

  const finishAuthProtectedRoute = async () => {
    if (initialRouted) return;
    initialRouted = true;
    store.authReady = true;
    renderHeaderAndFooter();
    await routeCurrentView();
  };

  // Restore active email/password session token immediately in parallel
  if (store.sessionToken) {
    const prevUserId = store.user?.id || null;
    await refreshCurrentUser();
    if (store.user) {
      lastMetaUserId = store.user.id;
      loadGlobalCatalogMeta({ includePayments: true, force: false });
    }
    if (!initialRouted) {
      await finishAuthProtectedRoute();
    } else if (store.user?.id !== prevUserId) {
      renderHeaderAndFooter();
      const currPath = getRoutePath();
      if (currPath.startsWith('/content/') || currPath === '/login' || currPath === '/signup') {
        routeCurrentView();
      }
    }
  }

  // Lazy-load Firebase Auth SDK ONLY if user has a prior Social Sign-In session, pending redirect, or is opening a protected route
  const shouldHydrateFirebase =
    !store.sessionToken &&
    (hasStoredFirebaseHint() || hasPendingFirebaseRedirect() || needsAuthBeforeRender);

  if (shouldHydrateFirebase) {
    if (hasPendingFirebaseRedirect()) {
      const redirectRes = await consumeFirebaseRedirectResult();
      if (redirectRes?.error) {
        const msg = formatFirebaseAuthError(redirectRes.error, redirectRes.providerLabel);
        showToast(msg, isFirebaseCancellationError(redirectRes.error) ? 'info' : 'error');
      } else if (redirectRes?.idToken) {
        try {
          const syncRes = await apiFetch('/api/auth/firebase-sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${redirectRes.idToken}` },
          });
          if (!syncRes?.user) {
            throw new Error(`Unable to load your ScholarPress account after ${redirectRes.providerLabel || 'Google'} sign-in.`);
          }
          store.user = syncRes.user;
          notifyStore();
          showToast(`Signed in as ${syncRes.user.name}.`, 'success');
          const needsProfileSetup = !syncRes.user.username || !syncRes.user.profile?.profileCompleted;
          if (needsProfileSetup && !syncRes.user.isSuperAdmin) {
            window.location.hash = '#/complete-profile';
          } else {
            window.location.hash = syncRes.user.role === 'admin' ? '#/admin' : '#/dashboard';
          }
        } catch (err) {
          if (err?.data?.accountBlocked || err?.data?.accountDeleted) {
            try {
              sessionStorage.setItem('sp_last_block_notice', JSON.stringify(err.data));
            } catch {}
            await signOutFirebase();
            store.user = null;
            notifyStore();
            window.location.hash = '#/login';
          } else {
            if (err?.status === 401) {
              await signOutFirebase();
              store.user = null;
              notifyStore();
            }
            showToast(formatFirebaseAuthError(err, redirectRes.providerLabel || 'Google'), 'error');
          }
        }
      }
    }

    subscribeFirebaseAuth(async (firebaseUser) => {
      const prevUserId = store.user?.id || null;
      if (firebaseUser && !store.sessionToken && !globalThis.__spSocialAuthInFlight) {
        try {
          const idToken = await firebaseUser.getIdToken();
          if (globalThis.__spSocialAuthInFlight) return;
          const res = await apiFetch('/api/auth/firebase-sync', {
            method: 'POST',
            headers: { Authorization: `Bearer ${idToken}` },
          });
          if (res?.user) {
            store.user = res.user;
            notifyStore();
          }
        } catch (err) {
          if (err?.data?.accountBlocked || err?.data?.accountDeleted) {
            try {
              sessionStorage.setItem('sp_last_block_notice', JSON.stringify(err.data));
            } catch {}
            await signOutFirebase();
            store.user = null;
            notifyStore();
            window.location.hash = '#/login';
          } else if (err?.status === 401) {
            await signOutFirebase();
            store.user = null;
            notifyStore();
          }
        }
      }
      if (store.user && store.user.id !== lastMetaUserId) {
        lastMetaUserId = store.user.id;
        loadGlobalCatalogMeta({ includePayments: true, force: false });
      }
      if (!initialRouted) {
        await finishAuthProtectedRoute();
      } else if (store.user?.id !== prevUserId) {
        renderHeaderAndFooter();
        const currPath = getRoutePath();
        if (
          currPath.startsWith('/content/') ||
          !isPublicRoute(currPath) ||
          currPath === '/login' ||
          currPath === '/signup'
        ) {
          routeCurrentView();
        }
      }
    }).catch(() => {
      if (!initialRouted) finishAuthProtectedRoute();
    });
  } else if (!initialRouted) {
    await finishAuthProtectedRoute();
  }

  // Safety fallback for auth-protected routes only if Firebase is slow
  if (needsAuthBeforeRender) {
    setTimeout(finishAuthProtectedRoute, 650);
  }
}

// Global Full-Screen Image Viewer Delegation:
// Clicking any cover page, content page, thumbnail, or preview image anywhere on the site
// opens the pure-black gesture-driven full-screen image viewer (pinch zoom, pan, swipe, double-tap).
document.addEventListener('click', async (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;

  // Global Card Thumbs-Up Like Toggle Delegation
  const likeBtn = target.closest('[data-sp-like-btn]');
  if (likeBtn) {
    e.preventDefault();
    e.stopPropagation();
    const contentId = Number(likeBtn.dataset.spLikeBtn);
    if (!Number.isInteger(contentId) || contentId <= 0) return;
    if (!store.user) {
      showToast('Please sign in to like this publication.', 'info');
      navigateTo('#/login');
      return;
    }
    if (likeBtn.dataset.loading === '1') return;
    likeBtn.dataset.loading = '1';
    try {
      const res = await apiFetch(`/api/community/likes/${contentId}`, { method: 'POST' });
      syncContentLikeStateInDom(contentId, Boolean(res.liked), Number(res.likesCount ?? 0));
      invalidateClientCache();
    } catch (err) {
      showToast(err.message || 'Unable to update like.', 'error');
    } finally {
      delete likeBtn.dataset.loading;
    }
    return;
  }

  // Ignore clicks inside the viewer itself, interactive buttons (like remove-file X), or active rich-text editor
  if (
    target.closest('#sp-image-lightbox') ||
    target.closest('.sp-rte-editor') ||
    target.closest('[data-no-lightbox]')
  ) {
    return;
  }

  // 1) Thumbnail / Cover photo click anywhere (Home, Explore, Search, Reader Cover, Profile, Cover Preview)
  let thumbImg = target.closest('img.sp-zoom-img');
  if (!thumbImg) {
    const thumbOverlay = target.closest('.sp-thumb-overlay');
    if (thumbOverlay) {
      thumbImg = thumbOverlay.parentElement?.querySelector('img.sp-zoom-img') || null;
    }
  }
  if (thumbImg && thumbImg.getAttribute('src')) {
    e.preventDefault();
    e.stopPropagation();
    const title = thumbImg.dataset.zoomTitle || thumbImg.getAttribute('alt') || 'Image';
    // Load full-resolution artwork ONLY when the user opens the Full-Screen Image Viewer
    const fullResolutionSrc =
      thumbImg.dataset.fullSrc || thumbImg.currentSrc || thumbImg.getAttribute('src');
    openImageLightbox({
      images: [
        {
          src: fullResolutionSrc,
          title,
        },
      ],
      startIndex: 0,
    });
    return;
  }

  // 2) Any photo or content page image inside Full Content (.reading-prose img)
  const proseImg = target.closest('.reading-prose img');
  if (proseImg && proseImg.getAttribute('src')) {
    e.preventDefault();
    e.stopPropagation();
    const scope = proseImg.closest('#rd-unlocked-content') || proseImg.closest('.reading-prose') || document;
    const allProseImgs = Array.from(scope.querySelectorAll('.reading-prose img')).filter((img) =>
      img.getAttribute('src')
    );
    const galleryBtns = Array.from(scope.querySelectorAll('.rd-gallery-item'));
    const galleryItems = [
      ...galleryBtns
        .filter((b) => b.dataset.gallerySrc)
        .map((b, i) => ({
          el: b,
          src: b.dataset.gallerySrc,
          title: b.dataset.galleryName || `Photo ${i + 1}`,
        })),
      ...allProseImgs.map((img, i) => ({
        el: img,
        src: img.currentSrc || img.getAttribute('src'),
        title: img.getAttribute('alt') || `Page ${i + 1}`,
      })),
    ];
    const clickedIdx = Math.max(
      0,
      galleryItems.findIndex((it) => it.el === proseImg)
    );
    openImageLightbox({ images: galleryItems, startIndex: clickedIdx });
  }
});

bootstrap();
