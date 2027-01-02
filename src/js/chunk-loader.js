/**
 * Centralized dynamic-import recovery, stale-build detection, anti-loop reload guard,
 * and non-sensitive client diagnostics for all lazy-loaded ScholarPress modules.
 */

const RELOAD_GUARD_KEY = 'sp_chunk_reload_guard_v1';
const BUILD_RELOAD_COOLDOWN_MS = 60_000;
const GLOBAL_RELOAD_WINDOW_MS = 5 * 60_000;
const MAX_GLOBAL_AUTO_RELOADS = 2;
const MANUAL_RELOAD_DEBOUNCE_MS = 3_000;
const DIAGNOSTIC_COOLDOWN_MS = 15_000;
const MAX_DIAGNOSTICS_PER_SESSION = 12;

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /unable to preload css/i,
  /chunkloaderror/i,
  /loading chunk [\w-]+ failed/i,
  /failed to load module script/i,
];

const diagnosticTimestamps = new Map();
let diagnosticsSentCount = 0;
let globalHandlersInstalled = false;

export function isChunkLoadError(err) {
  if (!err) return false;
  if (err.code === 'CHUNK_LOAD_FAILED' || err.isChunkError === true) return true;
  if (String(err.name || '').toLowerCase() === 'chunkloaderror') return true;
  const msg = String(err.message || err || '');
  if (CHUNK_ERROR_PATTERNS.some((re) => re.test(msg))) return true;
  if (err.cause && err.cause !== err) {
    return isChunkLoadError(err.cause);
  }
  return false;
}

/**
 * Extracts only a sanitized same-origin /assets/... path (no query string, no hash, no tokens).
 */
