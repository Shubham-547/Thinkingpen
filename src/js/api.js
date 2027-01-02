import { getActiveFirebaseIdToken, signOutFirebase } from './firebase.js';
import { importChunkWithRecovery } from './chunk-loader.js';

export async function openImageLightbox(opts) {
  const mod = await importChunkWithRecovery(() => import('./image-viewer.js'), {
    moduleName: 'image-viewer',
    maxRetries: 1,
    allowAutoReload: false,
  });
  return mod.openImageLightbox(opts);
}

export const CONTENT_TYPES = [
  'Educational Notes',
  'Study Material',
  'PDF Document',
  'E-book',
  'Article',
  'Research Paper',
  'Video Lecture',
  'YouTube Video',
  'YouTube Playlist',
  'Online Course',
  'Recorded Class',
  'Presentation',
  'Tutorial',
  'Story',
  'Poem',
  'Other',
];

export const LANGUAGES = ['English', 'Hindi', 'Bengali', 'Marathi', 'Tamil', 'Telugu', 'Kannada', 'Gujarati', 'Urdu', 'Bilingual'];

export const PRESET_COVERS = [
  { label: 'Computer Science Monograph', url: '/src/assets/images/cover_computer_science_1794993004538.jpg' },
  { label: 'Mathematics & Geometry', url: '/src/assets/images/cover_mathematics_1794993003788.jpg' },
  { label: 'Physics & Natural Sciences', url: '/src/assets/images/cover_science_physics_1794993004178.jpg' },
  { label: 'Literature, Poetry & Essays', url: '/src/assets/images/cover_literature_poetry_1794993004790.jpg' },
];

export const HERO_LIBRARY_IMAGE = '/src/assets/images/hero_scholar_library_1794993004508.jpg';
export const HOME_HERO_BANNER = '/assets/aistudio/file_00000000716082118351cc1c36261b31_9e247c2e.png';

// In-memory state (Firebase ID tokens are NEVER stored in localStorage)
export const store = {
  user: null,
  sessionToken: null, // In-memory token for email/password login
  categories: [],
  subjects: [],
  settings: {},
  paymentConfig: { provider: 'razorpay', mode: 'sandbox', keyId: null, currency: 'INR' },
  authReady: false,
  listeners: new Set(),
};

export function subscribeStore(fn) {
  store.listeners.add(fn);
  return () => store.listeners.delete(fn);
}

export function notifyStore() {
  store.listeners.forEach((fn) => fn(store));
}

export function setSessionToken(token) {
  store.sessionToken = token || null;
  try {
    if (token) sessionStorage.setItem('sp_session_token', token);
    else sessionStorage.removeItem('sp_session_token');
  } catch {}
}

export function loadStoredSessionToken() {
  try {
    const saved = sessionStorage.getItem('sp_session_token');
    if (saved) store.sessionToken = saved;
  } catch {}
}

export async function getAuthToken() {
  if (store.sessionToken) return store.sessionToken;
  return await getActiveFirebaseIdToken();
}

export async function logoutAll() {
  setSessionToken(null);
  await signOutFirebase();
  store.user = null;
  invalidateClientCache();
  notifyStore();
}

// Fast in-memory client GET cache for instant repeat navigation (auto-invalidated on mutations)
const clientGetCache = new Map();
const inflightGetRequests = new Map();
const HOME_SNAP_KEY = 'sp_home_snap_v2';

export function getCachedHomeSnapshot() {
  try {
    const raw = sessionStorage.getItem(HOME_SNAP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.data || parsed.expiresAt <= Date.now()) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function isHomeSnapshotFresh(maxAgeMs = 30_000) {
  try {
    const raw = sessionStorage.getItem(HOME_SNAP_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.data) return false;
    const savedAt = parsed.savedAt || (parsed.expiresAt ? parsed.expiresAt - 120_000 : 0);
    return savedAt > 0 && Date.now() - savedAt < maxAgeMs;
  } catch {
    return false;
  }
}

export function saveHomeSnapshot(data) {
  try {
    const now = Date.now();
    sessionStorage.setItem(HOME_SNAP_KEY, JSON.stringify({ data, savedAt: now, expiresAt: now + 120_000 }));
  } catch {}
}

function getClientCacheTtlMs(url) {
  if (url === '/api/catalog/home') return 35_000;
  if (url === '/api/catalog/categories' || url === '/api/payments/config') return 90_000;
  if (url.startsWith('/api/catalog/contents?')) return 20_000;
  if (url.startsWith('/api/catalog/contents/')) return 8_000;
  if (url === '/api/catalog/creators') return 45_000;
  return 0;
}

function getAuthCacheScope() {
  if (store.user?.id) return `u:${store.user.id}`;
  if (store.sessionToken) return 'tok';
  return 'anon';
}

export function invalidateClientCache() {
  clientGetCache.clear();
  inflightGetRequests.clear();
  try {
    sessionStorage.removeItem(HOME_SNAP_KEY);
  } catch {}
}

export function getRouteQueryString() {
  if (typeof window === 'undefined') return '';
  const hash = window.location.hash || '';
  if (hash.startsWith('#/')) {
    const idx = hash.indexOf('?');
    return idx !== -1 ? hash.slice(idx + 1) : '';
  }
  return (window.location.search || '').replace(/^\?/, '');
}

export function getCurrentUrlKey() {
  if (typeof window === 'undefined') return '/';
  const hash = window.location.hash || '';
  if (hash.startsWith('#/')) return hash;
  return `${window.location.pathname || '/'}${window.location.search || ''}`;
}

export function navigateTo(to, { replace = false } = {}) {
  if (typeof window === 'undefined') return;
  const target = String(to || '/').trim() || '/';
  if (target.startsWith('#/')) {
    if (replace) {
      try {
        window.history.replaceState(null, '', `/${target}`);
        window.dispatchEvent(new Event('sp:navigate'));
        return;
      } catch {}
    }
    if (window.location.hash === target) {
      window.dispatchEvent(new Event('sp:navigate'));
    } else {
      window.location.hash = target;
    }
    return;
  }

  const normalized = target.startsWith('/') ? target : `/${target}`;
  const current = `${window.location.pathname || '/'}${window.location.search || ''}`;
  const hadHash = Boolean(window.location.hash);
  if (replace) {
    window.history.replaceState(null, '', normalized);
  } else if (current !== normalized || hadHash) {
    window.history.pushState(null, '', normalized);
  }
  window.dispatchEvent(new Event('sp:navigate'));
}

export function renderRecoveryCardHtml({
  title = 'Unable to load content',
  message = 'The server encountered a temporary issue. Please try again or return home.',
  retryId = 'sp-recovery-retry',
  retryLabel = 'Retry',
  showRetry = true,
  backId = 'sp-recovery-back',
  showBack = true,
  catalogHref = '/explore',
  catalogLabel = 'Browse Catalog',
  homeHref = '/',
  requestId = '',
  extraHtml = '',
} = {}) {
  return `
    <div class="max-w-2xl mx-auto px-4 py-12 sm:py-16">
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 sm:p-8 text-center shadow-sm">
        <div class="w-12 h-12 rounded-2xl mx-auto mb-4 flex items-center justify-center bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200/80 dark:border-amber-900/60">
          <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M12 9v3.75m0 3.75h.008v.008H12v-.008zM10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
          </svg>
        </div>
        <h2 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white mb-2">${esc(title)}</h2>
        <p class="text-sm text-slate-600 dark:text-slate-400 mb-6 max-w-md mx-auto leading-relaxed">${esc(message)}</p>
        ${
          requestId
            ? `<p class="text-[11px] font-mono text-slate-400 dark:text-slate-500 mb-5">Reference ID: ${esc(requestId)}</p>`
            : ''
        }
        <div class="flex flex-wrap items-center justify-center gap-2.5 sm:gap-3">
          ${extraHtml || ''}
          ${
            showRetry
              ? `<button type="button" id="${esc(retryId)}" class="min-h-[42px] inline-flex items-center justify-center px-5 py-2 text-xs sm:text-sm font-semibold rounded-lg bg-[#5a1fd8] hover:bg-[#4c1d95] text-white transition-colors">${esc(retryLabel)}</button>`
              : ''
          }
          ${
            showBack
              ? `<button type="button" id="${esc(backId)}" data-sp-action="go-back" class="min-h-[42px] inline-flex items-center justify-center px-4 py-2 text-xs sm:text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B1120] text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors">Go Back</button>`
              : ''
          }
          ${
            catalogHref
              ? `<a href="${esc(catalogHref)}" class="min-h-[42px] inline-flex items-center justify-center px-4 py-2 text-xs sm:text-sm font-semibold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#0B1120] text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors">${esc(catalogLabel)}</a>`
              : ''
          }
          <a href="${esc(homeHref)}" class="min-h-[42px] inline-flex items-center justify-center px-5 py-2 text-xs sm:text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors">Return to Home</a>
        </div>
      </div>
    </div>
  `;
}

const DEFAULT_API_TIMEOUT_MS = 10_000;
const RETRYABLE_GET_STATUSES = new Set([502, 503, 504]);

function createClientRequestId() {
  return `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function raceWithAbortSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function waitWithSignal(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithTimeout(url, fetchOpts, timeoutMs) {
  const outerSignal = fetchOpts.signal;
  if (outerSignal?.aborted) {
    throw outerSignal.reason || new DOMException('Aborted', 'AbortError');
  }
  const hasAbortCtrl = typeof AbortController !== 'undefined';
  const controller = hasAbortCtrl ? new AbortController() : null;
  let timedOut = false;
  let onOuterAbort = null;
  let timer = null;

  if (controller) {
    if (outerSignal) {
      onOuterAbort = () => controller.abort(outerSignal.reason || new DOMException('Aborted', 'AbortError'));
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
  }

  try {
    return await fetch(url, {
      ...fetchOpts,
      signal: controller ? controller.signal : outerSignal,
    });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error('Request timed out while contacting ScholarPress. Please retry.');
      timeoutErr.name = 'TimeoutError';
      timeoutErr.status = 504;
      timeoutErr.isTransientNetwork = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (outerSignal && onOuterAbort) {
      outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
}

export async function apiFetch(url, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const skipCache = Boolean(options.noCache || options.skipCache);
  const ttlMs = method === 'GET' && !skipCache ? getClientCacheTtlMs(url) : 0;
  const cacheKey = `${getAuthCacheScope()}::${url}`;

  if (options.signal?.aborted) {
    throw options.signal.reason || new DOMException('Aborted', 'AbortError');
  }

  if (ttlMs > 0) {
    const cached = clientGetCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
  }

  const canCoalesceInflight = method === 'GET' && !skipCache && !options.headers;
  if (canCoalesceInflight && inflightGetRequests.has(cacheKey)) {
    return raceWithAbortSignal(inflightGetRequests.get(cacheKey), options.signal);
  }

  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_API_TIMEOUT_MS;
  const allowGetRetry = method === 'GET' && options.retry !== false;
  // Bounded GET-only retry policy: max 1 automatic retry (~20s worst-case ceiling), zero retries for POST/PUT/PATCH/DELETE
  const maxRetries = allowGetRetry ? (typeof options.retries === 'number' ? Math.max(0, Math.min(2, options.retries)) : 1) : 0;

  const executeAttempt = async (sharedSignal) => {
    const requestId = createClientRequestId();
    const token = await getAuthToken();
    const headers = new Headers(options.headers || {});
    if (!headers.has('X-Request-Id')) {
      headers.set('X-Request-Id', requestId);
    }
    if (token && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const isFormData = options.body instanceof FormData;
    if (!isFormData && options.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const res = await fetchWithTimeout(
      url,
      {
        ...options,
        signal: sharedSignal,
        method,
        headers,
        body:
          !isFormData && options.body && typeof options.body !== 'string'
            ? JSON.stringify(options.body)
            : options.body,
      },
      timeoutMs
    );

    const serverRequestId = res.headers.get('x-request-id') || requestId;
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const text = await res.text();
    let data = {};
    let parsedJson = true;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      parsedJson = false;
      data = { raw: text };
    }

    if (res.ok && !parsedJson && url.startsWith('/api/') && contentType.includes('text/html')) {
      const warmupErr = new Error('ScholarPress is warming up. Please retry in a moment.');
      warmupErr.status = 503;
      warmupErr.code = 'WARMUP_HTML';
      warmupErr.requestId = serverRequestId;
      warmupErr.retryable = true;
      warmupErr.data = data;
      warmupErr.isTransientNetwork = true;
      throw warmupErr;
    }

    if (!res.ok) {
      const fallbackMsg =
        res.status === 403
          ? 'Request blocked (403). Please refresh the page or check your account status.'
          : RETRYABLE_GET_STATUSES.has(res.status)
          ? 'ScholarPress is temporarily unavailable. Please retry in a moment.'
          : `Request failed (${res.status})`;
      const err = new Error(data.error || fallbackMsg);
      err.status = res.status;
      err.code = data.code || (res.status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR');
      err.requestId = data.requestId || serverRequestId;
      err.retryable = Boolean(data.retryable || RETRYABLE_GET_STATUSES.has(res.status));
      err.data = data;
      throw err;
    }

    if (ttlMs > 0) {
      clientGetCache.set(cacheKey, { data, expiresAt: Date.now() + ttlMs });
    } else if (method !== 'GET' && !url.startsWith('/api/auth/activity/')) {
      clientGetCache.clear();
    }
    return data;
  };

  const runFetchWithRetries = async (sharedSignal) => {
    let lastError = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await executeAttempt(sharedSignal);
      } catch (err) {
        lastError = err;
        const callerAborted = Boolean(sharedSignal?.aborted) || (err?.name === 'AbortError' && !err?.isTransientNetwork);
        if (callerAborted) throw err;

        const isRetryable =
          allowGetRetry &&
          attempt < maxRetries &&
          (RETRYABLE_GET_STATUSES.has(err?.status) || err?.name === 'TimeoutError' || err?.name === 'TypeError' || err?.isTransientNetwork);

        if (!isRetryable) throw err;
        const baseDelay = attempt === 0 ? 320 : 800;
        const jitter = Math.floor(Math.random() * 140);
        await waitWithSignal(baseDelay + jitter, sharedSignal);
      }
    }
    throw lastError;
  };

  if (canCoalesceInflight) {
    // Isolate underlying GET request from a single caller's AbortSignal so sibling listeners survive
    const promise = runFetchWithRetries(undefined).finally(() => inflightGetRequests.delete(cacheKey));
    inflightGetRequests.set(cacheKey, promise);
    return raceWithAbortSignal(promise, options.signal);
  }
  return runFetchWithRetries(options.signal);
}

export async function refreshCurrentUser() {
  try {
    const token = await getAuthToken();
    if (!token) {
      store.user = null;
      notifyStore();
      return null;
    }
    const data = await apiFetch('/api/auth/me', { timeoutMs: 10_000, retries: 1 });
    store.user = data.user || null;
    notifyStore();
    return store.user;
  } catch (err) {
    const isConfirmedRejection =
      err?.status === 401 ||
      err?.status === 403 ||
      Boolean(err?.data?.accountBlocked) ||
      Boolean(err?.data?.accountDeleted);
    if (isConfirmedRejection) {
      store.user = null;
      setSessionToken(null);
      notifyStore();
    }
    return store.user;
  }
}

export async function loadGlobalCatalogMeta({ includePayments = false, force = true } = {}) {
  try {
    const needCategories = force || !store.categories?.length || !store.subjects?.length;
    const [catData, payCfg] = await Promise.all([
      needCategories ? apiFetch('/api/catalog/categories') : Promise.resolve(null),
      includePayments ? apiFetch('/api/payments/config') : Promise.resolve(null),
    ]);
    if (catData) {
      store.categories = catData.categories || [];
      store.subjects = catData.subjects || [];
    }
    if (payCfg) {
      store.paymentConfig = payCfg || store.paymentConfig;
    }
  } catch (err) {
    console.warn('Could not load global catalog metadata:', err);
  }
}

export async function ensureCatalogCategories() {
  if (store.categories?.length && store.subjects?.length) return;
  await loadGlobalCatalogMeta({ includePayments: false, force: false });
}

export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatInr(amount) {
  const num = Number(amount || 0);
  return `₹${num.toLocaleString('en-IN', {
    minimumFractionDigits: num % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

export function formatDate(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatDateTime(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatRelativeAge(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '—';
  const timeStr = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const diffMs = Date.now() - d.getTime();
  const diffMins = Math.max(0, Math.floor(diffMs / 60_000));
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return `Just now · ${timeStr}`;
  if (diffMins < 60) return `${diffMins} min ago · ${timeStr}`;
  if (diffHours < 24) return `${diffHours} hr ago · ${timeStr}`;
  if (diffDays === 1) return `1 day ago · ${timeStr}`;
  return `${diffDays} days ago · ${timeStr}`;
}

export function formatEngagementCount(num) {
  const n = Math.max(0, Math.floor(Number(num) || 0));
  if (n < 1000) return String(n);
  const formatUnit = (val, unit) => {
    const rounded = Math.round(val * 10) / 10;
    if (rounded >= 1000) return null;
    const str = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '');
    return `${str}${unit}`;
  };
  if (n < 1_000_000) {
    const k = formatUnit(n / 1000, 'k');
    if (k) return k;
  }
  if (n < 1_000_000_000) {
    const m = formatUnit(n / 1_000_000, 'm');
    if (m) return m;
  }
  const b = Math.round((n / 1_000_000_000) * 10) / 10;
  return `${b.toFixed(1).replace(/\.0$/, '')}b`;
}

export function formatRelativeUploadTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  const diffMs = Math.max(0, Date.now() - d.getTime());
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return diffMins === 1 ? '1 minute ago' : `${diffMins} minutes ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return diffHours === 1 ? '1 hour ago' : `${diffHours} hours ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return diffDays === 1 ? '1 day ago' : `${diffDays} days ago`;
  const diffWeeks = Math.floor(diffDays / 7);
  if (diffDays < 30) return diffWeeks === 1 ? '1 week ago' : `${diffWeeks} weeks ago`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffDays < 365) return diffMonths <= 1 ? '1 month ago' : `${diffMonths} months ago`;
  const diffYears = Math.floor(diffDays / 365);
  return diffYears <= 1 ? '1 year ago' : `${diffYears} years ago`;
}

export function renderThumbsUpSvg(liked = false, cls = 'w-4 h-4 shrink-0') {
  if (liked) {
    return `<svg class="${esc(cls)}" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 20h2c.55 0 1-.45 1-1v-9c0-.55-.45-1-1-1H2v11zm19.83-7.12c.11-.25.17-.52.17-.8V11c0-1.1-.9-2-2-2h-5.5l.92-4.65c.05-.22.02-.46-.08-.66a4.8 4.8 0 00-.88-1.22L14 2 7.59 8.41C7.21 8.79 7 9.3 7 9.83v7.84C7 18.95 8.05 20 9.34 20h8.11c.7 0 1.36-.37 1.72-.97l2.66-6.15z"/></svg>`;
  }
  return `<svg class="${esc(cls)}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10v10M4 10H2.8A.8.8 0 002 10.8v8.4a.8.8 0 00.8.8H7V10zm0 0l4.38-6.44a1.5 1.5 0 012.71.97L13.5 9H19.2a2 2 0 011.96 2.38l-1.35 7A2 2 0 0117.85 20H7"/></svg>`;
}

export function renderThumbsDownSvg(disliked = false, cls = 'w-4 h-4 shrink-0') {
  if (disliked) {
    return `<svg class="${esc(cls)}" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z"/></svg>`;
  }
  return `<svg class="${esc(cls)}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 14V4m3 10h1.2a.8.8 0 00.8-.8V4.8a.8.8 0 00-.8-.8H17v10zm0 0l-4.38 6.44a1.5 1.5 0 01-2.71-.97L10.5 15H4.8a2 2 0 01-1.96-2.38l1.35-7A2 2 0 016.15 4H17"/></svg>`;
}

export function renderEyeSvg(cls = 'w-4 h-4 shrink-0') {
  return `<svg class="${esc(cls)}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
}

export function syncContentLikeStateInDom(contentId, liked, likesCount) {
  if (!contentId) return;
  const formatted = formatEngagementCount(likesCount);
  const btns = document.querySelectorAll(`[data-sp-like-btn="${CSS.escape(String(contentId))}"]`);
  btns.forEach((btn) => {
    btn.dataset.liked = liked ? '1' : '0';
    btn.dataset.likesCount = String(Math.max(0, Number(likesCount || 0)));
    btn.setAttribute('aria-pressed', liked ? 'true' : 'false');
    const oldSvg = btn.querySelector('svg');
    if (oldSvg) {
      const svgCls = oldSvg.getAttribute('class') || 'w-3.5 h-3.5 shrink-0';
      oldSvg.outerHTML = renderThumbsUpSvg(liked, svgCls);
    }
    const countSpan = btn.querySelector('.sp-like-count');
    if (countSpan) countSpan.textContent = formatted;
  });

  const rdBtn = document.getElementById('rd-like-btn');
  if (rdBtn && Number(rdBtn.dataset.contentId) === Number(contentId)) {
    rdBtn.dataset.liked = liked ? '1' : '0';
    rdBtn.dataset.likesCount = String(Math.max(0, Number(likesCount || 0)));
    rdBtn.setAttribute('aria-pressed', liked ? 'true' : 'false');
    if (rdBtn.dataset.pillStyle === '1') {
      rdBtn.classList.toggle('bg-black/10', liked);
      rdBtn.classList.toggle('dark:bg-white/[0.16]', liked);
      rdBtn.classList.toggle('hover:bg-black/[0.06]', !liked);
      rdBtn.classList.toggle('dark:hover:bg-white/[0.08]', !liked);
      rdBtn.classList.remove('text-[#0F2547]', 'dark:text-sky-300', 'bg-[#0F2547]/10', 'dark:bg-sky-400/15', 'text-slate-800', 'dark:text-slate-100');
      rdBtn.classList.add('text-[#0F0F0F]', 'dark:text-white');
    } else {
      rdBtn.className = `inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3.5 py-2 text-xs font-semibold rounded-lg border transition-colors ${
        liked
          ? 'border-slate-900 dark:border-white bg-slate-900/5 dark:bg-white/10 text-slate-900 dark:text-white'
          : 'border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white hover:bg-slate-50 dark:hover:bg-slate-800/60'
      }`;
    }
    const rdSvg = rdBtn.querySelector('svg');
    if (rdSvg) {
      const svgCls = rdSvg.getAttribute('class') || 'w-[17px] h-[17px] shrink-0';
      rdSvg.outerHTML = renderThumbsUpSvg(liked, svgCls);
    }
    const rdCount = document.getElementById('rd-like-count');
    if (rdCount) rdCount.textContent = formatted;
  }
}

export function syncContentReactionStateInDom(contentId, reaction, likesCount) {
  const isLiked = reaction === 'like';
  const isDisliked = reaction === 'dislike';
  syncContentLikeStateInDom(contentId, isLiked, likesCount);
  const rdDislikeBtn = document.getElementById('rd-dislike-btn');
  if (rdDislikeBtn && Number(rdDislikeBtn.dataset.contentId) === Number(contentId)) {
    rdDislikeBtn.dataset.disliked = isDisliked ? '1' : '0';
    rdDislikeBtn.setAttribute('aria-pressed', isDisliked ? 'true' : 'false');
    rdDislikeBtn.classList.toggle('bg-black/10', isDisliked);
    rdDislikeBtn.classList.toggle('dark:bg-white/[0.16]', isDisliked);
    rdDislikeBtn.classList.toggle('hover:bg-black/[0.06]', !isDisliked);
    rdDislikeBtn.classList.toggle('dark:hover:bg-white/[0.08]', !isDisliked);
    rdDislikeBtn.classList.remove('text-[#0F2547]', 'dark:text-sky-300', 'bg-[#0F2547]/10', 'dark:bg-sky-400/15', 'text-slate-700', 'dark:text-slate-200');
    rdDislikeBtn.classList.add('text-[#0F0F0F]', 'dark:text-white');
    const svg = rdDislikeBtn.querySelector('svg');
    if (svg) {
      const svgCls = svg.getAttribute('class') || 'w-[17px] h-[17px] shrink-0';
      svg.outerHTML = renderThumbsDownSvg(isDisliked, svgCls);
    }
  }
}

export function syncContentViewCountInDom(contentId, viewsCount) {
  if (!contentId) return;
  const formatted = formatEngagementCount(viewsCount);
  document
    .querySelectorAll(`[data-sp-view-count="${CSS.escape(String(contentId))}"]`)
    .forEach((el) => {
      el.textContent = formatted;
    });
  const rdView = document.getElementById('rd-view-count');
  if (rdView && Number(rdView.dataset.contentId) === Number(contentId)) {
    rdView.textContent = formatted;
  }
}

export function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function showToast(message, type = 'info') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  const tone =
    type === 'error'
      ? 'bg-red-950 text-red-50 border-red-800'
      : type === 'success'
      ? 'bg-emerald-950 text-emerald-50 border-emerald-800'
      : 'bg-[#0F2547] text-white border-slate-700';

  el.className = `pointer-events-auto px-4 py-3 rounded-lg border shadow-lg text-sm font-medium transition-all duration-200 ${tone}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 220);
  }, 3600);
}

export function openModal({ title, bodyHtml, widthClass = 'max-w-xl', onMount }) {
  const root = document.getElementById('modal-root');
  if (!root) return;
  root.innerHTML = `
    <div id="sp-modal-backdrop" role="dialog" aria-modal="true" class="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[2px] flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto">
      <div class="bg-white dark:bg-[#111A2E] border-t sm:border border-slate-200 dark:border-slate-800 rounded-t-2xl sm:rounded-xl w-full ${widthClass} shadow-2xl overflow-hidden sm:my-8 max-h-[92vh] flex flex-col">
        <div class="flex items-center justify-between gap-4 px-4 sm:px-6 py-3.5 sm:py-4 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <h3 class="font-display text-base sm:text-lg font-semibold text-slate-900 dark:text-slate-100 truncate">${esc(title)}</h3>
          <button type="button" id="sp-modal-close" aria-label="Close dialog" class="p-2 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
        </div>
        <div id="sp-modal-body" class="p-4 sm:p-6 overflow-y-auto flex-1">${bodyHtml}</div>
      </div>
    </div>
  `;
  const onKeyDown = (e) => {
    if (e.key === 'Escape') close();
  };
  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    root.innerHTML = '';
  };
  document.addEventListener('keydown', onKeyDown);
  document.getElementById('sp-modal-close')?.addEventListener('click', close);
  document.getElementById('sp-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'sp-modal-backdrop') close();
  });
  if (onMount) onMount(close, document.getElementById('sp-modal-body'));
  return close;
}