export function extractFailedAssetPath(err) {
  const candidates = [];
  if (err && typeof err.assetPath === 'string' && err.assetPath) candidates.push(err.assetPath);
  if (err && typeof err.message === 'string') candidates.push(err.message);
  if (err && err.cause && typeof err.cause.message === 'string') candidates.push(err.cause.message);
  if (err && err.payload && typeof err.payload.message === 'string') candidates.push(err.payload.message);

  for (const raw of candidates) {
    const match = raw.match(/(?:https?:\/\/[^\s"'()]+)?(\/assets\/[A-Za-z0-9._/-]+\.(?:js|mjs|css))/i);
    if (match && match[1]) {
      return match[1].slice(0, 180);
    }
  }
  return null;
}

export function getClientBuildId() {
  try {
    if (typeof document === 'undefined') return 'unknown';
    const meta = document.querySelector('meta[name="sp-build-id"]');
    const val = meta ? String(meta.getAttribute('content') || '').trim() : '';
    return val || 'unknown';
  } catch {
    return 'unknown';
  }
}

function getSafeCurrentRoute() {
  try {
    if (typeof window === 'undefined') return '/';
    const p = window.location.pathname || '/';
    return p.split('?')[0].split('#')[0].slice(0, 120) || '/';
  } catch {
    return '/';
  }
}

function isBrowserOnline() {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') return true;
    return navigator.onLine;
  } catch {
    return true;
  }
}

function getStorage(customStorage) {
  if (customStorage) return customStorage;
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

function readReloadGuard(storage) {
  if (!storage) return { attempts: [], lastManualAt: 0 };
  try {
    const raw = storage.getItem(RELOAD_GUARD_KEY);
    if (!raw) return { attempts: [], lastManualAt: 0 };
    const parsed = JSON.parse(raw);
    return {
      attempts: Array.isArray(parsed?.attempts) ? parsed.attempts : [],
      lastManualAt: Number(parsed?.lastManualAt || 0),
    };
  } catch {
    return { attempts: [], lastManualAt: 0 };
  }
}

function writeReloadGuard(storage, state) {
  if (!storage) return;
  try {
    storage.setItem(RELOAD_GUARD_KEY, JSON.stringify(state));
  } catch {}
}

/**
 * @param {string} [buildKey]
 * @param {number} [nowMs]
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null} [customStorage]
 */
export function canAttemptAutoReload(buildKey = 'default', nowMs = Date.now(), customStorage = null) {
  const storage = getStorage(customStorage);
  if (!storage) return false;
  const guard = readReloadGuard(storage);
  const recent = guard.attempts.filter(
    (a) => a && typeof a.at === 'number' && nowMs - a.at < GLOBAL_RELOAD_WINDOW_MS
  );
  if (recent.length >= MAX_GLOBAL_AUTO_RELOADS) return false;
  const safeKey = String(buildKey || 'default').slice(0, 120);
  const sameKeyRecent = recent.some((a) => a.key === safeKey && nowMs - a.at < BUILD_RELOAD_COOLDOWN_MS);
  return !sameKeyRecent;
}

/**
 * @param {string} [buildKey]
 * @param {number} [nowMs]
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null} [customStorage]
 */
export function markAutoReloadAttempt(buildKey = 'default', nowMs = Date.now(), customStorage = null) {
  const storage = getStorage(customStorage);
  if (!storage) return;
  const guard = readReloadGuard(storage);
  const recent = guard.attempts.filter(
    (a) => a && typeof a.at === 'number' && nowMs - a.at < GLOBAL_RELOAD_WINDOW_MS
  );
  recent.push({ key: String(buildKey || 'default').slice(0, 120), at: nowMs });
  writeReloadGuard(storage, { attempts: recent, lastManualAt: guard.lastManualAt });
}

/**
 * @param {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null} [customStorage]
 */
export function clearAutoReloadGuard(customStorage = null) {
  const storage = getStorage(customStorage);
  if (!storage) return;
  try {
    storage.removeItem(RELOAD_GUARD_KEY);
  } catch {}
}

function hasUnsavedUserInput() {
  try {
    return typeof window !== 'undefined' && Boolean(window.__spHasUnsavedInput);
  } catch {
    return false;
  }
}

/**
 * @param {{ fetchFn?: typeof fetch | null, timeoutMs?: number }} [opts]
 */
export async function checkForNewerBuild({ fetchFn = null, timeoutMs = 4_000 } = {}) {
  const currentBuildId = getClientBuildId();
  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch || !isBrowserOnline()) {
    return {
      checked: false,
      staleBuildDetected: false,
      currentBuildId,
      remoteBuildId: null,
      httpStatus: null,
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await doFetch(`/build-meta.json?_ts=${Date.now()}`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      signal: controller ? controller.signal : undefined,
    });
    const httpStatus = typeof resp?.status === 'number' ? resp.status : null;
    if (!resp || !resp.ok) {
      return {
        checked: true,
        staleBuildDetected: false,
        currentBuildId,
        remoteBuildId: null,
        httpStatus,
      };
    }
    const contentType = String(resp.headers?.get?.('content-type') || '');
    if (contentType && !contentType.includes('json')) {
      return {
        checked: true,
        staleBuildDetected: false,
        currentBuildId,
        remoteBuildId: null,
        httpStatus,
      };
    }
    const data = await resp.json().catch(() => null);
    const remoteBuildId = data && typeof data.buildId === 'string' ? data.buildId.trim() : '';
    const staleBuildDetected = Boolean(
      remoteBuildId &&
        currentBuildId &&
        currentBuildId !== 'unknown' &&
        remoteBuildId !== 'dev' &&
        currentBuildId !== 'dev' &&
        remoteBuildId !== currentBuildId
    );
    return {
      checked: true,
      staleBuildDetected,
      currentBuildId,
      remoteBuildId: remoteBuildId || null,
      httpStatus,
    };
  } catch {
    return {
      checked: false,
      staleBuildDetected: false,
      currentBuildId,
      remoteBuildId: null,
      httpStatus: null,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {string | null} assetPath
 * @param {{ fetchFn?: typeof fetch | null, timeoutMs?: number }} [opts]
 */
export async function probeAssetStatus(assetPath, { fetchFn = null, timeoutMs = 4_000 } = {}) {
  const doFetch = fetchFn || (typeof fetch === 'function' ? fetch : null);
  if (!assetPath || !assetPath.startsWith('/assets/') || !doFetch || !isBrowserOnline()) {
    return { httpStatus: null, contentType: null, htmlFallback: false };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const resp = await doFetch(assetPath, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller ? controller.signal : undefined,
    });
    const httpStatus = typeof resp?.status === 'number' ? resp.status : null;
    const contentType = String(resp?.headers?.get?.('content-type') || '').slice(0, 80) || null;
    const htmlFallback = Boolean(contentType && /text\/html/i.test(contentType));
    return { httpStatus, contentType, htmlFallback };
  } catch {
    return { httpStatus: null, contentType: null, htmlFallback: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function reportChunkDiagnostic(event = {}) {
  try {
    if (typeof window === 'undefined' || diagnosticsSentCount >= MAX_DIAGNOSTICS_PER_SESSION) return;
    const phase = String(event.phase || 'failure').slice(0, 40);
    const moduleName = String(event.moduleName || 'unknown').slice(0, 60);
    const dedupeKey = `${phase}:${moduleName}:${event.assetPath || ''}`;
    const now = Date.now();
    const prev = diagnosticTimestamps.get(dedupeKey) || 0;
    if (now - prev < DIAGNOSTIC_COOLDOWN_MS) return;
    diagnosticTimestamps.set(dedupeKey, now);
    diagnosticsSentCount += 1;

    const payload = {
      phase,
      moduleName,
      assetPath: event.assetPath ? String(event.assetPath).split('?')[0].slice(0, 180) : null,
      httpStatus: Number.isInteger(event.httpStatus) ? event.httpStatus : null,
      contentType: event.contentType ? String(event.contentType).slice(0, 80) : null,
      buildId: getClientBuildId().slice(0, 40),
      remoteBuildId: event.remoteBuildId ? String(event.remoteBuildId).slice(0, 40) : null,
      online: isBrowserOnline(),
      attempt: Number.isInteger(event.attempt) ? event.attempt : 1,
      recovered: Boolean(event.recovered),
      route: getSafeCurrentRoute(),
      errorKind: event.errorKind ? String(event.errorKind).slice(0, 40) : 'chunk_load_error',
    };

    const body = JSON.stringify(payload);
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon('/api/telemetry/chunk-error', blob)) return;
    }
    if (typeof fetch === 'function') {
      fetch('/api/telemetry/chunk-error', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => {});
    }
  } catch {}
}

/**
 * @param {{ reason?: string, moduleName?: string, buildKey?: string, forceManual?: boolean, customStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null, reloadFn?: (() => void) | null }} [opts]
 */
export function triggerControlledReload({
  reason = 'stale_build',
  moduleName = 'app',
  buildKey = 'default',
  forceManual = false,
  customStorage = null,
  reloadFn = null,
} = {}) {
  if (!isBrowserOnline()) return false;
  const now = Date.now();
  const storage = getStorage(customStorage);

  if (forceManual) {
    const guard = readReloadGuard(storage);
    if (now - guard.lastManualAt < MANUAL_RELOAD_DEBOUNCE_MS) return false;
    writeReloadGuard(storage, { attempts: guard.attempts, lastManualAt: now });
  } else {
    if (hasUnsavedUserInput()) return false;
    if (!canAttemptAutoReload(buildKey, now, storage)) return false;
    markAutoReloadAttempt(buildKey, now, storage);
  }

  reportChunkDiagnostic({
    phase: forceManual ? 'manual_reload' : 'auto_reload',
    moduleName,
    errorKind: reason,
    recovered: false,
  });

  if (typeof reloadFn === 'function') {
    reloadFn();
    return true;
  }
  if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
    window.location.reload();
    return true;
  }
  return false;
}

export function getFriendlyChunkErrorMessage(err) {
  if (!err) return 'This section could not be loaded right now. Please try again.';
  if (err.offline || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return 'You appear to be offline. Reconnect to the internet and tap Try Again.';
  }
  if (err.staleBuild || err.httpStatus === 404 || err.htmlFallback) {
    return 'A newer version of ScholarPress is available. Reload the page to continue seamlessly.';
  }
  if (typeof err.httpStatus === 'number' && err.httpStatus >= 500) {
    return 'The server is temporarily busy while loading this page. Please wait a moment and try again.';
  }
  if (isChunkLoadError(err)) {
    return 'A page component could not be downloaded due to a temporary connection issue or site update. Please try again.';
  }
  return 'A temporary error occurred while loading this page. Please try again.';
}

function createTypedChunkError({
  cause,
  moduleName,
  assetPath,
  httpStatus = null,
  contentType = null,
  htmlFallback = false,
  staleBuild = false,
  remoteBuildId = null,
  offline = false,
  attempt = 1,
}) {
  const errObj = {
    code: 'CHUNK_LOAD_FAILED',
    isChunkError: true,
    moduleName,
    assetPath,
    httpStatus,
    contentType,
    htmlFallback,
    staleBuild,
    remoteBuildId,
    offline,
    attempt,
    canReload: true,
    cause,
  };
  const err = new Error(getFriendlyChunkErrorMessage(errObj));
  Object.assign(err, errObj);
  return err;
}

/**
 * Loads a dynamically imported module with retry backoff, stale-build detection,
 * anti-loop single automatic reload, and non-sensitive diagnostic reporting.
 * @template T
 * @param {() => Promise<T>} loader
 * @param {{ moduleName?: string, maxRetries?: number, baseDelayMs?: number, allowAutoReload?: boolean, fetchFn?: typeof fetch | null, customStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null, reloadFn?: (() => void) | null, sleepFn?: ((ms: number) => Promise<void>) | null }} [opts]
 * @returns {Promise<T>}
 */
export async function importChunkWithRecovery(
  loader,
  {
    moduleName = 'route-module',
    maxRetries = 2,
    baseDelayMs = 250,
    allowAutoReload = true,
    fetchFn = null,
    customStorage = null,
    reloadFn = null,
    sleepFn = null,
  } = {}
) {
  const sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let lastErr = null;
  let attempt = 0;

  while (attempt <= maxRetries) {
    attempt += 1;
    try {
      const mod = await loader();
      if (attempt > 1) {
        reportChunkDiagnostic({
          phase: 'retry_recovered',
          moduleName,
          attempt,
          recovered: true,
          errorKind: 'transient_network',
        });
      }
      return mod;
    } catch (err) {
      lastErr = err;
      if (!isChunkLoadError(err)) {
        throw err;
      }

      if (!isBrowserOnline()) {
        const offlineErr = createTypedChunkError({
          cause: err,
          moduleName,
          assetPath: extractFailedAssetPath(err),
          offline: true,
          attempt,
        });
        reportChunkDiagnostic({
          phase: 'offline_failure',
          moduleName,
          assetPath: offlineErr.assetPath,
          attempt,
          recovered: false,
          errorKind: 'offline',
        });
        throw offlineErr;
      }

      if (attempt <= maxRetries) {
        const delayMs = baseDelayMs * Math.pow(2.2, attempt - 1);
        await sleep(Math.round(delayMs));
        continue;
      }
    }
  }

  const assetPath = extractFailedAssetPath(lastErr);
  const [buildCheck, assetProbe] = await Promise.all([
    checkForNewerBuild({ fetchFn }),
    probeAssetStatus(assetPath, { fetchFn }),
  ]);

  const staleBuild = Boolean(
    buildCheck.staleBuildDetected || assetProbe.httpStatus === 404 || assetProbe.htmlFallback
  );
  const errorKind = staleBuild
    ? 'stale_build'
    : assetProbe.httpStatus && assetProbe.httpStatus >= 500
      ? 'server_5xx'
      : 'network_failure';

  reportChunkDiagnostic({
    phase: 'load_failed',
    moduleName,
    assetPath,
    httpStatus: assetProbe.httpStatus,
    contentType: assetProbe.contentType,
    remoteBuildId: buildCheck.remoteBuildId,
    attempt,
    recovered: false,
    errorKind,
  });

  if (allowAutoReload && staleBuild) {
    const reloadKey = `${buildCheck.remoteBuildId || 'missing'}:${getSafeCurrentRoute()}`;
    const reloaded = triggerControlledReload({
      reason: errorKind,
      moduleName,
      buildKey: reloadKey,
      forceManual: false,
      customStorage,
      reloadFn,
    });
    if (reloaded) {
      // Hold briefly so the browser completes navigation instead of flashing an error screen
      await sleep(1_500);
    }
  }

  throw createTypedChunkError({
    cause: lastErr,
    moduleName,
    assetPath,
    httpStatus: assetProbe.httpStatus,
    contentType: assetProbe.contentType,
    htmlFallback: assetProbe.htmlFallback,
    staleBuild,
    remoteBuildId: buildCheck.remoteBuildId,
    offline: false,
    attempt,
  });
}

/**
 * Wires Retry and Reload Latest Version buttons inside a recovery card.
 * Retry always checks /build-meta.json first for chunk failures so it never retries a dead build forever.
 */
export function wireChunkRecoveryActions(
  rootEl,
  {
    retryId = 'sp-recovery-retry',
    reloadId = 'sp-recovery-reload',
    moduleName = 'page',
    error = null,
    onRetry = null,
  } = {}
) {
  const scope = rootEl || (typeof document !== 'undefined' ? document : null);
  if (!scope) return;

  const retryBtn = scope.querySelector ? scope.querySelector(`#${retryId}`) : document.getElementById(retryId);
  const reloadBtn = scope.querySelector ? scope.querySelector(`#${reloadId}`) : document.getElementById(reloadId);

  if (reloadBtn) {
    reloadBtn.addEventListener('click', () => {
      reloadBtn.disabled = true;
      reloadBtn.textContent = 'Updating...';
      const didReload = triggerControlledReload({
        reason: 'manual_update',
        moduleName,
        forceManual: true,
      });
      if (!didReload) {
        reloadBtn.disabled = false;
        reloadBtn.textContent = 'Reload App';
      }
    });
  }

  if (retryBtn && typeof onRetry === 'function') {
    let busy = false;
    retryBtn.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      const prevText = retryBtn.textContent;
      retryBtn.disabled = true;
      retryBtn.textContent = 'Retrying...';
      try {
        if (!isBrowserOnline()) {
          retryBtn.disabled = false;
          retryBtn.textContent = 'Still Offline — Retry';
          busy = false;
          return;
        }
        if (isChunkLoadError(error)) {
          const check = await checkForNewerBuild();
          if (check.staleBuildDetected || error?.staleBuild || error?.httpStatus === 404 || error?.htmlFallback) {
            const didReload = triggerControlledReload({
              reason: 'manual_retry_stale_build',
              moduleName,
              forceManual: true,
            });
            if (didReload) return;
          }
        }
        await onRetry();
      } catch {
        retryBtn.disabled = false;
        retryBtn.textContent = prevText || 'Try Again';
      } finally {
        busy = false;
      }
    });
  }
}

/**
 * Installs Vite's preload error handler and a narrow unhandledrejection observer
 * strictly for dynamic-import failures. Safe to call multiple times.
 */
export function installGlobalChunkErrorHandlers() {
  if (typeof window === 'undefined' || globalHandlersInstalled) return;
  globalHandlersInstalled = true;

  window.addEventListener('vite:preloadError', (event) => {
    const payload = event?.payload;
    const assetPath = extractFailedAssetPath(payload || event);
    const buildKey = `preload:${getSafeCurrentRoute()}`;
    reportChunkDiagnostic({
      phase: 'vite_preload_error',
      moduleName: 'vite-preload',
      assetPath,
      errorKind: 'stale_preload',
      recovered: false,
    });

    if (isBrowserOnline() && !hasUnsavedUserInput() && canAttemptAutoReload(buildKey)) {
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
      triggerControlledReload({
        reason: 'vite_preload_error',
        moduleName: 'vite-preload',
        buildKey,
        forceManual: false,
      });
    }
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    if (!isChunkLoadError(reason)) return;
    reportChunkDiagnostic({
      phase: 'unhandled_rejection',
      moduleName: reason?.moduleName || 'unhandled',
      assetPath: extractFailedAssetPath(reason),
      httpStatus: reason?.httpStatus || null,
      errorKind: reason?.staleBuild ? 'stale_build' : 'chunk_load_error',
      recovered: false,
    });
  });
}