export function closeModal() {
  const root = document.getElementById('modal-root');
  if (root) root.innerHTML = '';
}

/**
 * Resolves responsive AVIF/WebP thumbnail sources for static assets and uploaded `/api/catalog/files/:id` media.
 * Feed cards download compact 480w WebP/AVIF previews (~8–35 KB); full-resolution loads only in the Full-Screen Viewer.
 */
const VARIANTED_SRC_IMAGE_STEMS = new Set([
  '/src/assets/images/cover_computer_science_1794993004538',
  '/src/assets/images/cover_literature_poetry_1794993004790',
  '/src/assets/images/cover_mathematics_1794993003788',
  '/src/assets/images/cover_science_physics_1794993004178',
  '/src/assets/images/hero_scholar_library_1794993004508',
]);

const VARIANTED_AISTUDIO_IMAGE_STEMS = new Set([
  '/assets/aistudio/file_0000000039888211bc0631b7dc250881_32b8afcb',
  '/assets/aistudio/file_000000006c348211a5cb6734d4d8168b_c1c4739d',
  '/assets/aistudio/file_00000000716082118351cc1c36261b31_9e247c2e',
  '/assets/aistudio/file_00000000e70c82119d34732233aebda4_28236e72',
]);

export function getResponsiveImageSources(url, preferredWidth = 480) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return { fallbackSrc: trimmed, fullSrc: trimmed, avifSrcSet: '', webpSrcSet: '' };
  }

  // 1) Local preset covers under /src/assets/images/* (only stems with pre-generated 480w & 960w AVIF/WebP)
  const srcMatch = trimmed.match(/^(\/src\/assets\/images\/[^?#]+)\.(jpe?g|png)$/i);
  if (srcMatch && VARIANTED_SRC_IMAGE_STEMS.has(srcMatch[1])) {
    const stem = srcMatch[1];
    const w = preferredWidth > 640 ? 960 : 480;
    return {
      avifSrcSet: `${stem}-480w.avif 480w, ${stem}-960w.avif 960w`,
      webpSrcSet: `${stem}-480w.webp 480w, ${stem}-960w.webp 960w`,
      fallbackSrc: `${stem}-${w}w.webp`,
      fullSrc: `${stem}.webp`,
    };
  }

  // 2) Public hero/artwork assets under /assets/aistudio/* (only stems with pre-generated 768w & 1280w AVIF/WebP)
  const pubMatch = trimmed.match(/^(\/assets\/aistudio\/[^?#]+)\.(png|jpe?g)$/i);
  if (pubMatch && VARIANTED_AISTUDIO_IMAGE_STEMS.has(pubMatch[1])) {
    const stem = pubMatch[1];
    const w = preferredWidth > 800 ? 1280 : 768;
    return {
      avifSrcSet: `${stem}-768w.avif 768w, ${stem}-1280w.avif 1280w`,
      webpSrcSet: `${stem}-768w.webp 768w, ${stem}-1280w.webp 1280w`,
      fallbackSrc: `${stem}-${w}w.webp`,
      fullSrc: trimmed,
    };
  }

  // 3) Dynamic uploaded files, DB-backed covers, and avatars (on-the-fly cached sharp WebP/AVIF variants)
  if (/^\/api\/catalog\/(files|covers|avatars)\/\d+/i.test(trimmed)) {
    const sep = trimmed.includes('?') ? '&' : '?';
    const widths = Array.from(new Set([320, 480, Math.max(768, preferredWidth)])).sort((a, b) => a - b);
    const defaultW = preferredWidth <= 340 ? 320 : preferredWidth <= 520 ? 480 : 768;
    return {
      avifSrcSet: widths.map((w) => `${trimmed}${sep}w=${w}&fmt=avif ${w}w`).join(', '),
      webpSrcSet: widths.map((w) => `${trimmed}${sep}w=${w}&fmt=webp ${w}w`).join(', '),
      fallbackSrc: `${trimmed}${sep}w=${defaultW}&fmt=webp`,
      fullSrc: trimmed,
    };
  }

  return { fallbackSrc: trimmed, fullSrc: trimmed, avifSrcSet: '', webpSrcSet: '' };
}

export function renderCoverImage(urlOrItem, titleArg, aspectClass = 'aspect-[4/3]', opts = {}) {
  const isObj = urlOrItem && typeof urlOrItem === 'object';
  const url = isObj ? urlOrItem.coverImageUrl || urlOrItem.coverUrl : urlOrItem;
  const title = isObj ? urlOrItem.title : titleArg;
  const finalAspect = isObj && typeof titleArg === 'string' ? titleArg : aspectClass;
  const resolvedOpts = isObj && typeof titleArg === 'object' && titleArg ? titleArg : opts;
  const thumbWidth = resolvedOpts.width || 480;
  const sizes = resolvedOpts.sizes || '(max-width: 640px) 92vw, (max-width: 1024px) 46vw, 380px';
  const isPriority = Boolean(resolvedOpts.priority);
  const fetchPriorityAttr = isPriority
    ? 'loading="eager" fetchpriority="high" decoding="sync"'
    : 'loading="lazy" decoding="async"';

  const fallbackBg = 'bg-gradient-to-br from-[#23196e] via-[#4125b8] to-[#1e1b4b]';
  if (!url) {
    return `
      <div class="${finalAspect} ${fallbackBg} w-full flex flex-col justify-between p-4 text-white">
        <span class="text-[11px] tracking-wide text-indigo-200">ScholarPress</span>
        <span class="font-display text-sm sm:text-base font-semibold leading-snug line-clamp-3">${esc(title)}</span>
      </div>
    `;
  }

  const sources = getResponsiveImageSources(url, thumbWidth);
  const imgSrc = sources?.fallbackSrc || url;
  const fullSrc = sources?.fullSrc || url;
  const is16x10 = finalAspect.includes('16/10');
  const is16x9 = finalAspect.includes('16/9') || finalAspect.includes('aspect-video');
  const is16x7 = finalAspect.includes('16/7');
  const is16x8 = finalAspect.includes('16/8');
  const intrinsicW = is16x7 || is16x8 ? 960 : 480;
  const intrinsicH = is16x7 ? 420 : is16x8 ? 480 : is16x10 ? 300 : is16x9 ? 270 : 360;

  return `
    <div class="${finalAspect} w-full overflow-hidden bg-slate-100 dark:bg-slate-900 relative">
      <picture class="block w-full h-full">
        ${sources?.avifSrcSet ? `<source type="image/avif" srcset="${esc(sources.avifSrcSet)}" sizes="${esc(sizes)}" />` : ''}
        ${sources?.webpSrcSet ? `<source type="image/webp" srcset="${esc(sources.webpSrcSet)}" sizes="${esc(sizes)}" />` : ''}
        <img
          src="${esc(imgSrc)}"
          data-full-src="${esc(fullSrc)}"
          alt="${esc(title)}"
          data-zoom-title="${esc(title)}"
          width="${intrinsicW}"
          height="${intrinsicH}"
          referrerpolicy="no-referrer"
          ${fetchPriorityAttr}
          class="sp-zoom-img cursor-zoom-in w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          data-sp-img-fallback="cover-picture"
        />
      </picture>
      <div style="display:none" class="absolute inset-0 ${fallbackBg} p-4 flex-col justify-between text-white">
        <span class="text-[11px] text-indigo-200">ScholarPress</span>
        <span class="font-display text-sm sm:text-base font-semibold leading-snug line-clamp-3">${esc(title)}</span>
      </div>
    </div>
  `;
}

export async function uploadFileResilient(opts) {
  const mod = await importChunkWithRecovery(() => import('./upload-client.js'), {
    moduleName: 'upload-client',
    maxRetries: 2,
    allowAutoReload: false,
  });
  return mod.uploadFileResilient(opts);
}

export function formatDurationShort(seconds) {
  const s = Number(seconds || 0);
  if (!Number.isFinite(s) || s <= 0) return '';
  const mins = Math.max(1, Math.round(s / 60));
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  }
  return `${mins} min`;
}

/**
 * Renders a clean, editorial publication card following strict zero-pill metadata rules.
 */
export function renderContentCard(item, indexOrOpts = {}) {
  const opts =
    typeof indexOrOpts === 'number'
      ? { index: indexOrOpts }
      : indexOrOpts && typeof indexOrOpts === 'object'
      ? indexOrOpts
      : {};
  const cardIndex = typeof opts.index === 'number' ? opts.index : 99;
  const isPriority = opts.priority !== undefined ? Boolean(opts.priority) : cardIndex < 2;
  const aspectClass = opts.aspectClass || 'aspect-[4/3]';
  const isVideoCard =
    aspectClass === 'aspect-video' ||
    /video|lecture|youtube|recorded class|tutorial/i.test(item.contentType || '');

  const isUnlockedForUser =
    Boolean(item.hasPurchased) ||
    (Array.isArray(store.user?.purchasedContentIds) &&
      store.user.purchasedContentIds.includes(Number(item.id)));
  const priceLabel =
    item.isFree || Number(item.priceInr) <= 0
      ? `<span class="font-mono text-sm font-semibold text-emerald-700 dark:text-emerald-400">Free</span>`
      : isUnlockedForUser
      ? `<span class="inline-flex items-center gap-1 font-mono text-xs font-semibold text-emerald-700 dark:text-emerald-400">Unlocked · Free</span>`
      : `<span class="font-mono text-sm font-semibold text-[#0F2547] dark:text-sky-300">${formatInr(item.priceInr)}</span>`;

  const ratingText =
    Number(item.avgRating || 0) > 0
      ? `<span>★ ${Number(item.avgRating).toFixed(1)}</span>`
      : `<span>New</span>`;

  const durationText = formatDurationShort(item.durationSeconds);
  const progressPct = Number(item.watchProgress?.progressPercent || 0);
  const likesCount = Number(item.likesCount || 0);
  const viewsCount = Number(item.viewsCount || 0);
  const liked = Boolean(item.isLiked);
  const uploadedAgo = formatRelativeUploadTime(item.publishedAt || item.createdAt);
  const metaParts = [
    item.classLevel,
    item.subjectName || item.categoryName || 'General',
    item.contentType,
    item.studyLabel,
    durationText,
  ].filter(Boolean);

  return `
    <article data-content-id="${esc(item.id)}" style="content-visibility:auto;contain-intrinsic-size:0 370px;" class="group bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden flex flex-col transition-colors hover:border-slate-300 dark:hover:border-slate-700">
      <a href="/content/${esc(item.slug)}" class="block relative overflow-hidden">
        ${renderCoverImage(item.coverImageUrl, item.title, aspectClass, {
          priority: isPriority,
          width: 480,
          sizes: opts.sizes || '(max-width: 640px) 92vw, (max-width: 1024px) 46vw, 380px',
        })}
        ${
          isVideoCard
            ? `<div class="sp-thumb-overlay cursor-zoom-in absolute inset-0 flex items-center justify-center bg-slate-950/15 group-hover:bg-slate-950/25 transition-colors pointer-events-none">
                 <span class="w-11 h-11 rounded-full bg-white/95 text-[#0F2547] flex items-center justify-center shadow-lg">
                   <svg class="w-5 h-5 translate-x-0.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"></path></svg>
                 </span>
               </div>`
            : ''
        }
        ${
          progressPct > 0
            ? `<div class="absolute inset-x-0 bottom-0 h-1 bg-slate-900/35">
                 <div class="h-full bg-[#5a1fd8] dark:bg-sky-400" style="width:${Math.min(100, progressPct)}%"></div>
               </div>`
            : ''
        }
      </a>
      <div class="p-5 flex-1 flex flex-col">
        <div class="flex items-center flex-wrap gap-x-2 gap-y-0.5 text-xs text-slate-600 dark:text-slate-400 mb-2">
          ${metaParts.map((m) => `<span>${esc(m)}</span>`).join('<span aria-hidden="true">·</span>')}
        </div>
        <a href="/content/${esc(item.slug)}" class="font-display text-lg font-semibold text-slate-900 dark:text-slate-100 leading-snug hover:text-[#1B3B6F] dark:hover:text-sky-300 transition-colors line-clamp-2 mb-2">
          ${esc(item.title)}
        </a>
        <p class="text-sm text-slate-600 dark:text-slate-400 line-clamp-2 mb-3 flex-1">
          ${esc(item.shortDescription)}
        </p>
        ${
          progressPct > 0
            ? `<div class="text-[11px] font-medium text-[#5a1fd8] dark:text-sky-400 mb-2 tabular-nums">${
                item.watchProgress?.completed ? 'Completed' : `Resume · ${progressPct}% watched`
              }</div>`
            : ''
        }
        <div class="flex items-center justify-between gap-2 text-xs mb-2.5 text-slate-900 dark:text-white">
          <div class="flex items-center gap-3 tabular-nums">
            <button
              type="button"
              data-sp-like-btn="${esc(item.id)}"
              data-liked="${liked ? '1' : '0'}"
              data-likes-count="${esc(likesCount)}"
              aria-pressed="${liked ? 'true' : 'false'}"
              aria-label="${liked ? 'Unlike' : 'Like'} ${esc(item.title)}"
              class="inline-flex items-center gap-1 text-slate-900 dark:text-white hover:opacity-75 transition-opacity font-medium"
              title="Like"
            >
              ${renderThumbsUpSvg(liked, 'w-3.5 h-3.5 shrink-0')}
              <span class="sp-like-count">${esc(formatEngagementCount(likesCount))}</span>
            </button>
            <span class="inline-flex items-center gap-1 text-slate-900 dark:text-white font-medium" title="Views">
              ${renderEyeSvg('w-3.5 h-3.5 shrink-0')}
              <span data-sp-view-count="${esc(item.id)}">${esc(formatEngagementCount(viewsCount))}</span>
            </span>
          </div>
          ${
            uploadedAgo
              ? `<span class="text-[11px] text-slate-600 dark:text-slate-400 truncate">${esc(uploadedAgo)}</span>`
              : ''
          }
        </div>
        <div class="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3 text-xs">
          <div class="min-w-0 truncate text-slate-600 dark:text-slate-400">
            <a href="/creator-profile/${esc(item.creatorId)}" class="hover:text-slate-900 dark:hover:text-white font-medium">${esc(item.creatorName)}</a>
            <span class="mx-1.5 text-slate-400 dark:text-slate-600" aria-hidden="true">·</span>
            <span class="tabular-nums">${ratingText}</span>
          </div>
          <div class="shrink-0">${priceLabel}</div>
        </div>
      </div>
    </article>
  `;
}

export function renderStatusLabel(status) {
  const map = {
    approved: 'text-emerald-700 dark:text-emerald-400',
    active: 'text-emerald-700 dark:text-emerald-400',
    captured: 'text-emerald-700 dark:text-emerald-400',
    paid: 'text-emerald-700 dark:text-emerald-400',
    completed: 'text-emerald-700 dark:text-emerald-400',
    credited: 'text-emerald-700 dark:text-emerald-400',
    resolved: 'text-emerald-700 dark:text-emerald-400',
    pending: 'text-amber-700 dark:text-amber-400',
    under_review: 'text-amber-700 dark:text-amber-400',
    changes_requested: 'text-rose-700 dark:text-rose-400',
    submitted_for_review: 'text-violet-700 dark:text-violet-400',
    resubmitted: 'text-indigo-700 dark:text-indigo-400',
    reviewing: 'text-amber-700 dark:text-amber-400',
    open: 'text-amber-700 dark:text-amber-400',
    created: 'text-amber-700 dark:text-amber-400',
    draft: 'text-slate-600 dark:text-slate-400',
    moved_to_draft: 'text-amber-700 dark:text-amber-400',
    dismissed: 'text-slate-600 dark:text-slate-400',
    rejected: 'text-red-700 dark:text-red-400',
    removed: 'text-red-700 dark:text-red-400',
    failed: 'text-red-700 dark:text-red-400',
    refunded: 'text-red-700 dark:text-red-400',
    reversed: 'text-red-700 dark:text-red-400',
    suspended: 'text-amber-700 dark:text-amber-400',
    blocked: 'text-red-700 dark:text-red-400',
    deleted: 'text-red-700 dark:text-red-400',
    permanently_deleted: 'text-red-700 dark:text-red-400',
    auto_purged: 'text-red-700 dark:text-red-400',
    recovered: 'text-emerald-700 dark:text-emerald-400',
  };
  const cls = map[status] || 'text-slate-600 dark:text-slate-300';
  const labelMap = {
    pending: 'Under Review',
    under_review: 'Under Review',
    changes_requested: 'Changes Requested',
    submitted_for_review: 'Submitted for Review',
  };
  const label = labelMap[status] || String(status || '').replace(/_/g, ' ');
  return `<span class="text-xs font-semibold capitalize ${cls}">${esc(label)}</span>`;
}

function parseStartSeconds(raw) {
  if (!raw) return 0;
  const s = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(s)) return Math.min(86400, Number(s));
  const m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!m) return 0;
  return Math.min(86400, Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0));
}

export function resolveVideoEmbed(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;

  const iframeMatch = text.match(/<iframe[^>]+src=["']([^"']+)["']/i);
  if (iframeMatch?.[1]) {
    text = iframeMatch[1].trim();
  } else {
    const urlMatch = text.match(/https?:\/\/[^\s<>"']+/i);
    if (urlMatch?.[0]) {
      text = urlMatch[0].trim();
    } else if (/^(?:www\.)?(?:youtu\.be|youtube\.com|m\.youtube\.com|vimeo\.com|player\.vimeo\.com|drive\.google\.com)\//i.test(text)) {
      text = `https://${text}`;
    }
  }
  text = text.replace(/[),.;]+$/, '');

  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const parts = parsed.pathname.split('/').filter(Boolean);

  if (
    host === 'youtu.be' ||
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    const rawList = parsed.searchParams.get('list');
    const playlistId =
      rawList && /^[a-zA-Z0-9_-]{8,80}$/.test(rawList) ? rawList : null;

    let videoId = null;
    if (host === 'youtu.be' && parts[0]) {
      videoId = parts[0];
    } else if (parsed.pathname === '/watch' || parsed.pathname === '/watch/') {
      videoId = parsed.searchParams.get('v');
    } else if (parts.length >= 2 && ['embed', 'shorts', 'live', 'v'].includes(parts[0].toLowerCase())) {
      if (parts[1].toLowerCase() !== 'videoseries') {
        videoId = parts[1];
      }
    }

    if (playlistId && (!videoId || parsed.pathname === '/playlist')) {
      const embed = new URL('https://www.youtube-nocookie.com/embed/videoseries');
      embed.searchParams.set('list', playlistId);
      embed.searchParams.set('rel', '0');
      return {
        embedUrl: embed.toString(),
        watchUrl: `https://www.youtube.com/playlist?list=${playlistId}`,
        provider: 'YouTube',
        videoId: null,
        playlistId,
        isPlaylist: true,
      };
    }

    if (videoId && /^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
      const startSec = parseStartSeconds(parsed.searchParams.get('start') || parsed.searchParams.get('t'));
      const embed = new URL(`https://www.youtube-nocookie.com/embed/${videoId}`);
      embed.searchParams.set('rel', '0');
      embed.searchParams.set('enablejsapi', '1');
      if (playlistId) embed.searchParams.set('list', playlistId);
      if (startSec > 0) embed.searchParams.set('start', String(startSec));
      return {
        embedUrl: embed.toString(),
        watchUrl: `https://www.youtube.com/watch?v=${videoId}${playlistId ? `&list=${playlistId}` : ''}${startSec > 0 ? `&t=${startSec}s` : ''}`,
        provider: 'YouTube',
        videoId,
        playlistId,
        isPlaylist: Boolean(playlistId),
      };
    }
  }

  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const idMatch = parsed.pathname.match(/\/(?:video\/)?(\d{5,15})/);
    if (idMatch?.[1]) {
      return {
        embedUrl: `https://player.vimeo.com/video/${idMatch[1]}`,
        watchUrl: `https://vimeo.com/${idMatch[1]}`,
        provider: 'Vimeo',
        videoId: idMatch[1],
      };
    }
  }

  if (host === 'drive.google.com') {
    const fileMatch = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const driveId = fileMatch?.[1] || parsed.searchParams.get('id');
    if (driveId) {
      return {
        embedUrl: `https://drive.google.com/file/d/${driveId}/preview`,
        watchUrl: `https://drive.google.com/file/d/${driveId}/view`,
        provider: 'Google Drive',
        videoId: driveId,
      };
    }
  }

  return {
    embedUrl: parsed.toString(),
    watchUrl: parsed.toString(),
    provider: 'Video Stream',
    videoId: null,
  };
}

export function updatePageSeo({
  title,
  description,
  canonicalPath = '/',
  robots = 'index, follow',
  imageUrl = '',
} = {}) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const fullTitle = title || 'ScholarPress — Educational Notes, PDFs & Knowledge Platform';
  const fullDesc =
    description ||
    'Discover and publish educational notes, PDFs, e-books, articles, and video lectures. Learn, share knowledge, and earn transparently on ScholarPress.';
  const cleanPath = canonicalPath.startsWith('/') ? canonicalPath : `/${canonicalPath}`;
  const canonicalUrl = `${window.location.origin}${cleanPath}`;
  const resolvedImage = imageUrl
    ? imageUrl.startsWith('http')
      ? imageUrl
      : `${window.location.origin}${imageUrl.startsWith('/') ? '' : '/'}${imageUrl}`
    : `${window.location.origin}/scholarpress-app-icon.png`;

  document.title = fullTitle;

  const setMeta = (attrName, attrVal, content) => {
    let el = document.querySelector(`meta[${attrName}="${attrVal}"]`);
    if (!el) {
      el = document.createElement('meta');
      el.setAttribute(attrName, attrVal);
      document.head.appendChild(el);
    }
    el.setAttribute('content', content);
  };

  setMeta('name', 'description', fullDesc);
  setMeta('name', 'robots', robots);
  setMeta('property', 'og:title', fullTitle);
  setMeta('property', 'og:description', fullDesc);
  setMeta('property', 'og:url', canonicalUrl);
  setMeta('property', 'og:image', resolvedImage);
  setMeta('name', 'twitter:title', fullTitle);
  setMeta('name', 'twitter:description', fullDesc);
  setMeta('name', 'twitter:image', resolvedImage);

  let canonicalEl = document.querySelector('link[rel="canonical"]');
  if (!canonicalEl) {
    canonicalEl = document.createElement('link');
    canonicalEl.setAttribute('rel', 'canonical');
    document.head.appendChild(canonicalEl);
  }
  canonicalEl.setAttribute('href', canonicalUrl);
}

