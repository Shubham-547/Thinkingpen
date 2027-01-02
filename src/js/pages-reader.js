import {
  apiFetch,
  esc,
  formatBytes,
  formatDate,
  formatDurationShort,
  formatEngagementCount,
  formatInr,
  formatRelativeUploadTime,
  getAuthToken,
  invalidateClientCache,
  openImageLightbox,
  openModal,
  renderContentCard,
  renderCoverImage,
  renderEyeSvg,
  renderRecoveryCardHtml,
  renderThumbsDownSvg,
  renderThumbsUpSvg,
  resolveVideoEmbed,
  showToast,
  store,
  syncContentLikeStateInDom,
  syncContentReactionStateInDom,
  syncContentViewCountInDom,
  updatePageSeo,
} from './api.js';
import { importChunkWithRecovery } from './chunk-loader.js';

let trackerModPromise = null;
let trackerModResolved = null;
function loadTrackerMod() {
  if (!trackerModPromise) {
    trackerModPromise = importChunkWithRecovery(() => import('./tracker.js'), {
      moduleName: 'tracker',
      maxRetries: 1,
      allowAutoReload: false,
    })
      .then((mod) => {
        trackerModResolved = mod;
        return mod;
      })
      .catch((err) => {
        trackerModPromise = null;
        throw err;
      });
  }
  return trackerModPromise;
}

let activeScrollHandler = null;
let activeProtectionCleanup = null;
let activeVideoProgressCleanup = null;
let activeViewCounterCleanup = null;
let activeWatchUiCleanup = null;
let activeReaderAbortController = null;

function renderPublicationSkeletonHtml() {
  return `
    <div id="sp-content-skeleton" class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-10 animate-pulse" aria-busy="true" aria-label="Loading publication">
      <div class="h-3.5 w-48 sm:w-64 rounded bg-slate-200 dark:bg-slate-800 mb-5 sm:mb-6"></div>
      <div class="sp-sk-grid grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-start">
        <div class="sp-sk-main lg:col-span-8 space-y-6 sm:space-y-8 min-w-0">
          <div class="sp-sk-card bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden">
            <div class="sp-sk-cover w-full aspect-[16/8] sm:aspect-[16/7] bg-slate-200 dark:bg-slate-800"></div>
            <div class="p-4 sm:p-8 space-y-4">
              <div class="flex flex-wrap gap-2">
                <div class="h-3 w-20 rounded bg-slate-200 dark:bg-slate-800"></div>
                <div class="h-3 w-24 rounded bg-slate-200 dark:bg-slate-800"></div>
                <div class="h-3 w-16 rounded bg-slate-200 dark:bg-slate-800"></div>
              </div>
              <div class="h-7 sm:h-9 w-11/12 rounded bg-slate-200 dark:bg-slate-800"></div>
              <div class="h-7 sm:h-9 w-2/3 rounded bg-slate-200 dark:bg-slate-800"></div>
              <div class="space-y-2 pt-1">
                <div class="h-4 w-full rounded bg-slate-100 dark:bg-slate-800/70"></div>
                <div class="h-4 w-5/6 rounded bg-slate-100 dark:bg-slate-800/70"></div>
              </div>
              <div class="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-4">
                <div class="flex items-center gap-3">
                  <div class="h-3.5 w-28 rounded bg-slate-200 dark:bg-slate-800"></div>
                  <div class="h-3.5 w-16 rounded bg-slate-200 dark:bg-slate-800"></div>
                  <div class="h-3.5 w-20 rounded bg-slate-200 dark:bg-slate-800"></div>
                </div>
                <div class="flex items-center gap-2">
                  <div class="h-10 w-16 rounded-lg bg-slate-200 dark:bg-slate-800"></div>
                  <div class="h-10 w-24 rounded-lg bg-slate-200 dark:bg-slate-800"></div>
                </div>
              </div>
            </div>
          </div>
          <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-8 space-y-3.5">
            <div class="h-5 w-44 rounded bg-slate-200 dark:bg-slate-800 mb-4"></div>
            <div class="h-4 w-full rounded bg-slate-100 dark:bg-slate-800/70"></div>
            <div class="h-4 w-11/12 rounded bg-slate-100 dark:bg-slate-800/70"></div>
            <div class="h-4 w-4/5 rounded bg-slate-100 dark:bg-slate-800/70"></div>
            <div class="h-4 w-9/12 rounded bg-slate-100 dark:bg-slate-800/70"></div>
          </div>
        </div>
        <aside class="sp-sk-side lg:col-span-4 space-y-6">
          <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-4">
            <div class="h-3.5 w-28 rounded bg-slate-200 dark:bg-slate-800"></div>
            <div class="h-8 w-24 rounded bg-slate-200 dark:bg-slate-800"></div>
            <div class="h-11 w-full rounded-lg bg-slate-200 dark:bg-slate-800"></div>
            <div class="space-y-2 pt-2">
              <div class="h-3.5 w-full rounded bg-slate-100 dark:bg-slate-800/70"></div>
              <div class="h-3.5 w-3/4 rounded bg-slate-100 dark:bg-slate-800/70"></div>
            </div>
          </div>
          <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-3">
            <div class="flex items-center gap-3">
              <div class="w-11 h-11 rounded-full bg-slate-200 dark:bg-slate-800 shrink-0"></div>
              <div class="flex-1 space-y-2">
                <div class="h-4 w-32 rounded bg-slate-200 dark:bg-slate-800"></div>
                <div class="h-3 w-24 rounded bg-slate-100 dark:bg-slate-800/70"></div>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  `;
}

export function cleanupReaderProgress() {
  if (activeReaderAbortController) {
    try {
      activeReaderAbortController.abort();
    } catch {}
    activeReaderAbortController = null;
  }
  trackerModResolved?.clearTrackedContent?.();
  if (activeScrollHandler) {
    window.removeEventListener('scroll', activeScrollHandler);
    activeScrollHandler = null;
  }
  if (activeProtectionCleanup) {
    activeProtectionCleanup();
    activeProtectionCleanup = null;
  }
  if (activeVideoProgressCleanup) {
    activeVideoProgressCleanup();
    activeVideoProgressCleanup = null;
  }
  if (activeViewCounterCleanup) {
    activeViewCounterCleanup();
    activeViewCounterCleanup = null;
  }
  if (activeWatchUiCleanup) {
    activeWatchUiCleanup();
    activeWatchUiCleanup = null;
  }
  const bar = document.getElementById('reading-progress-bar');
  if (bar) bar.remove();
}

export async function renderContentDetailPage(
  container,
  slug,
  { isStale = () => false, signal, skipCache = false } = {}
) {
  cleanupReaderProgress();
  const readerController = new AbortController();
  activeReaderAbortController = readerController;
  let onOuterAbort = null;
  if (signal) {
    if (signal.aborted) {
      readerController.abort(signal.reason);
      return;
    }
    onOuterAbort = () => readerController.abort(signal.reason);
    signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const isViewStale = () => isStale() || readerController.signal.aborted || !container.isConnected;

  container.innerHTML = renderPublicationSkeletonHtml();

  try {
    const prevUrl =
      typeof window !== 'undefined' && (window.__spPrevRouteUrl || window.__spPrevRouteHash)
        ? String(window.__spPrevRouteUrl || window.__spPrevRouteHash).slice(0, 140)
        : '';
    const detailUrl = prevUrl
      ? `/api/catalog/contents/${encodeURIComponent(slug)}?src=${encodeURIComponent(prevUrl)}`
      : `/api/catalog/contents/${encodeURIComponent(slug)}`;
    const data = await apiFetch(detailUrl, { signal: readerController.signal, skipCache });
    if (isViewStale()) return;
    const c = data.content;
    const creator = data.creator;
    const files = data.files || [];
    const authToken = await getAuthToken();
    if (isViewStale()) return;

    if (store.user && !store.user.isSuperAdmin) {
      loadTrackerMod()
        .then((m) => {
          if (!isStale() && container.isConnected) {
            m.setTrackedContent(c.id, c.title);
          }
        })
        .catch(() => {});
    }
    updatePageSeo({
      title: `${c.title} | ScholarPress`,
      description: (c.shortDescription || '').slice(0, 160),
      canonicalPath: `/content/${encodeURIComponent(c.slug || slug)}`,
      robots: 'index, follow',
      imageUrl: c.coverImageUrl || '',
    });

    // Reading progress bar
    const progressEl = document.createElement('div');
    progressEl.id = 'reading-progress-bar';
    document.body.appendChild(progressEl);
    let progressRafPending = false;
    activeScrollHandler = () => {
      if (progressRafPending) return;
      progressRafPending = true;
      requestAnimationFrame(() => {
        progressRafPending = false;
        const h = document.documentElement;
        const denom = Math.max(1, h.scrollHeight - h.clientHeight);
        const pct = Math.min(100, (window.scrollY / denom) * 100);
        progressEl.style.width = `${pct}%`;
      });
    };
    window.addEventListener('scroll', activeScrollHandler, { passive: true });

    // Extract headings for Table of Contents when unlocked
    let tocItems = [];
    let processedBody = c.bodyHtml || '';
    if (c.hasAccess && processedBody) {
      let idx = 0;
      processedBody = processedBody.replace(/<(h[23])([^>]*)>([\s\S]*?)<\/\1>/gi, (_m, tag, attrs, inner) => {
        idx += 1;
        const headingId = `sec-${idx}`;
        const plain = inner.replace(/<[^>]+>/g, '').trim();
        tocItems.push({ id: headingId, level: tag.toLowerCase(), text: plain });
        return `<${tag} id="${headingId}"${attrs}>${inner}</${tag}>`;
      });
    }

    const pdfFiles = files.filter((f) => f.fileType === 'pdf');
    const videoFiles = files.filter((f) => f.fileType === 'video');
    const imageFiles = files.filter((f) => f.fileType === 'image');
    const docFiles = files.filter((f) => f.fileType === 'document');
    const linkFiles = files.filter((f) => f.fileType === 'link');
    const allowDownload = c.allowDownload !== false;
    const allowComments = c.allowComments !== false;
    const allowReviews = c.allowReviews !== false;
    const displayAuthorName = (c.authorName && c.authorName.trim()) || creator.name;
    const isPaidContent = !c.isFree && Number(c.priceInr) > 0;
    const viewerWatermark = isPaidContent
      ? store.user
        ? `ScholarPress · UID ${store.user.publicUid || store.user.id} · ${store.user.email || store.user.name || 'Licensed'}`
        : 'ScholarPress · Protected Publication'
      : '';

    const withAuthParam = (url) => {
      if (!url) return '';
      if (url.includes('ft=')) return url;
      if (!authToken) return url;
      return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(authToken)}`;
    };

    const withThumbWidth = (url, width = 480) => {
      const authed = withAuthParam(url);
      if (!authed) return '';
      return `${authed}${authed.includes('?') ? '&' : '?'}w=${width}`;
    };

    let isBookmarked = Boolean(data.userState?.isBookmarked);
    let isLiked = Boolean(data.userState?.isLiked);
    let isDisliked = Boolean(data.userState?.isDisliked);
    let likesCount = Number(c.likesCount || 0);
    let isFollowing = Boolean(data.userState?.isFollowingCreator);
    const isSelfCreator = Boolean(store.user && Number(store.user.id) === Number(creator.id));
    let followerCount = Number(creator.followerCount || 0);
    let avgRating = Number(c.avgRating || 0);
    let reviewsCount = Number(c.reviewsCount || 0);
    let reviewsList = Array.isArray(data.reviews) ? data.reviews.slice() : [];
    const creatorHandle = String(creator.username || '').trim().replace(/^@+/, '');

    // Strict eligibility: ONLY published, free, public, authorized video items receive the YouTube-inspired watch page
    const FREE_VIDEO_WATCH_TYPES = new Set([
      'video lecture',
      'video lectures',
      'youtube video',
      'youtube playlist',
      'recorded class',
      'tutorial',
      'online tutorials',
      'online course',
    ]);
    const isVideoWatchLayout =
      videoFiles.length > 0 &&
      FREE_VIDEO_WATCH_TYPES.has(String(c.contentType || '').trim().toLowerCase()) &&
      c.status === 'approved' &&
      Boolean(c.isFree) &&
      Number(c.priceInr || 0) <= 0 &&
      (c.visibility || 'public') === 'public' &&
      Boolean(c.hasAccess);

    const shareUrl = `${typeof window !== 'undefined' ? window.location.origin : ''}/content/${encodeURIComponent(c.slug || slug)}`;
    const downloadableAsset = (() => {
      if (!allowDownload) return null;
      const localVideo = videoFiles.find((vf) => !vf.externalVideoUrl && vf.accessUrl);
      const target = pdfFiles[0] || docFiles[0] || localVideo || imageFiles[0] || null;
      if (!target || !target.accessUrl) return null;
      return {
        url: withAuthParam(`${target.accessUrl}${target.accessUrl.includes('?') ? '&' : '?'}download=1`),
        label:
          target.fileType === 'pdf'
            ? 'Download PDF'
            : target.fileType === 'video'
            ? 'Download Video'
            : 'Download File',
      };
    })();

    const initialComments = Array.isArray(data.comments) ? data.comments : [];
    const commentsState = {
      items: initialComments.slice(),
      totalCount: initialComments.length,
      hasMore: initialComments.length >= 200,
      nextOffset: initialComments.length,
      loadingMore: false,
      loadError: '',
      editingId: null,
      confirmDeleteId: null,
    };

    const renderCreatorAvatarHtml = (sizeClass = 'w-10 h-10 text-sm') => {
      const initials = esc(String(creator.name || 'SP').slice(0, 2).toUpperCase());
      const rawAvatar = String(creator.avatarUrl || '').trim();
      const safeAvatar =
        rawAvatar && (/^(https?:\/\/|\/)/i.test(rawAvatar)) ? rawAvatar : '';
      if (safeAvatar) {
        return `<span class="relative inline-flex ${sizeClass} rounded-full overflow-hidden bg-[#0F2547] dark:bg-sky-900 text-white font-display font-semibold items-center justify-center shrink-0">
          <img src="${esc(safeAvatar)}" alt="${esc(creator.name)}" referrerpolicy="no-referrer" class="w-full h-full object-cover" onerror="this.classList.add('hidden');this.nextElementSibling?.classList.remove('hidden');" />
          <span class="hidden w-full h-full flex items-center justify-center">${initials}</span>
        </span>`;
      }
      return `<span class="inline-flex ${sizeClass} rounded-full bg-[#0F2547] dark:bg-sky-900 text-white font-display font-semibold items-center justify-center shrink-0">${initials}</span>`;
    };

    const renderVideoPlayersHtml = () =>
      videoFiles
        .map((vf, vIdx) => {
          if (vf.externalVideoUrl) {
            const resolved = resolveVideoEmbed(vf.externalVideoUrl);
            const embedSrc = resolved ? resolved.embedUrl : vf.externalVideoUrl;
            const watchHref = resolved ? resolved.watchUrl : vf.externalVideoUrl;
            const providerLabel = resolved ? resolved.provider : 'Video';
            const ytVidAttr =
              resolved?.provider === 'YouTube' && resolved?.videoId
                ? `data-yt-video-id="${esc(resolved.videoId)}"`
                : '';
            const isYouTubeFacade =
              resolved?.provider === 'YouTube' &&
              (Boolean(resolved.videoId) || Boolean(resolved.isPlaylist));
            const posterUrl =
              c.coverImageUrl ||
              (resolved?.videoId
                ? `https://i.ytimg.com/vi/${encodeURIComponent(resolved.videoId)}/hqdefault.jpg`
                : '');
            const videoLabel = vf.originalName || c.title;
            return `<div class="space-y-2">
                <div class="relative aspect-video w-full rounded-xl overflow-hidden bg-slate-950 border border-slate-200 dark:border-slate-800 shadow-sm" data-yt-facade-container="${vIdx}">
                  ${
                    isYouTubeFacade
                      ? `<button
                          type="button"
                          id="sp-yt-facade-${vIdx}"
                          class="sp-yt-facade-btn group relative w-full h-full block text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                          data-yt-idx="${vIdx}"
                          data-yt-embed="${esc(embedSrc)}"
                          data-yt-title="${esc(videoLabel)}"
                          ${ytVidAttr}
                          aria-label="Play video lecture: ${esc(videoLabel)}"
                        >
                          ${
                            posterUrl
                              ? `<img src="${esc(posterUrl)}" alt="${esc(videoLabel)}" ${vIdx === 0 ? 'loading="eager" fetchpriority="high" decoding="sync"' : 'loading="lazy" decoding="async"'} class="w-full h-full object-cover opacity-90 group-hover:opacity-100 group-hover:scale-[1.01] transition-all duration-200" />`
                              : `<div class="w-full h-full bg-gradient-to-br from-[#0F2547] to-[#1B3B6F]"></div>`
                          }
                          <span class="absolute inset-0 bg-gradient-to-t from-black/70 via-black/25 to-black/10 flex flex-col items-center justify-center gap-3 p-4">
                            <span class="w-16 h-16 sm:w-[68px] sm:h-[68px] rounded-full bg-[#0F2547]/95 group-hover:bg-[#1B3B6F] border-2 border-white/80 text-white flex items-center justify-center shadow-xl transition-transform group-hover:scale-105">
                              <svg class="w-7 h-7 translate-x-0.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
                            </span>
                            <span class="px-3 py-1 rounded-md bg-black/75 text-white text-xs font-semibold tracking-wide">
                              Play Lecture Video${c.durationSeconds ? ` · ${esc(formatDurationShort(c.durationSeconds))}` : ''}
                            </span>
                          </span>
                        </button>`
                      : `<iframe
                          id="sp-yt-player-${vIdx}"
                          ${ytVidAttr}
                          src="${esc(embedSrc)}"
                          title="${esc(videoLabel)}"
                          loading="lazy"
                          class="w-full h-full border-0"
                          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                          referrerpolicy="strict-origin-when-cross-origin"
                          allowfullscreen
                        ></iframe>`
                  }
                </div>
                ${
                  isVideoWatchLayout
                    ? ''
                    : `<div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                        <span class="truncate">${esc(videoLabel)}</span>
                        ${
                          isPaidContent
                            ? `<span class="text-[11px] font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap shrink-0">Protected Playback</span>`
                            : `<a href="${esc(watchHref)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#5a1fd8] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Open on ${esc(providerLabel)} ↗</a>`
                        }
                      </div>`
                }
              </div>`;
          }
          return `<div class="space-y-2">
              <div class="sp-video-wrap relative aspect-video w-full rounded-xl overflow-hidden bg-black border border-slate-200 dark:border-slate-800">
                <video id="sp-html5-video-${vIdx}" data-video-src="${esc(withAuthParam(vf.accessUrl))}" controls controlsList="${isPaidContent ? 'nodownload noplaybackrate nofullscreen' : 'nodownload'}" ${isPaidContent ? 'disablePictureInPicture' : ''} preload="metadata" ${c.coverImageUrl ? `poster="${esc(c.coverImageUrl)}"` : ''} class="w-full h-full bg-black object-contain" src="${esc(withAuthParam(vf.accessUrl))}"></video>
                <div id="sp-video-loading-${vIdx}" class="hidden absolute inset-0 z-20 bg-black/50 flex flex-col items-center justify-center gap-2 text-white text-xs pointer-events-none">
                  <span class="w-7 h-7 rounded-full border-2 border-white/30 border-t-white animate-spin"></span>
                  <span>Loading video stream…</span>
                </div>
                <div id="sp-video-error-${vIdx}" class="hidden absolute inset-0 z-30 bg-slate-950/95 flex flex-col items-center justify-center gap-3 p-6 text-center text-white">
                  <div class="text-sm font-semibold">Unable to load this video stream</div>
                  <p class="text-xs text-slate-300 max-w-sm">Your network may be slow or the media file is temporarily unavailable.</p>
                  <button type="button" data-video-retry="${vIdx}" class="sp-video-retry-btn px-4 py-2 text-xs font-semibold rounded-lg bg-white text-slate-900 hover:bg-slate-100">Retry Video</button>
                </div>
                ${
                  isPaidContent
                    ? `<button type="button" class="sp-video-fs-btn absolute top-2.5 right-2.5 z-30 px-2.5 py-1 rounded bg-black/70 hover:bg-black/90 text-white text-[11px] font-semibold border border-white/20">Full Screen</button>`
                    : ''
                }
              </div>
              <p class="text-xs text-slate-500 tabular-nums">${esc(vf.originalName)} · ${formatBytes(vf.sizeBytes)}</p>
            </div>`;
        })
        .join('');

    const renderUnifiedCreatorActionRowHtml = () => {
      const canDownloadNow = Boolean(allowDownload && downloadableAsset);
      const downloadLabel = downloadableAsset?.label || (allowDownload ? 'Download unavailable' : 'Download disabled');
      return `
      <div id="rd-unified-creator-action-row" class="relative flex items-center gap-1.5 sm:gap-2 max-w-full min-w-0 pt-0.5" role="group" aria-label="Creator and content actions">
        <!-- Single Unified Horizontal Row: [Creator Avatar + Name + Followers + Follow] [Like | Dislike] [Share] [Save] -->
        <div class="flex items-center flex-nowrap gap-2 sm:gap-2.5 overflow-x-auto no-scrollbar touch-scroll-x flex-1 min-w-0 py-0.5">
          <!-- LEFT: Creator Profile + Follow -->
          <div class="flex items-center gap-2 shrink-0 min-w-0">
            <a href="/creator-profile/${creator.id}" class="shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F2547]/40 rounded-full" aria-label="View ${esc(creator.name)} profile">
              ${renderCreatorAvatarHtml('w-8 h-8 sm:w-9 sm:h-9 text-xs sm:text-sm')}
            </a>
            <div class="min-w-0 leading-[1.15]">
              <a href="/creator-profile/${creator.id}" class="font-semibold text-[13px] sm:text-sm text-slate-900 dark:text-white hover:underline block truncate max-w-[104px] sm:max-w-[160px] leading-tight">${esc(displayAuthorName)}</a>
              <div id="rd-creator-follower-meta" class="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                <span id="rd-creator-follower-count">${esc(formatEngagementCount(followerCount))}</span> ${followerCount === 1 ? 'follower' : 'followers'}
              </div>
            </div>
            ${
              isSelfCreator
                ? ''
                : `<button
                    type="button"
                    id="rd-follow-btn"
                    class="rd-follow-btn h-8 sm:h-9 px-3 sm:px-3.5 text-xs font-semibold rounded-full border transition-colors whitespace-nowrap shrink-0 ml-0.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F2547]/40 dark:focus-visible:ring-sky-400/50 ${
                      isFollowing
                        ? 'border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-white hover:bg-slate-200 dark:hover:bg-slate-700'
                        : 'bg-[#0F2547] border-[#0F2547] text-white dark:bg-sky-500 dark:border-sky-500 dark:text-slate-950 hover:bg-[#1B3B6F]'
                    }"
                  >
                    ${isFollowing ? 'Following' : 'Follow'}
                  </button>`
            }
          </div>

          <!-- RIGHT: Engagement Controls (Always on the SAME horizontal row) -->
          <div class="flex items-center flex-nowrap gap-1.5 sm:gap-2 shrink-0 ml-auto" role="toolbar" aria-label="Content actions">
            <!-- 1. Combined Like / Dislike Pill (Dislike count is NEVER shown publicly) -->
            <div class="inline-flex items-center h-8 sm:h-9 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100/90 dark:bg-slate-800/80 overflow-hidden shrink-0">
              <button
                type="button"
                id="rd-like-btn"
                data-content-id="${esc(c.id)}"
                data-pill-style="1"
                data-liked="${isLiked ? '1' : '0'}"
                data-likes-count="${esc(likesCount)}"
                aria-pressed="${isLiked ? 'true' : 'false'}"
                aria-label="${isLiked ? 'Remove like' : 'Like'} ${esc(c.title)}"
                class="inline-flex items-center justify-center gap-1 h-full pl-2.5 sm:pl-3 pr-2 sm:pr-2.5 text-xs font-semibold transition-colors whitespace-nowrap focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0F2547]/40 dark:focus-visible:ring-sky-400/50 ${
                  isLiked
                    ? 'bg-[#0F2547]/10 dark:bg-sky-400/15 text-[#0F2547] dark:text-sky-300'
                    : 'text-slate-800 dark:text-slate-100 hover:bg-slate-200/70 dark:hover:bg-slate-700/70'
                }"
              >
                ${renderThumbsUpSvg(isLiked, 'w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0')}
                <span id="rd-like-count" class="tabular-nums">${esc(formatEngagementCount(likesCount))}</span>
              </button>
              <span class="w-px h-4 bg-slate-300/80 dark:bg-slate-600/80 shrink-0" aria-hidden="true"></span>
              <button
                type="button"
                id="rd-dislike-btn"
                data-content-id="${esc(c.id)}"
                data-disliked="${isDisliked ? '1' : '0'}"
                aria-pressed="${isDisliked ? 'true' : 'false'}"
                aria-label="${isDisliked ? 'Remove dislike' : 'Dislike'} ${esc(c.title)}"
                class="inline-flex items-center justify-center h-full pl-2 pr-2.5 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0F2547]/40 dark:focus-visible:ring-sky-400/50 ${
                  isDisliked
                    ? 'bg-[#0F2547]/10 dark:bg-sky-400/15 text-[#0F2547] dark:text-sky-300'
                    : 'text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-700/70'
                }"
              >
                ${renderThumbsDownSvg(isDisliked, 'w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0')}
              </button>
            </div>

            <!-- 2. Share -->
            <button
              type="button"
              id="rd-share-btn"
              data-share-url="${esc(shareUrl)}"
              aria-label="Share content"
              class="inline-flex items-center justify-center gap-1.5 h-8 sm:h-9 px-2.5 sm:px-3 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100/90 dark:bg-slate-800/80 text-xs font-semibold text-slate-900 dark:text-white hover:bg-slate-200/80 dark:hover:bg-slate-700/80 transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F2547]/40 dark:focus-visible:ring-sky-400/50"
            >
              <svg class="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M7.217 10.907a2.25 2.25 0 100 2.186m0-2.186c.18.324.283.696.283 1.093s-.103.77-.283 1.093m0-2.186l9.566-5.314m-9.566 7.5l9.566 5.314m0 0a2.25 2.25 0 103.935 2.186 2.25 2.25 0 00-3.935-2.186zm0-12.814a2.25 2.25 0 103.933-2.185 2.25 2.25 0 00-3.933 2.185z"/></svg>
              <span>Share</span>
            </button>

            <!-- 3. Save -->
            <button
              type="button"
              id="rd-bookmark-btn"
              aria-pressed="${isBookmarked ? 'true' : 'false'}"
              aria-label="${isBookmarked ? 'Remove from saved' : 'Save content'}"
              class="inline-flex items-center justify-center gap-1.5 h-8 sm:h-9 px-2.5 sm:px-3 rounded-full border text-xs font-semibold transition-colors whitespace-nowrap shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F2547]/40 dark:focus-visible:ring-sky-400/50 ${
                isBookmarked
                  ? 'border-[#0F2547] dark:border-sky-400 bg-[#0F2547]/10 dark:bg-sky-400/15 text-[#0F2547] dark:text-sky-300'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-100/90 dark:bg-slate-800/80 text-slate-900 dark:text-white hover:bg-slate-200/80 dark:hover:bg-slate-700/80'
              }"
            >
              <svg class="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" fill="${isBookmarked ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M17.593 3.322c1.1.128 1.907 1.077 1.907 2.185V21L12 17.25 4.5 21V5.507c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0111.186 0z"/></svg>
              <span id="rd-bookmark-label">${isBookmarked ? 'Saved' : 'Save'}</span>
            </button>
          </div>
        </div>

        <!-- 4. More Options (Pinned far-right on the SAME row, outside overflow container so menu is never clipped; ONLY: Download, Rate Content, Report Content) -->
        <div class="relative shrink-0">
          <button
            type="button"
            id="rd-more-menu-btn"
            aria-haspopup="menu"
            aria-expanded="false"
            aria-label="More options"
            class="inline-flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-100/90 dark:bg-slate-800/80 text-slate-900 dark:text-white hover:bg-slate-200/80 dark:hover:bg-slate-700/80 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F2547]/40 dark:focus-visible:ring-sky-400/50"
          >
            <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>
          </button>
          <div
            id="rd-more-menu"
            role="menu"
            class="hidden absolute right-0 mt-2 w-52 rounded-xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-700 shadow-lg py-1.5 z-50"
          >
            ${
              canDownloadNow
                ? `<a
                    href="${esc(downloadableAsset.url)}"
                    id="rd-download-item"
                    role="menuitem"
                    class="w-full px-3.5 py-2.5 text-left text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2.5"
                  >
                    <svg class="w-4 h-4 shrink-0 text-slate-500 dark:text-slate-400" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"/></svg>
                    <span>${esc(downloadLabel)}</span>
                  </a>`
                : `<button
                    type="button"
                    id="rd-download-item"
                    role="menuitem"
                    disabled
                    aria-disabled="true"
                    class="w-full px-3.5 py-2.5 text-left text-xs font-medium text-slate-400 dark:text-slate-500 cursor-not-allowed flex items-center gap-2.5 opacity-60"
                  >
                    <svg class="w-4 h-4 shrink-0 text-slate-400 dark:text-slate-500" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3"/></svg>
                    <span>${esc(allowDownload ? 'Download unavailable' : 'Download')}</span>
                  </button>`
            }
            <button
              type="button"
              id="rd-star-rating-btn"
              role="menuitem"
              class="w-full px-3.5 py-2.5 text-left text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2.5"
            >
              <svg class="w-4 h-4 shrink-0 text-amber-500" fill="${avgRating > 0 ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M11.48 3.499a.562.562 0 011.04 0l2.125 5.111a.563.563 0 00.475.345l5.518.442c.499.04.701.663.321.988l-4.204 3.602a.563.563 0 00-.182.557l1.285 5.385a.562.562 0 01-.84.61l-4.725-2.885a.563.563 0 00-.586 0L6.982 20.54a.562.562 0 01-.84-.61l1.285-5.386a.562.562 0 00-.182-.557l-4.204-3.602a.563.563 0 01.321-.988l5.518-.442a.563.563 0 00.475-.345L11.48 3.5z"/></svg>
              <span id="rd-star-rating-label">Rate Content${avgRating > 0 ? ` (${avgRating.toFixed(1)})` : ''}</span>
            </button>
            <button
              type="button"
              id="rd-report-btn"
              role="menuitem"
              class="w-full px-3.5 py-2.5 text-left text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-red-50 hover:text-red-700 dark:hover:bg-red-950/30 dark:hover:text-red-300 flex items-center gap-2.5"
            >
              <svg class="w-4 h-4 shrink-0 text-slate-500 dark:text-slate-400" fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M3 3v1.5M3 21v-6m0 0l2.77-.693a9 9 0 016.208.682l.108.054a9 9 0 006.086.71l3.114-.732a48.524 48.524 0 01-.005-10.499l-3.11.732a9 9 0 01-6.085-.711l-.108-.054a9 9 0 00-6.208-.682L3 4.5M3 15V4.5"/></svg>
              <span>Report Content</span>
            </button>
          </div>
        </div>
      </div>
    `;
    };

    const buildCommentPreviewBodyHtml = () => {
      if (!allowComments) {
        return `<p class="text-xs text-slate-500 dark:text-slate-400">Comments are turned off for this lecture.</p>`;
      }
      const firstRoot =
        commentsState.items.find((it) => !it.parentId) || commentsState.items[0] || null;
      if (!firstRoot) {
        return `<p class="text-xs sm:text-sm text-slate-500 dark:text-slate-400">Be the first to share your thoughts.</p>`;
      }
      const initials = esc(String(firstRoot.userName || 'U').slice(0, 1).toUpperCase());
      return `
        <div class="flex items-start gap-2.5 min-w-0">
          <span class="w-6 h-6 rounded-full bg-[#0F2547] dark:bg-sky-900 text-white text-[10px] font-semibold flex items-center justify-center shrink-0 mt-0.5">${initials}</span>
          <div class="min-w-0 flex-1 text-xs sm:text-[13px] text-slate-700 dark:text-slate-200 leading-snug">
            <span class="font-semibold text-slate-900 dark:text-white mr-1.5">${esc(firstRoot.userName)}</span>
            <span class="line-clamp-2 break-words">${esc(firstRoot.body)}</span>
          </div>
        </div>
      `;
    };

    const renderCommentsPreviewHtml = () => `
      <button
        type="button"
        id="rd-comments-preview-btn"
        aria-controls="rd-comments-drawer-overlay"
        aria-expanded="false"
        class="w-full text-left bg-slate-100/80 hover:bg-slate-100 dark:bg-[#111A2E] dark:hover:bg-[#16213a] border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 sm:p-4 space-y-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F2547]/30 dark:focus-visible:ring-sky-400/40"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm font-semibold text-slate-900 dark:text-white">
            Comments <span id="comments-preview-count" class="font-normal text-slate-500 dark:text-slate-400 tabular-nums ml-1">${commentsState.totalCount}</span>
          </span>
          <span class="text-xs font-medium text-slate-500 dark:text-slate-400">View all</span>
        </div>
        <div id="rd-comments-preview-body">
          ${buildCommentPreviewBodyHtml()}
        </div>
      </button>
    `;

    const renderCommentsInnerHtml = () => `
      ${
        !allowComments
          ? `<p class="text-xs text-slate-500 mb-5">Comments have been disabled by the creator for this publication.</p>`
          : store.user
          ? `<form id="comment-form" class="mb-5 space-y-2.5" novalidate>
              <textarea id="comment-body" rows="3" maxlength="2000" required placeholder="Add a comment or ask a question..." class="w-full px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] focus:outline-none focus:ring-2 focus:ring-[#0F2547]/20 dark:focus:ring-sky-500/30"></textarea>
              <div id="comment-form-error" class="hidden text-xs text-red-600 dark:text-red-400"></div>
              <div class="flex items-center justify-between gap-2">
                <span class="text-[11px] text-slate-400">2–2000 characters</span>
                <button type="submit" id="comment-submit-btn" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 disabled:opacity-60 disabled:cursor-not-allowed transition-colors">Post Comment</button>
              </div>
            </form>`
          : `<p class="text-xs text-slate-500 mb-5"><a href="#/login" class="font-semibold text-[#0F2547] dark:text-sky-400 underline">Sign in</a> to participate in discussion.</p>`
      }
      <div id="comments-thread" class="space-y-3.5">
        ${renderCommentsTree(commentsState, allowComments)}
      </div>
      <div id="comments-pagination-wrap" class="mt-5"></div>
    `;

    const renderCommentsSectionHtml = () => `
      <section id="rd-comments-section" class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6">
        <div class="flex items-center justify-between gap-2 mb-5">
          <h2 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">
            Discussion &amp; Questions <span id="comments-count-label" class="font-mono text-base font-normal text-slate-500 dark:text-slate-400 tabular-nums">(${commentsState.totalCount})</span>
          </h2>
        </div>
        ${renderCommentsInnerHtml()}
      </section>
    `;

    const renderCommentsDrawerHtml = () => `
      <div
        id="rd-comments-drawer-overlay"
        class="hidden fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-[1px] flex items-end lg:items-stretch lg:justify-end"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rd-comments-drawer-title"
      >
        <div class="w-full lg:w-[460px] xl:w-[500px] max-h-[88vh] lg:max-h-full bg-white dark:bg-[#0B1120] border-t lg:border-t-0 lg:border-l border-slate-200 dark:border-slate-800 rounded-t-2xl lg:rounded-none flex flex-col shadow-2xl">
          <div class="flex items-center justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 shrink-0">
            <h2 id="rd-comments-drawer-title" class="text-base font-semibold text-slate-900 dark:text-white">
              Comments <span id="comments-count-label" class="font-normal text-slate-500 dark:text-slate-400 tabular-nums">(${commentsState.totalCount})</span>
            </h2>
            <button
              type="button"
              id="rd-comments-drawer-close"
              aria-label="Close comments"
              class="w-9 h-9 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300"
            >
              <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
            </button>
          </div>
          <div id="rd-comments-section" class="flex-1 overflow-y-auto p-4 sm:p-5">
            ${renderCommentsInnerHtml()}
          </div>
        </div>
      </div>
    `;

    const renderAttachmentsHtml = () => `
      ${
        docFiles.length
          ? `<div class="mt-6 pt-5 border-t border-slate-200 dark:border-slate-800">
              <div class="flex items-center justify-between gap-2 mb-3">
                <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Attached Study Files</h3>
                ${!allowDownload ? `<span class="text-[11px] font-medium text-amber-700 dark:text-amber-400">Downloads disabled by creator</span>` : ''}
              </div>
              <div class="space-y-2">
                ${docFiles
                  .map(
                    (df) => `
                  <div class="flex items-center justify-between gap-3 p-3 rounded-lg border border-slate-200 dark:border-slate-800 text-xs">
                    <span class="truncate">${esc(df.originalName)} (${formatBytes(df.sizeBytes)})</span>
                    ${
                      allowDownload
                        ? `<a href="${esc(withAuthParam(`${df.accessUrl}${df.accessUrl.includes('?') ? '&' : '?'}download=1`))}" class="font-semibold text-[#0F2547] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Download</a>`
                        : `<span class="text-slate-400 whitespace-nowrap shrink-0">View Only</span>`
                    }
                  </div>
                `
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }
      ${
        linkFiles.length
          ? `<div class="mt-6 pt-5 border-t border-slate-200 dark:border-slate-800">
              <h3 class="text-sm font-semibold text-slate-900 dark:text-white mb-3">External Study References</h3>
              <div class="space-y-2">
                ${linkFiles
                  .map((lf) => {
                    const rawHref = String(lf.externalVideoUrl || '').trim();
                    const safeHref = /^https?:\/\//i.test(rawHref) ? rawHref : '';
                    if (!safeHref) return '';
                    return `
                      <div class="flex items-center justify-between gap-3 p-3 rounded-lg border border-slate-200 dark:border-slate-800 text-xs">
                        <span class="truncate font-medium text-slate-800 dark:text-slate-200">${esc(lf.originalName || safeHref)}</span>
                        <a href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#5a1fd8] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Open Link ↗</a>
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            </div>`
          : ''
      }
      ${
        c.tags?.length
          ? `<div class="mt-6 pt-4 border-t border-slate-100 dark:border-slate-800 flex items-center flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span class="font-semibold text-slate-700 dark:text-slate-300">Tags:</span>
              ${c.tags.map((t) => `<a href="/explore?q=${encodeURIComponent(t)}" class="hover:text-[#0F2547] dark:hover:text-sky-400">#${esc(t)}</a>`).join('<span aria-hidden="true">·</span>')}
            </div>`
          : ''
      }
    `;

    const hasExpandableVideoDetails = Boolean(
      c.detailedDescriptionHtml ||
        (processedBody && processedBody.trim().length > 0) ||
        docFiles.length > 0 ||
        linkFiles.length > 0 ||
        (c.tags && c.tags.length > 0)
    );

    const renderSidebarHtml = () => `
      <aside class="lg:col-span-4 space-y-5 lg:sticky lg:top-20">
        <!-- Access / Purchase Card -->
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6">
          <div class="flex items-baseline justify-between mb-4">
            <span class="text-xs font-medium text-slate-500 dark:text-slate-400">Access Tier</span>
            <span class="font-mono text-2xl font-semibold ${c.isFree || c.hasPurchased ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-white'} tabular-nums">
              ${c.isFree ? 'Free' : c.hasPurchased ? 'Free (Unlocked)' : formatInr(c.priceInr)}
            </span>
          </div>
          ${
            c.hasAccess
              ? `<div class="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs font-medium text-emerald-800 dark:text-emerald-300 mb-3">
                  ${c.hasPurchased ? 'Purchased · Now unlocked and free forever in your account.' : c.isFree ? 'Open-access free publication.' : 'Full preview access (Creator / Admin).'}
                </div>
                ${
                  isVideoWatchLayout
                    ? ''
                    : `<button type="button" id="sidebar-open-content-btn" class="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors mb-4">
                  Open Full Content
                </button>`
                }`
              : `<button type="button" id="sidebar-buy-btn" class="w-full py-3 px-4 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors mb-4">
                  ${c.isFree ? 'Sign In & Read Free' : `Pay ${formatInr(c.priceInr)} & Unlock`}
                </button>`
          }
          <dl class="space-y-2.5 text-xs pt-3 border-t border-slate-100 dark:border-slate-800">
            <div class="flex justify-between gap-2"><dt class="text-slate-500">Author</dt><dd class="font-medium text-slate-900 dark:text-slate-200 text-right truncate">${esc(displayAuthorName)}</dd></div>
            ${c.publisherName ? `<div class="flex justify-between gap-2"><dt class="text-slate-500">Publisher</dt><dd class="font-medium text-slate-900 dark:text-slate-200 text-right truncate">${esc(c.publisherName)}</dd></div>` : ''}
            ${c.classLevel ? `<div class="flex justify-between gap-2"><dt class="text-slate-500">Class / Level</dt><dd class="font-medium text-slate-900 dark:text-slate-200 text-right truncate">${esc(c.classLevel)}</dd></div>` : ''}
            ${c.chapter ? `<div class="flex justify-between gap-2"><dt class="text-slate-500">Chapter</dt><dd class="font-medium text-slate-900 dark:text-slate-200 text-right truncate">${esc(c.chapter)}</dd></div>` : ''}
            ${c.topic ? `<div class="flex justify-between gap-2"><dt class="text-slate-500">Topic</dt><dd class="font-medium text-slate-900 dark:text-slate-200 text-right truncate">${esc(c.topic)}</dd></div>` : ''}
            <div class="flex justify-between"><dt class="text-slate-500">Format</dt><dd class="font-medium text-slate-900 dark:text-slate-200">${esc(c.contentType)}</dd></div>
            <div class="flex justify-between"><dt class="text-slate-500">Language</dt><dd class="font-medium text-slate-900 dark:text-slate-200">${esc(c.language)}</dd></div>
            <div class="flex justify-between"><dt class="text-slate-500">${c.durationSeconds ? 'Duration' : 'Est. Study Time'}</dt><dd class="font-mono text-slate-900 dark:text-slate-200 tabular-nums">${c.durationSeconds ? esc(formatDurationShort(c.durationSeconds)) : `${c.readingTimeMins} min`}</dd></div>
            <div class="flex justify-between"><dt class="text-slate-500">Attached Files</dt><dd class="font-mono text-slate-900 dark:text-slate-200 tabular-nums">${files.length}</dd></div>
          </dl>
        </div>

        ${
          !isVideoWatchLayout && tocItems.length
            ? `<div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-6">
                <h3 class="text-xs font-semibold text-slate-500 dark:text-slate-400 mb-3">Table of Contents</h3>
                <nav class="space-y-2 text-sm">
                  ${tocItems
                    .map(
                      (item) =>
                        `<button type="button" data-scroll-target="${esc(item.id)}" class="toc-link block w-full text-left text-slate-600 dark:text-slate-300 hover:text-[#0F2547] dark:hover:text-sky-400 ${item.level === 'h3' ? 'pl-4 text-xs' : 'font-medium'}">${esc(item.text)}</button>`
                    )
                    .join('')}
                </nav>
              </div>`
            : ''
        }

        <!-- Creator Profile Card -->
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6">
          <div class="flex items-center gap-3 mb-3">
            <div class="w-11 h-11 rounded-full bg-[#0F2547] dark:bg-sky-900 text-white font-display font-semibold flex items-center justify-center shrink-0">
              ${esc(creator.name.slice(0, 2).toUpperCase())}
            </div>
            <div class="min-w-0">
              <a href="/creator-profile/${creator.id}" class="font-semibold text-sm text-slate-900 dark:text-white hover:underline block truncate">${esc(creator.name)}</a>
              <p class="text-xs text-slate-500 dark:text-slate-400 truncate">${esc(creator.tagline || 'Published Author')}</p>
            </div>
          </div>
          ${creator.bio ? `<p class="text-xs text-slate-600 dark:text-slate-400 leading-relaxed mb-4">${esc(creator.bio)}</p>` : ''}
          <div class="flex items-center gap-2">
            <button type="button" class="rd-follow-btn flex-1 py-2 px-3 text-xs font-semibold rounded-lg border transition-colors ${
              isFollowing
                ? 'border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100'
                : 'bg-[#0F2547] border-[#0F2547] text-white dark:bg-sky-500 dark:border-sky-500 dark:text-slate-950'
            }">
              ${isFollowing ? 'Following' : 'Follow'}
            </button>
            <a href="/creator-profile/${creator.id}" class="py-2 px-3 text-xs font-semibold rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800">
              Profile
            </a>
          </div>
        </div>
      </aside>
    `;

    const renderReviewsSectionHtml = () => `
      <section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6">
        <div class="flex flex-wrap items-baseline justify-between gap-4 mb-5">
          <div>
            <h2 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">Reader Reviews</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">
              ${c.isFree ? 'Open to registered readers.' : 'Only verified purchasers can submit reviews on paid publications.'}
            </p>
          </div>
          <div class="font-mono text-base font-semibold text-slate-900 dark:text-white tabular-nums">
            ★ ${Number(c.avgRating || 0).toFixed(1)} <span class="text-xs font-normal text-slate-500">(${c.reviewsCount})</span>
          </div>
        </div>

        ${
          !allowReviews
            ? `<p class="text-xs text-slate-500 mb-5">Reviews have been disabled by the creator for this publication.</p>`
            : c.canReview
            ? `<form id="review-form" class="mb-6 p-4 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-slate-800 space-y-3.5">
                <div class="flex flex-wrap items-center justify-between gap-3">
                  <span class="text-sm font-semibold text-slate-900 dark:text-white">Write your review</span>
                  <div class="flex items-center gap-1" id="star-picker">
                    ${[1, 2, 3, 4, 5]
                      .map(
                        (n) =>
                          `<button type="button" data-star="${n}" class="star-btn text-xl leading-none px-0.5 text-amber-500" aria-label="${n} stars">★</button>`
                      )
                      .join('')}
                  </div>
                </div>
                <input type="hidden" name="rating" id="review-rating-input" value="5" />
                <input name="title" placeholder="Headline (optional)" class="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
                <textarea name="body" rows="3" required placeholder="Share how useful this resource was for your study or teaching..." class="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]"></textarea>
                <button type="submit" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950">Submit Review</button>
              </form>`
            : !store.user
            ? `<p class="text-xs text-slate-500 mb-5"><a href="#/login" class="font-semibold text-[#0F2547] dark:text-sky-400 underline">Sign in</a> to review or comment.</p>`
            : `<p class="text-xs text-slate-500 mb-5">Purchase this publication to unlock verified-purchase review privileges.</p>`
        }

        <div id="reviews-list" class="divide-y divide-slate-100 dark:divide-slate-800">
          ${
            data.reviews?.length
              ? data.reviews
                  .map(
                    (r) => `
                <div class="py-4 first:pt-0">
                  <div class="flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400 mb-1">
                    <div>
                      <span class="font-semibold text-slate-900 dark:text-white">${esc(r.userName)}</span>
                      ${r.isVerifiedPurchase ? '<span class="mx-1.5">·</span><span class="text-emerald-700 dark:text-emerald-400 font-medium">Verified Purchase</span>' : ''}
                      <span class="mx-1.5">·</span>
                      <span>${formatDate(r.createdAt)}</span>
                    </div>
                    <span class="font-mono text-amber-600 dark:text-amber-400">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
                  </div>
                  ${r.title ? `<div class="text-sm font-semibold text-slate-900 dark:text-white mb-1">${esc(r.title)}</div>` : ''}
                  <p class="text-sm text-slate-600 dark:text-slate-300">${esc(r.body)}</p>
                </div>
              `
                  )
                  .join('')
              : `<p class="text-sm text-slate-500">No reviews yet. Be the first to share feedback.</p>`
          }
        </div>
      </section>
    `;

    const renderPdfAndGalleryHtml = () => `
      ${
        pdfFiles.length
          ? `<section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6">
              <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
                <h2 class="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-white">PDF Document Reader</h2>
                <div class="flex items-center gap-2 text-xs">
                  <button type="button" id="pdf-zoom-out" class="min-w-[34px] min-h-[34px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">−</button>
                  <span id="pdf-zoom-label" class="font-mono tabular-nums w-12 text-center">100%</span>
                  <button type="button" id="pdf-zoom-in" class="min-w-[34px] min-h-[34px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">+</button>
                  <button type="button" id="pdf-fullscreen-btn" class="min-h-[34px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold text-[#0F2547] dark:text-sky-400 whitespace-nowrap">Full Screen</button>
                </div>
              </div>
              ${pdfFiles
                .map((pf, idx) => {
                  const pdfFullUrl = `${withAuthParam(pf.accessUrl)}${isPaidContent ? '#toolbar=0&navpanes=0' : '#toolbar=1'}`;
                  const deferPdfAttr =
                    !isVideoWatchLayout
                      ? `data-pdf-src="${esc(pdfFullUrl)}"`
                      : `src="${esc(pdfFullUrl)}" loading="lazy"`;
                  const frameId = idx === 0 ? 'pdf-viewer-frame' : `pdf-viewer-frame-${idx}`;
                  return `<div class="space-y-3">
                    <div class="relative overflow-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 h-[380px] sm:h-[520px] lg:h-[600px]">
                      <iframe id="${frameId}" ${deferPdfAttr} class="sp-pdf-viewer-frame w-full h-full transition-transform origin-top-left" title="${esc(pf.originalName)}"></iframe>
                    </div>
                    <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                      <span class="truncate">${esc(pf.originalName)} · ${formatBytes(pf.sizeBytes)}</span>
                      ${
                        isPaidContent || !allowDownload
                          ? `<span class="text-[11px] font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap shrink-0">${!allowDownload ? 'Downloads Disabled by Creator' : 'Protected View · Download Disabled'}</span>`
                          : `<a href="${esc(withAuthParam(`${pf.accessUrl}${pf.accessUrl.includes('?') ? '&' : '?'}download=1`))}" class="font-semibold text-[#0F2547] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Download PDF</a>`
                      }
                    </div>
                  </div>`;
                })
                .join('')}
            </section>`
          : ''
      }
      ${
        imageFiles.length
          ? `<section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6">
              <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
                <h2 class="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-white">Attached Gallery (${imageFiles.length} Photo${imageFiles.length > 1 ? 's' : ''})</h2>
                <span class="text-xs text-slate-500">Click any photo to view full size</span>
              </div>
              <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
                ${imageFiles
                  .map((imgFile, i) => {
                    const imgFullSrc = withAuthParam(imgFile.accessUrl);
                    const imgThumbSrc = withThumbWidth(imgFile.accessUrl, 480);
                    const dlUrl =
                      isPaidContent || !allowDownload
                        ? ''
                        : withAuthParam(`${imgFile.accessUrl}${imgFile.accessUrl.includes('?') ? '&' : '?'}download=1`);
                    return `
                      <button type="button" data-gallery-src="${esc(imgFullSrc)}" data-gallery-name="${esc(imgFile.originalName)}" data-gallery-dl="${esc(dlUrl)}" class="rd-gallery-item group text-left rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120] hover:border-[#0F2547] dark:hover:border-sky-400 transition-colors">
                        <div class="aspect-[4/3] w-full overflow-hidden bg-slate-100 dark:bg-slate-900">
                          <img src="${esc(imgThumbSrc)}" data-full-src="${esc(imgFullSrc)}" alt="${esc(imgFile.originalName || `Photo ${i + 1}`)}" loading="lazy" decoding="async" ${isPaidContent ? 'draggable="false"' : ''} class="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200 ${isPaidContent ? 'pointer-events-none select-none' : ''}" />
                        </div>
                        <div class="px-2.5 py-1.5 text-[11px] text-slate-600 dark:text-slate-300 truncate">${esc(imgFile.originalName)}</div>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </section>`
          : ''
      }
    `;

    if (isVideoWatchLayout) {
      const pubDateFull = formatDate(c.publishedAt || c.createdAt);
      const pubDateCompact = formatRelativeUploadTime(c.publishedAt || c.createdAt) || pubDateFull;
      container.innerHTML = `
        <div class="max-w-[1440px] mx-auto px-3 sm:px-6 lg:px-8 py-3 sm:py-5">
          <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:gap-7 items-start">
            <!-- Primary Free Video Watch Column (YouTube Mobile-First Layout, no resume banner) -->
            <div class="lg:col-span-8 space-y-3 min-w-0">
              <!-- Video Player -->
              <section id="rd-video-section" class="space-y-2.5">
                ${renderVideoPlayersHtml()}
                <div id="rd-video-complete-card" class="hidden rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 sm:p-5 space-y-4">
                  <div class="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div class="text-xs font-semibold text-emerald-700 dark:text-emerald-400">Lecture Completed</div>
                      <div class="font-display text-lg font-semibold text-slate-900 dark:text-white mt-0.5">You completed: ${esc(c.title)}</div>
                    </div>
                    <button type="button" id="rd-replay-video-btn" class="px-3.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E] text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800">Replay Video</button>
                  </div>
                  <div id="rd-complete-next-wrap" class="hidden space-y-2.5">
                    <div class="text-xs font-semibold text-slate-600 dark:text-slate-300">Up Next</div>
                    <div id="rd-complete-next-list" class="grid grid-cols-1 sm:grid-cols-2 gap-3"></div>
                  </div>
                </div>
              </section>

              <!-- YouTube-style Title + Info Row + Creator Row + Action Row -->
              <header class="space-y-2.5 pt-0.5">
                <div class="space-y-1">
                  <h1 id="rd-video-title" class="text-[18px] sm:text-xl lg:text-[22px] font-bold tracking-[-0.015em] leading-[1.3] text-slate-900 dark:text-white line-clamp-2 break-words">
                    ${esc(c.title)}
                  </h1>
                  <button type="button" id="rd-title-toggle-btn" class="hidden text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">
                    Show full title
                  </button>
                </div>

                <!-- Compact Info Line: @username · views · date -->
                <div class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs sm:text-[13px] text-slate-600 dark:text-slate-400 tabular-nums">
                  ${
                    creatorHandle
                      ? `<a href="/creator-profile/${creator.id}" class="font-medium text-slate-800 dark:text-slate-200 hover:underline">@${esc(creatorHandle)}</a><span aria-hidden="true">·</span>`
                      : ''
                  }
                  <span class="font-medium text-slate-700 dark:text-slate-300"><span id="rd-view-count" data-content-id="${esc(c.id)}">${esc(formatEngagementCount(c.viewsCount))}</span> views</span>
                  <span aria-hidden="true">·</span>
                  <time title="${esc(pubDateFull)}">${esc(pubDateCompact)}</time>
                </div>

                <!-- Single Unified Creator Profile + Engagement Action Row (No separate second row) -->
                ${renderUnifiedCreatorActionRowHtml()}
              </header>

              <!-- Compact Expandable Description -->
              <section id="rd-video-desc-box" class="bg-slate-100/80 dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 sm:p-4 space-y-2">
                <p id="rd-video-desc-preview" class="text-xs sm:text-sm text-slate-700 dark:text-slate-200 leading-relaxed line-clamp-2">${esc(c.shortDescription || '')}</p>
                <div id="rd-video-desc-extra" class="hidden pt-3 mt-1 border-t border-slate-200 dark:border-slate-800 space-y-3">
                  <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                    <span class="font-medium text-slate-700 dark:text-slate-200">${esc(formatEngagementCount(c.viewsCount))} views</span>
                    <span aria-hidden="true">·</span>
                    <span>Published ${esc(pubDateFull)}</span>
                    ${c.categoryName ? `<span aria-hidden="true">·</span><span>${esc(c.categoryName)}</span>` : ''}
                    ${c.subjectName ? `<span aria-hidden="true">·</span><span>${esc(c.subjectName)}</span>` : ''}
                    ${c.contentType ? `<span aria-hidden="true">·</span><span>${esc(c.contentType)}</span>` : ''}
                  </div>
                  ${
                    Array.isArray(c.tags) && c.tags.length > 0
                      ? `<div class="flex flex-wrap gap-1.5">${c.tags.slice(0, 12).map((t) => `<span class="text-[11px] font-medium text-[#0F2547] dark:text-sky-300 bg-slate-200/70 dark:bg-slate-800 px-2 py-0.5 rounded">#${esc(t)}</span>`).join('')}</div>`
                      : ''
                  }
                  ${c.detailedDescriptionHtml ? `<div class="reading-prose text-sm">${c.detailedDescriptionHtml}</div>` : ''}
                  ${processedBody ? `<div class="reading-prose text-sm">${processedBody}</div>` : ''}
                  ${renderAttachmentsHtml()}
                </div>
                <button type="button" id="rd-desc-toggle-btn" aria-expanded="false" class="text-xs font-semibold text-slate-900 dark:text-white hover:underline">more</button>
              </section>

              <!-- Compact Comment Preview Box (opens full drawer/panel) -->
              ${renderCommentsPreviewHtml()}

              <!-- Attached PDFs & Gallery (only when attached alongside lecture video) -->
              ${renderPdfAndGalleryHtml()}
            </div>

            <!-- Right Rail (Desktop) / Below Comments (Mobile): Recommended Videos without heading -->
            <aside class="lg:col-span-4 min-w-0">
              <div id="rd-recommendations-slot"></div>
            </aside>
          </div>
        </div>
        ${renderCommentsDrawerHtml()}
      `;
    } else {
    container.innerHTML = `
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-10">
        <!-- Breadcrumb -->
        <nav class="text-xs text-slate-500 dark:text-slate-400 mb-5 sm:mb-6 flex items-center gap-2 flex-wrap">
          <a href="/" class="hover:text-slate-900 dark:hover:text-white">Home</a>
          <span>/</span>
          <a href="/explore" class="hover:text-slate-900 dark:hover:text-white">Explore</a>
          ${c.categorySlug ? `<span>/</span><a href="/explore?category=${esc(c.categorySlug)}" class="hover:text-slate-900 dark:hover:text-white">${esc(c.categoryName)}</a>` : ''}
          <span>/</span>
          <span class="text-slate-800 dark:text-slate-200 truncate max-w-[200px] sm:max-w-xs">${esc(c.title)}</span>
        </nav>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-start">
          <!-- Main Reading & Media Column -->
          <div class="lg:col-span-8 space-y-6 sm:space-y-8 min-w-0">
            <header class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl">
              ${c.coverImageUrl ? `<div class="rounded-t-xl overflow-hidden">${renderCoverImage(c.coverImageUrl, c.title, 'aspect-[16/8] sm:aspect-[16/7]')}</div>` : ''}
              <div class="p-4 sm:p-8">
                <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500 dark:text-slate-400 mb-3">
                  <span>${esc(c.categoryName || 'General')}</span>
                  ${c.subjectName ? `<span aria-hidden="true">·</span><span>${esc(c.subjectName)}</span>` : ''}
                  ${c.classLevel ? `<span aria-hidden="true">·</span><span>${esc(c.classLevel)}</span>` : ''}
                  ${c.studyLabel ? `<span aria-hidden="true">·</span><span class="font-medium text-[#0F2547] dark:text-sky-400">${esc(c.studyLabel)}</span>` : ''}
                  <span aria-hidden="true">·</span>
                  <span>${esc(c.contentType)}</span>
                  <span aria-hidden="true">·</span>
                  <span>${esc(c.language)}</span>
                  <span aria-hidden="true">·</span>
                  <span class="tabular-nums">${c.durationSeconds ? esc(formatDurationShort(c.durationSeconds)) : `${c.readingTimeMins} min read`}</span>
                  ${c.visibility === 'members' ? `<span aria-hidden="true">·</span><span class="font-medium text-[#5a1fd8] dark:text-sky-400">Members Only</span>` : ''}
                  ${c.visibility === 'private' ? `<span aria-hidden="true">·</span><span class="font-medium text-amber-700 dark:text-amber-400">Private (Creator Preview)</span>` : ''}
                </div>
                ${
                  c.chapter || c.topic
                    ? `<div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 mb-2">
                        ${c.chapter ? `<span>Chapter: <strong class="text-slate-700 dark:text-slate-200">${esc(c.chapter)}</strong></span>` : ''}
                        ${c.chapter && c.topic ? `<span aria-hidden="true">·</span>` : ''}
                        ${c.topic ? `<span>Topic: <strong class="text-slate-700 dark:text-slate-200">${esc(c.topic)}</strong></span>` : ''}
                      </div>`
                    : ''
                }

                <h1 class="font-display text-2xl sm:text-3xl lg:text-4xl font-semibold text-slate-900 dark:text-white leading-tight mb-3 sm:mb-4">
                  ${esc(c.title)}
                </h1>
                <p class="text-sm sm:text-base text-slate-600 dark:text-slate-300 leading-relaxed mb-5 sm:mb-6">
                  ${esc(c.shortDescription)}
                </p>

                <div class="space-y-2.5 pt-4 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
                  <div class="flex items-center gap-x-3 gap-y-1 flex-wrap tabular-nums">
                    ${creatorHandle ? `<a href="/creator-profile/${creator.id}" class="font-medium text-slate-800 dark:text-slate-200 hover:underline">@${esc(creatorHandle)}</a><span aria-hidden="true">·</span>` : ''}
                    ${c.publisherName ? `<span>Published by <strong class="font-semibold text-slate-800 dark:text-slate-200">${esc(c.publisherName)}</strong></span><span aria-hidden="true">·</span>` : ''}
                    <span class="inline-flex items-center gap-1 text-slate-900 dark:text-white font-medium" title="Views">
                      ${renderEyeSvg('w-3.5 h-3.5 shrink-0')}
                      <span id="rd-view-count" data-content-id="${esc(c.id)}">${esc(formatEngagementCount(c.viewsCount))}</span> views
                    </span>
                    <span aria-hidden="true">·</span>
                    <span title="${esc(formatDate(c.publishedAt || c.createdAt))}">${esc(formatRelativeUploadTime(c.publishedAt || c.createdAt) || formatDate(c.publishedAt || c.createdAt))}</span>
                    <span aria-hidden="true">·</span>
                    <span>★ ${Number(c.avgRating || 0) > 0 ? Number(c.avgRating).toFixed(1) : 'Unrated'} (${c.reviewsCount})</span>
                  </div>
                  ${renderUnifiedCreatorActionRowHtml()}
                </div>
              </div>
            </header>

            <!-- Inline Mobile / Tablet Quick Action Bar (when locked or before opening content) -->
            ${
              !c.hasAccess
                ? `<div class="lg:hidden bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div>
                      <div class="text-xs text-slate-500 dark:text-slate-400">${c.isFree ? 'Free Publication · Sign In Required to Read' : 'Premium Publication · Instant Lifetime Access'}</div>
                      <div class="font-mono text-xl font-semibold ${c.isFree ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-900 dark:text-white'} tabular-nums">${c.isFree ? 'Free' : formatInr(c.priceInr)}</div>
                    </div>
                    <button type="button" id="mobile-buy-btn" class="w-full sm:w-auto min-h-[44px] px-5 py-2.5 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors whitespace-nowrap shrink-0">
                      ${c.isFree ? 'Sign In & Read Free' : `Pay ${formatInr(c.priceInr)} & Unlock`}
                    </button>
                  </div>`
                : ''
            }

            <!-- Full Content & Protected Media Container -->
            ${
              c.hasAccess
                ? `
                  <!-- Gate Banner: Cover & Details shown first for reading items; Video Lectures open immediately when unlocked -->
                  <section id="rd-content-gate" class="${videoFiles.length > 0 ? 'hidden ' : ''}bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-8 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
                    <div class="space-y-1.5">
                      <div class="text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                        ${c.hasPurchased ? 'Payment Verified · Unlocked in Your Library' : c.isFree ? 'Free Access Unlocked' : 'Full Access (Creator / Admin)'}
                      </div>
                      <h2 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">Ready to Read Full Content</h2>
                      <p class="text-sm text-slate-600 dark:text-slate-400">
                        Cover page and details are displayed above. Click below to open the complete study notes, diagrams, and attached files.
                      </p>
                    </div>
                    <button type="button" id="rd-open-content-btn" class="w-full sm:w-auto min-h-[44px] px-6 py-3 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors whitespace-nowrap shrink-0">
                      Open Full Content
                    </button>
                  </section>

                  <div id="rd-unlocked-content" data-paid-protected="${isPaidContent ? '1' : '0'}" class="${videoFiles.length > 0 ? '' : 'hidden '}space-y-6 sm:space-y-8 ${isPaidContent ? 'sp-protected-reader relative' : ''}">
                    <!-- Video Lecture Player -->
                    ${
                      videoFiles.length
                        ? `<section id="rd-video-section" class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6 space-y-4">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                              <h2 class="font-display text-xl font-semibold text-slate-900 dark:text-white">Video Lecture</h2>
                              ${isPaidContent ? `<span class="text-xs font-medium text-amber-700 dark:text-amber-400">Protected Stream</span>` : ''}
                            </div>
                            ${videoFiles
                              .map((vf, vIdx) => {
                                if (vf.externalVideoUrl) {
                                  const resolved = resolveVideoEmbed(vf.externalVideoUrl);
                                  const embedSrc = resolved ? resolved.embedUrl : vf.externalVideoUrl;
                                  const watchHref = resolved ? resolved.watchUrl : vf.externalVideoUrl;
                                  const providerLabel = resolved ? resolved.provider : 'Video';
                                  const ytVidAttr =
                                    resolved?.provider === 'YouTube' && resolved?.videoId
                                      ? `data-yt-video-id="${esc(resolved.videoId)}"`
                                      : '';
                                  const isYouTubeFacade =
                                    resolved?.provider === 'YouTube' &&
                                    (Boolean(resolved.videoId) || Boolean(resolved.isPlaylist));
                                  const posterUrl =
                                    c.coverImageUrl ||
                                    (resolved?.videoId
                                      ? `https://i.ytimg.com/vi/${encodeURIComponent(resolved.videoId)}/hqdefault.jpg`
                                      : '');
                                  const videoLabel = vf.originalName || c.title;
                                  return `<div class="space-y-2.5">
                                      <div class="relative aspect-video w-full rounded-xl overflow-hidden bg-slate-950 border border-slate-200 dark:border-slate-800 shadow-sm" data-yt-facade-container="${vIdx}">
                                        ${
                                          isYouTubeFacade
                                            ? `<button
                                                type="button"
                                                id="sp-yt-facade-${vIdx}"
                                                class="sp-yt-facade-btn group relative w-full h-full block text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                                                data-yt-idx="${vIdx}"
                                                data-yt-embed="${esc(embedSrc)}"
                                                data-yt-title="${esc(videoLabel)}"
                                                ${ytVidAttr}
                                                aria-label="Play video lecture: ${esc(videoLabel)}"
                                              >
                                                ${
                                                  posterUrl
                                                    ? `<img src="${esc(posterUrl)}" alt="${esc(videoLabel)}" ${vIdx === 0 ? 'loading="eager" fetchpriority="high" decoding="sync"' : 'loading="lazy" decoding="async"'} class="w-full h-full object-cover opacity-90 group-hover:opacity-100 group-hover:scale-[1.01] transition-all duration-200" />`
                                                    : `<div class="w-full h-full bg-gradient-to-br from-[#0F2547] to-[#1B3B6F]"></div>`
                                                }
                                                <span class="absolute inset-0 bg-gradient-to-t from-black/70 via-black/25 to-black/10 flex flex-col items-center justify-center gap-3 p-4">
                                                  <span class="w-16 h-16 sm:w-[68px] sm:h-[68px] rounded-full bg-[#0F2547]/95 group-hover:bg-[#1B3B6F] border-2 border-white/80 text-white flex items-center justify-center shadow-xl transition-transform group-hover:scale-105">
                                                    <svg class="w-7 h-7 translate-x-0.5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
                                                  </span>
                                                  <span class="px-3 py-1 rounded-md bg-black/75 text-white text-xs font-semibold tracking-wide">
                                                    Play Lecture Video${c.durationSeconds ? ` · ${esc(formatDurationShort(c.durationSeconds))}` : ''}
                                                  </span>
                                                </span>
                                              </button>`
                                            : `<iframe
                                                id="sp-yt-player-${vIdx}"
                                                ${ytVidAttr}
                                                src="${esc(embedSrc)}"
                                                title="${esc(videoLabel)}"
                                                loading="lazy"
                                                class="w-full h-full border-0"
                                                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                                                referrerpolicy="strict-origin-when-cross-origin"
                                                allowfullscreen
                                              ></iframe>`
                                        }
                                      </div>
                                      <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                                        <span class="truncate">${esc(videoLabel)}</span>
                                        ${
                                          isPaidContent
                                            ? `<span class="text-[11px] font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap shrink-0">Protected Playback</span>`
                                            : `<a href="${esc(watchHref)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#5a1fd8] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Open on ${esc(providerLabel)} ↗</a>`
                                        }
                                      </div>
                                    </div>`;
                                }
                                return `<div class="space-y-2">
                                    <div class="sp-video-wrap relative rounded-lg overflow-hidden bg-black">
                                      <video id="sp-html5-video-${vIdx}" controls controlsList="${isPaidContent ? 'nodownload noplaybackrate nofullscreen' : 'nodownload'}" ${isPaidContent ? 'disablePictureInPicture' : ''} class="w-full rounded-lg bg-black max-h-[480px]" src="${esc(withAuthParam(vf.accessUrl))}"></video>
                                      ${
                                        isPaidContent
                                          ? `<button type="button" class="sp-video-fs-btn absolute top-2.5 right-2.5 z-30 px-2.5 py-1 rounded bg-black/70 hover:bg-black/90 text-white text-[11px] font-semibold border border-white/20">Full Screen</button>`
                                          : ''
                                      }
                                    </div>
                                    <p class="text-xs text-slate-500">${esc(vf.originalName)} · ${formatBytes(vf.sizeBytes)}</p>
                                  </div>`;
                              })
                              .join('')}
                            <div id="rd-video-complete-card" class="hidden rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 sm:p-5 space-y-4">
                              <div class="flex flex-wrap items-center justify-between gap-3">
                                <div>
                                  <div class="text-xs font-semibold text-emerald-700 dark:text-emerald-400">Lecture Completed</div>
                                  <div class="font-display text-lg font-semibold text-slate-900 dark:text-white mt-0.5">You completed: ${esc(c.title)}</div>
                                </div>
                                <button type="button" id="rd-replay-video-btn" class="px-3.5 py-1.5 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E] text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800">Replay Video</button>
                              </div>
                              <div id="rd-complete-next-wrap" class="hidden space-y-2.5">
                                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300">Next Recommended Study Videos</div>
                                <div id="rd-complete-next-list" class="grid grid-cols-1 sm:grid-cols-2 gap-3"></div>
                              </div>
                            </div>
                          </section>`
                        : ''
                    }

                    <!-- In-Browser PDF Document Viewer -->
                    ${
                      pdfFiles.length
                        ? `<section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6">
                            <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
                              <h2 class="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-white">PDF Document Reader</h2>
                              <div class="flex items-center gap-2 text-xs">
                                <button type="button" id="pdf-zoom-out" class="min-w-[34px] min-h-[34px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">−</button>
                                <span id="pdf-zoom-label" class="font-mono tabular-nums w-12 text-center">100%</span>
                                <button type="button" id="pdf-zoom-in" class="min-w-[34px] min-h-[34px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">+</button>
                                <button type="button" id="pdf-fullscreen-btn" class="min-h-[34px] px-2.5 py-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold text-[#0F2547] dark:text-sky-400 whitespace-nowrap">Full Screen</button>
                              </div>
                            </div>
                            ${pdfFiles
                              .map((pf, idx) => {
                                const pdfFullUrl = `${withAuthParam(pf.accessUrl)}${isPaidContent ? '#toolbar=0&navpanes=0' : '#toolbar=1'}`;
                                const deferPdfAttr =
                                  videoFiles.length === 0
                                    ? `data-pdf-src="${esc(pdfFullUrl)}"`
                                    : `src="${esc(pdfFullUrl)}" loading="lazy"`;
                                const frameId = idx === 0 ? 'pdf-viewer-frame' : `pdf-viewer-frame-${idx}`;
                                return `<div class="space-y-3">
                                  <div class="relative overflow-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 h-[380px] sm:h-[520px] lg:h-[600px]">
                                    <iframe id="${frameId}" ${deferPdfAttr} class="sp-pdf-viewer-frame w-full h-full transition-transform origin-top-left" title="${esc(pf.originalName)}"></iframe>
                                  </div>
                                  <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                                    <span class="truncate">${esc(pf.originalName)} · ${formatBytes(pf.sizeBytes)}</span>
                                    ${
                                      isPaidContent || !allowDownload
                                        ? `<span class="text-[11px] font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap shrink-0">${!allowDownload ? 'Downloads Disabled by Creator' : 'Protected View · Download Disabled'}</span>`
                                        : `<a href="${esc(withAuthParam(`${pf.accessUrl}${pf.accessUrl.includes('?') ? '&' : '?'}download=1`))}" class="font-semibold text-[#0F2547] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Download PDF</a>`
                                    }
                                  </div>
                                </div>`;
                              })
                              .join('')}
                          </section>`
                        : ''
                    }

                    <!-- Attached Photo Gallery (Multi-Image Uploads) -->
                    ${
                      imageFiles.length
                        ? `<section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-6">
                            <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
                              <h2 class="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-white">Attached Gallery (${imageFiles.length} Photo${imageFiles.length > 1 ? 's' : ''})</h2>
                              <span class="text-xs text-slate-500">Click any photo to view full size</span>
                            </div>
                            <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
                              ${imageFiles
                                .map((imgFile, i) => {
                                  const imgFullSrc = withAuthParam(imgFile.accessUrl);
                                  const imgThumbSrc = withThumbWidth(imgFile.accessUrl, 480);
                                  const dlUrl =
                                    isPaidContent || !allowDownload
                                      ? ''
                                      : withAuthParam(`${imgFile.accessUrl}${imgFile.accessUrl.includes('?') ? '&' : '?'}download=1`);
                                  return `
                                    <button type="button" data-gallery-src="${esc(imgFullSrc)}" data-gallery-name="${esc(imgFile.originalName)}" data-gallery-dl="${esc(dlUrl)}" class="rd-gallery-item group text-left rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120] hover:border-[#0F2547] dark:hover:border-sky-400 transition-colors">
                                      <div class="aspect-[4/3] w-full overflow-hidden bg-slate-100 dark:bg-slate-900">
                                        <img src="${esc(imgThumbSrc)}" data-full-src="${esc(imgFullSrc)}" alt="${esc(imgFile.originalName || `Photo ${i + 1}`)}" loading="lazy" decoding="async" ${isPaidContent ? 'draggable="false"' : ''} class="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200 ${isPaidContent ? 'pointer-events-none select-none' : ''}" />
                                      </div>
                                      <div class="px-2.5 py-1.5 text-[11px] text-slate-600 dark:text-slate-300 truncate">${esc(imgFile.originalName)}</div>
                                    </button>
                                  `;
                                })
                                .join('')}
                            </div>
                          </section>`
                        : ''
                    }

                    <!-- Unlocked Main Body -->
                    <section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-10">
                      ${
                        c.detailedDescriptionHtml
                          ? `<div class="mb-6 pb-6 border-b border-slate-100 dark:border-slate-800 space-y-2">
                              <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Detailed Overview</div>
                              <div class="reading-prose text-sm sm:text-base">${c.detailedDescriptionHtml}</div>
                            </div>`
                          : ''
                      }
                      <div class="reading-prose">${processedBody || '<p>No inline text content attached; see media or PDF files above.</p>'}</div>

                      ${
                        docFiles.length
                          ? `<div class="mt-8 pt-6 border-t border-slate-200 dark:border-slate-800">
                              <div class="flex items-center justify-between gap-2 mb-3">
                                <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Attached Study Files</h3>
                                ${!allowDownload ? `<span class="text-[11px] font-medium text-amber-700 dark:text-amber-400">Downloads disabled by creator</span>` : ''}
                              </div>
                              <div class="space-y-2">
                                ${docFiles
                                  .map(
                                    (df) => `
                                  <div class="flex items-center justify-between gap-3 p-3 rounded-lg border border-slate-200 dark:border-slate-800 text-xs">
                                    <span class="truncate">${esc(df.originalName)} (${formatBytes(df.sizeBytes)})</span>
                                    ${
                                      allowDownload
                                        ? `<a href="${esc(withAuthParam(`${df.accessUrl}${df.accessUrl.includes('?') ? '&' : '?'}download=1`))}" class="font-semibold text-[#0F2547] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Download</a>`
                                        : `<span class="text-slate-400 whitespace-nowrap shrink-0">View Only</span>`
                                    }
                                  </div>
                                `
                                  )
                                  .join('')}
                              </div>
                            </div>`
                          : ''
                      }

                      ${
                        linkFiles.length
                          ? `<div class="mt-8 pt-6 border-t border-slate-200 dark:border-slate-800">
                              <h3 class="text-sm font-semibold text-slate-900 dark:text-white mb-3">External Study References</h3>
                              <div class="space-y-2">
                                ${linkFiles
                                  .map((lf) => {
                                    const rawHref = String(lf.externalVideoUrl || '').trim();
                                    const safeHref = /^https?:\/\//i.test(rawHref) ? rawHref : '';
                                    if (!safeHref) return '';
                                    return `
                                      <div class="flex items-center justify-between gap-3 p-3 rounded-lg border border-slate-200 dark:border-slate-800 text-xs">
                                        <span class="truncate font-medium text-slate-800 dark:text-slate-200">${esc(lf.originalName || safeHref)}</span>
                                        <a href="${esc(safeHref)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#5a1fd8] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Open Link ↗</a>
                                      </div>
                                    `;
                                  })
                                  .join('')}
                              </div>
                            </div>`
                          : ''
                      }

                      ${
                        c.tags?.length
                          ? `<div class="mt-8 pt-5 border-t border-slate-100 dark:border-slate-800 flex items-center flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                              <span class="font-semibold text-slate-700 dark:text-slate-300">Tags:</span>
                              ${c.tags.map((t) => `<a href="/explore?q=${encodeURIComponent(t)}" class="hover:text-[#0F2547] dark:hover:text-sky-400">#${esc(t)}</a>`).join('<span aria-hidden="true">·</span>')}
                            </div>`
                          : ''
                      }
                    </section>
                  </div>
                `
                : `
                  <!-- Locked Content Gate: Cover & Details only; full content & files strictly hidden until payment / sign-in -->
                  <section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-8 space-y-6">
                    <div class="p-6 sm:p-8 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-6">
                      <div class="space-y-2">
                        <div class="inline-flex items-center gap-1.5 text-xs font-semibold ${c.isFree ? 'text-emerald-700 dark:text-emerald-400' : 'text-[#1B3B6F] dark:text-sky-400'}">
                          <svg class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0110 0v4"></path></svg>
                          <span>${c.isFree ? 'Free Publication · Content Locked for Guests' : 'Paid Publication · Content Locked'}</span>
                        </div>
                        <h3 class="font-display text-2xl font-semibold text-slate-900 dark:text-white">
                          ${c.isFree ? 'Sign In to Read Full Content (Free)' : `Pay ${formatInr(c.priceInr)} to Unlock Full Content`}
                        </h3>
                        <p class="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                          ${
                            c.isFree
                              ? 'The full text, diagrams, and attached study files are hidden until you sign in. Create a free account or sign in to access immediately.'
                              : 'Only the cover page and publication details are visible before purchase. Complete secure INR payment to instantly unlock the complete notes, images, PDFs, and lifetime library access.'
                          }
                        </p>
                        ${
                          files.length
                            ? `<p class="text-xs text-slate-500 dark:text-slate-400 font-mono">Includes ${files.length} protected attachment${files.length > 1 ? 's' : ''} (${[
                                imageFiles.length ? `${imageFiles.length} Photo${imageFiles.length > 1 ? 's' : ''}` : '',
                                videoFiles.length ? `${videoFiles.length} Video${videoFiles.length > 1 ? 's' : ''}` : '',
                                pdfFiles.length ? `${pdfFiles.length} PDF` : '',
                                docFiles.length ? `${docFiles.length} File` : '',
                                linkFiles.length ? `${linkFiles.length} Link` : '',
                              ]
                                .filter(Boolean)
                                .join(' · ')})</p>`
                            : ''
                        }
                      </div>
                      <button type="button" id="rd-unlock-btn" class="w-full sm:w-auto min-h-[46px] px-6 py-3 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors whitespace-nowrap shrink-0">
                        ${c.isFree ? 'Sign In & Read Free' : `Pay ${formatInr(c.priceInr)} & Unlock`}
                      </button>
                    </div>

                    ${
                      c.tags?.length
                        ? `<div class="pt-2 flex items-center flex-wrap gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                            <span class="font-semibold text-slate-700 dark:text-slate-300">Tags:</span>
                            ${c.tags.map((t) => `<a href="/explore?q=${encodeURIComponent(t)}" class="hover:text-[#0F2547] dark:hover:text-sky-400">#${esc(t)}</a>`).join('<span aria-hidden="true">·</span>')}
                          </div>`
                        : ''
                    }
                  </section>
                `
            }

            <!-- Verified Ratings & Reviews -->
            <section class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-8">
              <div class="flex flex-wrap items-baseline justify-between gap-4 mb-6">
                <div>
                  <h2 class="font-display text-2xl font-semibold text-slate-900 dark:text-white">Reader Reviews</h2>
                  <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">
                    ${c.isFree ? 'Open to registered readers.' : 'Only verified purchasers can submit reviews on paid publications.'}
                  </p>
                </div>
                <div class="font-mono text-lg font-semibold text-slate-900 dark:text-white tabular-nums">
                  ★ ${Number(c.avgRating || 0).toFixed(1)} <span class="text-xs font-normal text-slate-500">(${c.reviewsCount})</span>
                </div>
              </div>

              ${
                !allowReviews
                  ? `<p class="text-xs text-slate-500 mb-6">Reviews have been disabled by the creator for this publication.</p>`
                  : c.canReview
                  ? `<form id="review-form" class="mb-8 p-5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-slate-800 space-y-4">
                      <div class="flex flex-wrap items-center justify-between gap-3">
                        <span class="text-sm font-semibold text-slate-900 dark:text-white">Write your review</span>
                        <div class="flex items-center gap-1" id="star-picker">
                          ${[1, 2, 3, 4, 5]
                            .map(
                              (n) =>
                                `<button type="button" data-star="${n}" class="star-btn text-xl leading-none px-0.5 text-amber-500" aria-label="${n} stars">★</button>`
                            )
                            .join('')}
                        </div>
                      </div>
                      <input type="hidden" name="rating" id="review-rating-input" value="5" />
                      <input name="title" placeholder="Headline (optional)" class="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
                      <textarea name="body" rows="3" required placeholder="Share how useful this resource was for your study or teaching..." class="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]"></textarea>
                      <button type="submit" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950">Submit Review</button>
                    </form>`
                  : !store.user
                  ? `<p class="text-xs text-slate-500 mb-6"><a href="#/login" class="font-semibold text-[#0F2547] dark:text-sky-400 underline">Sign in</a> to review or comment.</p>`
                  : `<p class="text-xs text-slate-500 mb-6">Purchase this publication to unlock verified-purchase review privileges.</p>`
              }

              <div id="reviews-list" class="divide-y divide-slate-100 dark:divide-slate-800">
                ${
                  data.reviews?.length
                    ? data.reviews
                        .map(
                          (r) => `
                      <div class="py-4 first:pt-0">
                        <div class="flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400 mb-1">
                          <div>
                            <span class="font-semibold text-slate-900 dark:text-white">${esc(r.userName)}</span>
                            ${r.isVerifiedPurchase ? '<span class="mx-1.5">·</span><span class="text-emerald-700 dark:text-emerald-400 font-medium">Verified Purchase</span>' : ''}
                            <span class="mx-1.5">·</span>
                            <span>${formatDate(r.createdAt)}</span>
                          </div>
                          <span class="font-mono text-amber-600 dark:text-amber-400">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
                        </div>
                        ${r.title ? `<div class="text-sm font-semibold text-slate-900 dark:text-white mb-1">${esc(r.title)}</div>` : ''}
                        <p class="text-sm text-slate-600 dark:text-slate-300">${esc(r.body)}</p>
                      </div>
                    `
                        )
                        .join('')
                    : `<p class="text-sm text-slate-500">No reviews yet. Be the first to share feedback.</p>`
                }
              </div>
            </section>

            <!-- Threaded Comments & Replies -->
            ${renderCommentsSectionHtml()}
          </div>

          <!-- Right Sidebar: Purchase Card, Table of Contents, Creator Profile -->
          ${renderSidebarHtml()}
        </div>

        <!-- Categorized AI & Educational Recommendations -->
        <div id="rd-recommendations-slot"></div>
      </div>
    `;
    }

    // Wire TOC smooth scroll
    container.querySelectorAll('.toc-link').forEach((link) => {
      link.addEventListener('click', () => {
        document.getElementById(link.dataset.scrollTarget)?.scrollIntoView({ behavior: 'smooth' });
      });
    });

    // Wire Full-Screen Multi-Page Photo Gallery & Inline Image Lightbox
    const galleryBtns = Array.from(container.querySelectorAll('.rd-gallery-item'));
    const inlineBodyImgs = Array.from(container.querySelectorAll('#rd-unlocked-content .reading-prose img'));
    const collectAllReaderImages = () => {
      const attachedPhotos = galleryBtns
        .filter((b) => b.dataset.gallerySrc)
        .map((b, i) => ({
          src: b.dataset.gallerySrc,
          title: b.dataset.galleryName || `Gallery Photo ${i + 1}`,
          downloadHref: b.dataset.galleryDl || '',
        }));
      const inlineImgs = inlineBodyImgs
        .filter((img) => img.getAttribute('src'))
        .map((img, i) => ({
          src: img.currentSrc || img.getAttribute('src'),
          title: img.getAttribute('alt') || `Content Page ${i + 1}`,
        }));
      return { attachedPhotos, allImages: [...attachedPhotos, ...inlineImgs] };
    };

    galleryBtns.forEach((btn, idx) => {
      btn.addEventListener('click', () => {
        const { allImages } = collectAllReaderImages();
        openImageLightbox({ images: allImages, startIndex: idx, watermarkText: viewerWatermark });
      });
    });

    inlineBodyImgs.forEach((img, idx) => {
      if (isPaidContent) img.setAttribute('draggable', 'false');
      img.addEventListener('click', () => {
        const { attachedPhotos, allImages } = collectAllReaderImages();
        openImageLightbox({
          images: allImages,
          startIndex: attachedPhotos.length + idx,
          watermarkText: viewerWatermark,
        });
      });
    });

    // Attach multi-layer anti-capture shield & watermark tamper lock for paid publications
    const unlockedContainer = document.getElementById('rd-unlocked-content');
    if (c.hasAccess && isPaidContent && unlockedContainer) {
      activeProtectionCleanup = attachContentProtectionShield(unlockedContainer, viewerWatermark);
    }

    // Wire PDF Full Screen viewer modal
    document.getElementById('pdf-fullscreen-btn')?.addEventListener('click', () => {
      const frame = document.getElementById('pdf-viewer-frame');
      const src = frame?.getAttribute('src') || frame?.dataset?.pdfSrc;
      if (!src) return;
      const wmBg = viewerWatermark ? buildWatermarkSvgUrl(viewerWatermark) : '';
      openModal({
        title: frame.getAttribute('title') || 'PDF Document Viewer',
        widthClass: 'max-w-6xl',
        bodyHtml: `
          <div class="relative w-full h-[80vh] rounded-lg overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-950 ${isPaidContent ? 'sp-protected-reader' : ''}">
            <iframe src="${esc(src)}" class="w-full h-full border-0" title="Full Screen PDF Reader"></iframe>
            ${
              wmBg
                ? `<div aria-hidden="true" style="position:absolute;inset:0;z-index:20;pointer-events:none;background-image:url(&quot;${wmBg}&quot;);background-repeat:repeat;"></div>`
                : ''
            }
          </div>
        `,
      });
    });

    // Wire PDF zoom controls
    let pdfZoom = 100;
    const applyZoom = () => {
      const frames = document.querySelectorAll('.sp-pdf-viewer-frame');
      const label = document.getElementById('pdf-zoom-label');
      if (frames.length && label) {
        frames.forEach((frame) => {
          frame.style.transform = `scale(${pdfZoom / 100})`;
          frame.style.width = `${10000 / pdfZoom}%`;
          frame.style.height = `${10000 / pdfZoom}%`;
        });
        label.textContent = `${pdfZoom}%`;
      }
    };
    document.getElementById('pdf-zoom-in')?.addEventListener('click', () => {
      pdfZoom = Math.min(150, pdfZoom + 15);
      applyZoom();
    });
    document.getElementById('pdf-zoom-out')?.addEventListener('click', () => {
      pdfZoom = Math.max(70, pdfZoom - 15);
      applyZoom();
    });

    // Wire Open Full Content toggle (keeps Cover + Details first until reader opens content)
    const revealUnlockedContent = (autoScroll = true) => {
      const gate = document.getElementById('rd-content-gate');
      const bodyWrap = document.getElementById('rd-unlocked-content');
      const sideOpenBtn = document.getElementById('sidebar-open-content-btn');
      if (gate) gate.classList.add('hidden');
      if (bodyWrap) {
        bodyWrap.querySelectorAll('iframe[data-pdf-src]').forEach((frame) => {
          if (!frame.getAttribute('src') && frame.dataset.pdfSrc) {
            frame.setAttribute('src', frame.dataset.pdfSrc);
            frame.removeAttribute('data-pdf-src');
          }
        });
        bodyWrap.classList.remove('hidden');
        if (autoScroll) bodyWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      if (sideOpenBtn) sideOpenBtn.classList.add('hidden');
    };
    document.getElementById('rd-open-content-btn')?.addEventListener('click', () => revealUnlockedContent(true));
    document.getElementById('sidebar-open-content-btn')?.addEventListener('click', () => revealUnlockedContent(true));

    // If just returned from a completed purchase, immediately reveal the newly unlocked content
    try {
      const justUnlocked = sessionStorage.getItem('sp_just_unlocked_slug');
      if (justUnlocked === slug && c.hasAccess) {
        sessionStorage.removeItem('sp_just_unlocked_slug');
        revealUnlockedContent(false);
      }
    } catch {}

    // Wire Purchase / Sign-In Gate Action
    const startCheckout = async (evt) => {
      if (!store.user) {
        try {
          sessionStorage.setItem('sp_post_login_redirect', `#/content/${slug}`);
        } catch {}
        showToast(
          c.isFree ? 'Please sign in to read this free publication.' : 'Please sign in to pay and unlock this publication.',
          'info'
        );
        window.location.hash = '#/login';
        return;
      }
      if (c.isFree) {
        revealUnlockedContent(true);
        return;
      }

      const clickedBtn = evt?.currentTarget;
      const origText = clickedBtn?.textContent;
      if (clickedBtn) {
        clickedBtn.disabled = true;
        clickedBtn.textContent = 'Opening Checkout...';
      }
      try {
        const order = await apiFetch('/api/payments/create-order', {
          method: 'POST',
          body: { contentId: c.id },
        });
        openCheckoutModal(order, () => {
          try {
            sessionStorage.setItem('sp_just_unlocked_slug', slug);
          } catch {}
          if (store.user) {
            const prevIds = Array.isArray(store.user.purchasedContentIds)
              ? store.user.purchasedContentIds
              : [];
            if (!prevIds.includes(Number(c.id))) {
              store.user.purchasedContentIds = [...prevIds, Number(c.id)];
            }
          }
          renderContentDetailPage(container, slug);
        });
      } catch (err) {
        showToast(err.message || 'Unable to start checkout.', 'error');
      } finally {
        if (clickedBtn && origText) {
          clickedBtn.disabled = false;
          clickedBtn.textContent = origText;
        }
      }
    };
    document.getElementById('rd-unlock-btn')?.addEventListener('click', startCheckout);
    document.getElementById('sidebar-buy-btn')?.addEventListener('click', startCheckout);
    document.getElementById('mobile-buy-btn')?.addEventListener('click', startCheckout);

    // Wire mutually-exclusive Like / Dislike reaction with optimistic UI + rollback
    const handleReactionClick = async (targetReaction) => {
      if (!store.user) {
        showToast('Please sign in to react to publications.', 'info');
        window.location.hash = '#/login';
        return;
      }
      const likeBtn = document.getElementById('rd-like-btn');
      const dislikeBtn = document.getElementById('rd-dislike-btn');
      if (likeBtn?.dataset.loading === '1' || dislikeBtn?.dataset.loading === '1') return;
      if (likeBtn) likeBtn.dataset.loading = '1';
      if (dislikeBtn) dislikeBtn.dataset.loading = '1';

      const prevLiked = isLiked;
      const prevDisliked = isDisliked;
      const prevLikesCount = likesCount;
      const prevReaction = prevLiked ? 'like' : prevDisliked ? 'dislike' : null;

      // Optimistic state update
      let nextReaction = null;
      let nextLikesCount = prevLikesCount;
      if (prevReaction === targetReaction) {
        nextReaction = null;
        if (targetReaction === 'like') nextLikesCount = Math.max(0, prevLikesCount - 1);
      } else {
        nextReaction = targetReaction;
        if (targetReaction === 'like') nextLikesCount = prevLikesCount + 1;
        else if (prevReaction === 'like') nextLikesCount = Math.max(0, prevLikesCount - 1);
      }
      isLiked = nextReaction === 'like';
      isDisliked = nextReaction === 'dislike';
      likesCount = nextLikesCount;
      syncContentReactionStateInDom(c.id, nextReaction, nextLikesCount);

      try {
        const res = await apiFetch(`/api/community/reactions/${c.id}`, {
          method: 'POST',
          body: { reaction: targetReaction },
        });
        const serverReaction =
          res.reaction === 'like' || res.reaction === 'dislike' ? res.reaction : null;
        isLiked = serverReaction === 'like';
        isDisliked = serverReaction === 'dislike';
        likesCount = Math.max(0, Number(res.likesCount ?? nextLikesCount));
        syncContentReactionStateInDom(c.id, serverReaction, likesCount);
        invalidateClientCache();
      } catch (err) {
        // Rollback on failure
        isLiked = prevLiked;
        isDisliked = prevDisliked;
        likesCount = prevLikesCount;
        syncContentReactionStateInDom(c.id, prevReaction, prevLikesCount);
        showToast(err.message || 'Unable to update reaction.', 'error');
      } finally {
        if (likeBtn) delete likeBtn.dataset.loading;
        if (dislikeBtn) delete dislikeBtn.dataset.loading;
      }
    };
    document.getElementById('rd-like-btn')?.addEventListener('click', () => handleReactionClick('like'));
    document.getElementById('rd-dislike-btn')?.addEventListener('click', () => handleReactionClick('dislike'));

    // Wire Bookmark / Save
    const closeMoreMenu = () => {
      const menu = document.getElementById('rd-more-menu');
      const menuBtn = document.getElementById('rd-more-menu-btn');
      if (menu) menu.classList.add('hidden');
      if (menuBtn) menuBtn.setAttribute('aria-expanded', 'false');
    };

    document.getElementById('rd-more-menu-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = document.getElementById('rd-more-menu');
      const btn = e.currentTarget;
      if (!menu) return;
      const willOpen = menu.classList.contains('hidden');
      menu.classList.toggle('hidden', !willOpen);
      btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });

    document.getElementById('rd-bookmark-btn')?.addEventListener('click', async () => {
      closeMoreMenu();
      if (!store.user) {
        showToast('Sign in to save content.', 'info');
        window.location.hash = '#/login';
        return;
      }
      const btn = document.getElementById('rd-bookmark-btn');
      if (!btn || btn.dataset.loading === '1') return;
      btn.dataset.loading = '1';
      try {
        const res = await apiFetch(`/api/community/bookmarks/${c.id}`, { method: 'POST' });
        isBookmarked = Boolean(res.bookmarked);
        btn.setAttribute('aria-pressed', isBookmarked ? 'true' : 'false');
        btn.setAttribute('aria-label', isBookmarked ? 'Remove from saved' : 'Save content');
        btn.classList.toggle('border-[#0F2547]', isBookmarked);
        btn.classList.toggle('dark:border-sky-400', isBookmarked);
        btn.classList.toggle('bg-[#0F2547]/10', isBookmarked);
        btn.classList.toggle('dark:bg-sky-400/15', isBookmarked);
        btn.classList.toggle('text-[#0F2547]', isBookmarked);
        btn.classList.toggle('dark:text-sky-300', isBookmarked);
        btn.classList.toggle('border-slate-200', !isBookmarked);
        btn.classList.toggle('dark:border-slate-700', !isBookmarked);
        btn.classList.toggle('bg-slate-100/90', !isBookmarked);
        btn.classList.toggle('dark:bg-slate-800/80', !isBookmarked);
        const lbl = document.getElementById('rd-bookmark-label');
        if (lbl) lbl.textContent = isBookmarked ? 'Saved' : 'Save';
        const svg = btn.querySelector('svg');
        if (svg) svg.setAttribute('fill', isBookmarked ? 'currentColor' : 'none');
        showToast(isBookmarked ? 'Saved to your library.' : 'Removed from saved.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        if (btn) delete btn.dataset.loading;
      }
    });

    // Wire Share button -> Share Modal with Copy Link, WhatsApp, Telegram, and optional Native Share
    document.getElementById('rd-share-btn')?.addEventListener('click', (e) => {
      const url = e.currentTarget?.dataset?.shareUrl || shareUrl;
      const shareText = `${c.title} — ScholarPress`;
      const whatsappHref = `https://wa.me/?text=${encodeURIComponent(`${shareText}\n${url}`)}`;
      const telegramHref = `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(shareText)}`;
      const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
      openModal({
        title: 'Share',
        bodyHtml: `
          <div class="space-y-4">
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              <a
                href="${esc(whatsappHref)}"
                target="_blank"
                rel="noopener noreferrer"
                class="flex flex-col items-center justify-center gap-1.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 transition-colors text-xs font-semibold text-slate-800 dark:text-slate-100"
              >
                <span class="w-9 h-9 rounded-full bg-emerald-600 text-white flex items-center justify-center">
                  <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38a9.9 9.9 0 004.74 1.2h.01c5.46 0 9.91-4.45 9.91-9.91S17.5 2 12.04 2zm5.82 14.12c-.25.7-1.45 1.34-2 1.42-.51.07-1.15.11-1.86-.12-.43-.14-.98-.32-1.69-.63-2.98-1.29-4.92-4.29-5.07-4.49-.15-.2-1.21-1.61-1.21-3.07s.77-2.18 1.04-2.48c.27-.3.59-.37.79-.37h.57c.18 0 .43-.07.67.51.25.6.84 2.05.91 2.2.07.15.12.33.02.53-.1.2-.15.33-.3.5-.15.17-.31.38-.44.51-.15.15-.3.31-.13.61.17.3.76 1.25 1.63 2.02 1.12 1 2.06 1.31 2.36 1.46.3.15.47.12.64-.07.17-.2.74-.86.94-1.16.2-.3.4-.25.67-.15.27.1 1.74.82 2.04.97.3.15.5.22.57.34.07.12.07.72-.18 1.42z"/></svg>
                </span>
                <span>WhatsApp</span>
              </a>
              <a
                href="${esc(telegramHref)}"
                target="_blank"
                rel="noopener noreferrer"
                class="flex flex-col items-center justify-center gap-1.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-sky-50 dark:hover:bg-sky-950/30 transition-colors text-xs font-semibold text-slate-800 dark:text-slate-100"
              >
                <span class="w-9 h-9 rounded-full bg-sky-500 text-white flex items-center justify-center">
                  <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z"/></svg>
                </span>
                <span>Telegram</span>
              </a>
              ${
                canNativeShare
                  ? `<button
                      type="button"
                      id="sp-share-native-btn"
                      class="col-span-2 sm:col-span-1 flex flex-col items-center justify-center gap-1.5 p-3 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors text-xs font-semibold text-slate-800 dark:text-slate-100"
                    >
                      <span class="w-9 h-9 rounded-full bg-[#0F2547] dark:bg-sky-600 text-white flex items-center justify-center">
                        <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M7.217 10.907a2.25 2.25 0 100 2.186m0-2.186c.18.324.283.696.283 1.093s-.103.77-.283 1.093m0-2.186l9.566-5.314m-9.566 7.5l9.566 5.314m0 0a2.25 2.25 0 103.935 2.186 2.25 2.25 0 00-3.935-2.186zm0-12.814a2.25 2.25 0 103.933-2.185 2.25 2.25 0 00-3.933 2.185z"/></svg>
                      </span>
                      <span>More</span>
                    </button>`
                  : ''
              }
            </div>
            <div class="space-y-1.5">
              <label for="sp-share-url-input" class="block text-xs font-medium text-slate-500 dark:text-slate-400">Copy link</label>
              <div class="flex items-center gap-2">
                <input id="sp-share-url-input" type="text" readonly value="${esc(url)}" class="flex-1 min-w-0 px-3 py-2 text-xs sm:text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-800 dark:text-slate-100" />
                <button type="button" id="sp-share-copy-btn" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 whitespace-nowrap shrink-0">Copy</button>
              </div>
            </div>
          </div>
        `,
        onMount: (close) => {
          document.getElementById('sp-share-native-btn')?.addEventListener('click', async () => {
            try {
              await navigator.share({ title: c.title, text: shareText, url });
              close();
            } catch {}
          });
          document.getElementById('sp-share-copy-btn')?.addEventListener('click', async () => {
            const input = document.getElementById('sp-share-url-input');
            try {
              if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(url);
                showToast('Link copied to clipboard.', 'success');
                return;
              }
            } catch {}
            try {
              input?.select();
              document.execCommand('copy');
              showToast('Link copied to clipboard.', 'success');
            } catch {
              showToast('Unable to copy link automatically.', 'error');
            }
          });
        },
      });
    });

    // Wire Star Rating & Reviews modal (moved inside More menu; optional written review)
    const updateStarRatingButton = () => {
      const lbl = document.getElementById('rd-star-rating-label');
      if (lbl) {
        lbl.textContent = `Rate Content${avgRating > 0 ? ` (${avgRating.toFixed(1)})` : ''}`;
      }
      const svg = document.getElementById('rd-star-rating-btn')?.querySelector('svg');
      if (svg) svg.setAttribute('fill', avgRating > 0 ? 'currentColor' : 'none');
    };

    document.getElementById('rd-star-rating-btn')?.addEventListener('click', () => {
      closeMoreMenu();
      const myReview = store.user
        ? reviewsList.find((r) => Number(r.userId) === Number(store.user.id)) || null
        : null;
      const initialRating = Number(myReview?.rating || 5);
      const existingCustomBody =
        myReview?.body && !/^Rated [1-5] out of 5 stars\.$/i.test(String(myReview.body).trim())
          ? myReview.body
          : '';
      openModal({
        title: 'Rate Content',
        widthClass: 'max-w-xl',
        bodyHtml: `
          <div class="space-y-5">
            <div class="flex items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div class="text-sm font-medium text-slate-700 dark:text-slate-300">Average Rating</div>
              <div class="font-mono text-base font-semibold text-slate-900 dark:text-white tabular-nums">
                ★ <span id="rd-modal-avg-rating">${avgRating.toFixed(1)}</span>
                <span class="text-xs font-normal text-slate-500">(<span id="rd-modal-review-count">${reviewsCount}</span>)</span>
              </div>
            </div>
            ${
              !allowReviews
                ? `<p class="text-xs text-slate-500">Ratings have been disabled by the creator for this content.</p>`
                : c.canReview
                ? `<form id="rd-modal-review-form" class="space-y-3" novalidate>
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold text-slate-800 dark:text-slate-200">${myReview ? 'Update your rating' : 'Select a rating (1–5 stars)'}</span>
                      <div class="flex items-center gap-1" id="rd-modal-star-picker">
                        ${[1, 2, 3, 4, 5]
                          .map(
                            (n) =>
                              `<button type="button" data-star="${n}" aria-label="${n} star${n > 1 ? 's' : ''}" class="rd-modal-star-btn text-2xl leading-none px-0.5 ${n <= initialRating ? 'text-amber-500' : 'text-slate-300 dark:text-slate-600'}">★</button>`
                          )
                          .join('')}
                      </div>
                    </div>
                    <input type="hidden" name="rating" id="rd-modal-rating-input" value="${initialRating}" />
                    <input name="title" maxlength="120" value="${esc(myReview?.title || '')}" placeholder="Headline (optional)" class="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
                    <textarea name="body" rows="3" maxlength="2000" placeholder="Optional written review (leave blank for a star-only rating, or write at least 6 characters)" class="w-full px-3.5 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">${esc(existingCustomBody)}</textarea>
                    <div id="rd-modal-review-err" class="hidden text-xs text-red-600 dark:text-red-400"></div>
                    <button type="submit" id="rd-modal-review-submit" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 disabled:opacity-60">
                      ${myReview ? 'Update Rating' : 'Submit Rating'}
                    </button>
                  </form>`
                : !store.user
                ? `<p class="text-xs text-slate-500"><a href="#/login" class="font-semibold text-[#0F2547] dark:text-sky-400 underline">Sign in</a> to submit a star rating or review.</p>`
                : `<p class="text-xs text-slate-500">Reviews are not currently available for your account on this lecture.</p>`
            }
            <div id="rd-modal-reviews-list" class="divide-y divide-slate-100 dark:divide-slate-800 max-h-64 overflow-y-auto pt-2">
              ${
                reviewsList.length
                  ? reviewsList
                      .map(
                        (r) => `
                          <div class="py-3 first:pt-0">
                            <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 mb-1">
                              <span><strong class="text-slate-900 dark:text-white">${esc(r.userName)}</strong> · ${formatDate(r.createdAt)}</span>
                              <span class="font-mono text-amber-500">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
                            </div>
                            ${r.title ? `<div class="text-xs font-semibold text-slate-900 dark:text-white mb-0.5">${esc(r.title)}</div>` : ''}
                            <p class="text-xs sm:text-sm text-slate-600 dark:text-slate-300">${esc(r.body)}</p>
                          </div>
                        `
                      )
                      .join('')
                  : `<p class="text-xs text-slate-500 py-2">No ratings yet. Be the first to rate this lecture.</p>`
              }
            </div>
          </div>
        `,
        onMount: (close) => {
          const pickerBtns = document.querySelectorAll('.rd-modal-star-btn');
          pickerBtns.forEach((b) => {
            b.addEventListener('click', () => {
              const val = Number(b.dataset.star || 5);
              const input = document.getElementById('rd-modal-rating-input');
              if (input) input.value = String(val);
              pickerBtns.forEach((s) => {
                const active = Number(s.dataset.star) <= val;
                s.classList.toggle('text-amber-500', active);
                s.classList.toggle('text-slate-300', !active);
                s.classList.toggle('dark:text-slate-600', !active);
              });
            });
          });
          document.getElementById('rd-modal-review-form')?.addEventListener('submit', async (ev) => {
            ev.preventDefault();
            const form = ev.target;
            const errEl = document.getElementById('rd-modal-review-err');
            const submitBtn = document.getElementById('rd-modal-review-submit');
            const fd = new FormData(form);
            const rating = Number(fd.get('rating') || 5);
            const title = String(fd.get('title') || '').trim();
            const body = String(fd.get('body') || '').trim();
            if (body.length > 0 && body.length < 6) {
              if (errEl) {
                errEl.textContent = 'Write at least 6 characters, or leave blank for a star-only rating.';
                errEl.classList.remove('hidden');
              }
              return;
            }
            if (errEl) errEl.classList.add('hidden');
            if (submitBtn?.disabled) return;
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Saving…';
            }
            try {
              const res = await apiFetch(`/api/community/reviews/${c.id}`, {
                method: 'POST',
                body: { rating, title, body },
              });
              if (typeof res?.avgRating === 'number') avgRating = Number(res.avgRating);
              if (typeof res?.reviewsCount === 'number') reviewsCount = Number(res.reviewsCount);
              if (res?.review) {
                const idx = reviewsList.findIndex(
                  (r) => Number(r.userId) === Number(res.review.userId)
                );
                if (idx >= 0) reviewsList[idx] = res.review;
                else reviewsList.unshift(res.review);
              }
              updateStarRatingButton();
              invalidateClientCache();
              showToast('Rating & review saved.', 'success');
              close();
            } catch (err) {
              if (errEl) {
                errEl.textContent = err?.message || 'Unable to save review.';
                errEl.classList.remove('hidden');
              }
              if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = myReview ? 'Update Rating & Review' : 'Submit Rating & Review';
              }
            }
          });
        },
      });
    });

    // Wire long-title expand toggle (only shown when actually clamped)
    const watchTitleEl = document.getElementById('rd-video-title');
    const titleToggleBtn = document.getElementById('rd-title-toggle-btn');
    if (watchTitleEl && titleToggleBtn) {
      requestAnimationFrame(() => {
        if (!watchTitleEl.isConnected) return;
        if (watchTitleEl.scrollHeight > watchTitleEl.clientHeight + 2) {
          titleToggleBtn.classList.remove('hidden');
        }
      });
      titleToggleBtn.addEventListener('click', () => {
        const expanded = !watchTitleEl.classList.toggle('line-clamp-2');
        titleToggleBtn.textContent = expanded ? 'Show less' : 'Show full title';
      });
    }

    // Wire expandable video description toggle
    document.getElementById('rd-desc-toggle-btn')?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      const extra = document.getElementById('rd-video-desc-extra');
      const preview = document.getElementById('rd-video-desc-preview');
      const willExpand = btn.getAttribute('aria-expanded') !== 'true';
      if (preview) preview.classList.toggle('line-clamp-2', !willExpand);
      if (extra) extra.classList.toggle('hidden', !willExpand);
      btn.textContent = willExpand ? 'Show less' : isVideoWatchLayout ? 'more' : 'Show more';
      btn.setAttribute('aria-expanded', willExpand ? 'true' : 'false');
    });

    // Wire Comments Preview -> Responsive Full Comments Drawer (never interrupts video playback)
    const commentsOverlay = document.getElementById('rd-comments-drawer-overlay');
    const commentsPreviewBtn = document.getElementById('rd-comments-preview-btn');
    const setCommentsDrawerOpen = (open) => {
      if (!commentsOverlay) return;
      commentsOverlay.classList.toggle('hidden', !open);
      commentsPreviewBtn?.setAttribute('aria-expanded', open ? 'true' : 'false');
      document.body.classList.toggle('overflow-hidden', open);
      if (open) {
        document.getElementById('comment-body')?.focus();
      }
    };
    commentsPreviewBtn?.addEventListener('click', () => setCommentsDrawerOpen(true));
    document.getElementById('rd-comments-drawer-close')?.addEventListener('click', () => setCommentsDrawerOpen(false));
    commentsOverlay?.addEventListener('click', (e) => {
      if (e.target === commentsOverlay) setCommentsDrawerOpen(false);
    });

    const onWatchGlobalClick = (e) => {
      const menu = document.getElementById('rd-more-menu');
      const btn = document.getElementById('rd-more-menu-btn');
      if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target) && !btn?.contains(e.target)) {
        closeMoreMenu();
      }
    };
    const onWatchKeyDown = (e) => {
      if (e.key === 'Escape') {
        closeMoreMenu();
        if (commentsOverlay && !commentsOverlay.classList.contains('hidden')) {
          setCommentsDrawerOpen(false);
        }
      }
    };
    document.addEventListener('click', onWatchGlobalClick);
    document.addEventListener('keydown', onWatchKeyDown);
    activeWatchUiCleanup = () => {
      document.removeEventListener('click', onWatchGlobalClick);
      document.removeEventListener('keydown', onWatchKeyDown);
      document.body.classList.remove('overflow-hidden');
    };

    // Wire Follow across watch-header and sidebar creator card with duplicate-click guard + live count sync
    container.querySelectorAll('.rd-follow-btn, #rd-follow-btn').forEach((followBtn) => {
      followBtn.addEventListener('click', async () => {
        if (!store.user) {
          showToast('Sign in to follow creators.', 'info');
          window.location.hash = '#/login';
          return;
        }
        if (followBtn.dataset.loading === '1') return;
        followBtn.dataset.loading = '1';
        try {
          const res = await apiFetch(`/api/community/follow/${creator.id}`, { method: 'POST' });
          isFollowing = Boolean(res.following);
          if (typeof res.followerCount === 'number') {
            followerCount = Math.max(0, Number(res.followerCount));
          } else {
            followerCount = Math.max(0, followerCount + (isFollowing ? 1 : -1));
          }
          const fMetaEl = document.getElementById('rd-creator-follower-meta');
          if (fMetaEl) {
            fMetaEl.innerHTML = `<span id="rd-creator-follower-count">${esc(formatEngagementCount(followerCount))}</span> ${followerCount === 1 ? 'follower' : 'followers'}`;
          } else {
            const fCountEl = document.getElementById('rd-creator-follower-count');
            if (fCountEl) fCountEl.textContent = formatEngagementCount(followerCount);
          }
          container.querySelectorAll('.rd-follow-btn, #rd-follow-btn').forEach((b) => {
            b.textContent = isFollowing ? 'Following' : 'Follow';
            if (isFollowing) {
              b.classList.remove('bg-[#0F2547]', 'border-[#0F2547]', 'text-white', 'dark:bg-sky-500', 'dark:border-sky-500', 'dark:text-slate-950');
              b.classList.add('border-slate-300', 'dark:border-slate-700', 'text-slate-900', 'dark:text-white');
              if (isVideoWatchLayout) b.classList.add('bg-slate-100', 'dark:bg-slate-800');
            } else {
              b.classList.add('bg-[#0F2547]', 'border-[#0F2547]', 'text-white', 'dark:bg-sky-500', 'dark:border-sky-500', 'dark:text-slate-950');
              b.classList.remove('border-slate-300', 'dark:border-slate-700', 'text-slate-900', 'dark:text-white', 'bg-slate-100', 'dark:bg-slate-800');
            }
          });
          showToast(isFollowing ? `Following ${creator.name}.` : `Unfollowed ${creator.name}.`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          delete followBtn.dataset.loading;
        }
      });
    });

    // Wire Report Content Modal (6 reasons + optional description + privacy-safe submission)
    document.getElementById('rd-report-btn')?.addEventListener('click', () => {
      closeMoreMenu();
      if (!store.user) {
        showToast('Please sign in to report content.', 'info');
        window.location.hash = '#/login';
        return;
      }
      openModal({
        title: 'Report Content',
        bodyHtml: `
          <form id="report-modal-form" class="space-y-4">
            <div>
              <label for="rd-report-type" class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Reason</label>
              <select id="rd-report-type" name="reportType" class="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
                <option value="inappropriate">Inappropriate content</option>
                <option value="misleading">Misleading information</option>
                <option value="copyright">Copyright concern</option>
                <option value="spam">Spam</option>
                <option value="harassment">Harassment or abusive content</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div>
              <label for="rd-report-summary" class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Short summary (optional)</label>
              <input id="rd-report-summary" name="reason" maxlength="300" placeholder="Brief summary of the issue" class="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
            </div>
            <div>
              <label for="rd-report-details" class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Additional details (optional)</label>
              <textarea id="rd-report-details" name="details" rows="3" maxlength="2000" placeholder="Share any helpful context for our moderation team" class="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]"></textarea>
            </div>
            <div id="rd-report-proof-wrap" class="hidden">
              <label for="rd-report-proof" class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Proof of ownership (optional)</label>
              <input id="rd-report-proof" name="copyrightProof" maxlength="500" placeholder="URL, ISBN, publication reference, or registration ID" class="w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
            </div>
            <div class="flex justify-end gap-2 pt-2">
              <button type="submit" id="rd-report-submit-btn" class="px-4 py-2 text-xs font-semibold rounded-lg bg-red-700 hover:bg-red-800 text-white disabled:opacity-60">Submit Report</button>
            </div>
          </form>
        `,
        onMount: (close) => {
          const typeSel = document.getElementById('rd-report-type');
          const proofWrap = document.getElementById('rd-report-proof-wrap');
          typeSel?.addEventListener('change', () => {
            proofWrap?.classList.toggle('hidden', typeSel.value !== 'copyright');
          });
          document.getElementById('report-modal-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const submitBtn = document.getElementById('rd-report-submit-btn');
            if (submitBtn?.disabled) return;
            if (submitBtn) {
              submitBtn.disabled = true;
              submitBtn.textContent = 'Submitting…';
            }
            const fd = new FormData(e.target);
            try {
              const res = await apiFetch(`/api/community/reports/${c.id}`, {
                method: 'POST',
                body: Object.fromEntries(fd.entries()),
              });
              showToast(res.message || 'Your report has been submitted.', 'success');
              close();
            } catch (err) {
              showToast(err.message || 'Unable to submit report.', 'error');
              if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Submit Report';
              }
            }
          });
        },
      });
    });

    // Wire Star Picker & Review Form
    const starBtns = container.querySelectorAll('.star-btn');
    starBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const val = Number(btn.dataset.star);
        document.getElementById('review-rating-input').value = String(val);
        starBtns.forEach((s) => {
          s.classList.toggle('text-amber-500', Number(s.dataset.star) <= val);
          s.classList.toggle('text-slate-300', Number(s.dataset.star) > val);
        });
      });
    });

    document.getElementById('review-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        await apiFetch(`/api/community/reviews/${c.id}`, {
          method: 'POST',
          body: {
            rating: Number(fd.get('rating')),
            title: fd.get('title'),
            body: fd.get('body'),
          },
        });
        showToast('Review published.', 'success');
        renderContentDetailPage(container, slug, { isStale, signal, skipCache: true });
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Wire Comments, Replies, Edit, Delete & Pagination in-place (never reloads playing video!)
    const updateCommentsCountLabel = () => {
      const lbl = document.getElementById('comments-count-label');
      if (lbl) lbl.textContent = `(${commentsState.totalCount})`;
      const previewCnt = document.getElementById('comments-preview-count');
      if (previewCnt) previewCnt.textContent = String(commentsState.totalCount);
      const previewBody = document.getElementById('rd-comments-preview-body');
      if (previewBody) previewBody.innerHTML = buildCommentPreviewBodyHtml();
    };

    const renderCommentsPagination = () => {
      const wrap = document.getElementById('comments-pagination-wrap');
      if (!wrap) return;
      if (commentsState.loadError) {
        wrap.innerHTML = `
          <div class="flex items-center justify-between gap-3 p-3 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/25 text-xs text-red-700 dark:text-red-300">
            <span>${esc(commentsState.loadError)}</span>
            <button type="button" id="comments-load-more-btn" class="font-semibold underline shrink-0">Retry</button>
          </div>`;
      } else if (commentsState.hasMore) {
        wrap.innerHTML = `
          <div class="text-center">
            <button type="button" id="comments-load-more-btn" ${commentsState.loadingMore ? 'disabled' : ''} class="px-4 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60">
              ${commentsState.loadingMore ? 'Loading more comments…' : 'Load More Comments'}
            </button>
          </div>`;
      } else {
        wrap.innerHTML = '';
      }
      document.getElementById('comments-load-more-btn')?.addEventListener('click', loadMoreComments);
    };

    const loadMoreComments = async () => {
      if (commentsState.loadingMore) return;
      commentsState.loadingMore = true;
      commentsState.loadError = '';
      renderCommentsPagination();
      try {
        const res = await apiFetch(
          `/api/community/comments/${c.id}?limit=20&offset=${commentsState.nextOffset}`,
          { signal: readerController.signal, noCache: true }
        );
        if (isViewStale()) return;
        const incoming = Array.isArray(res.comments) ? res.comments : [];
        const existingIds = new Set(commentsState.items.map((x) => Number(x.id)));
        for (const item of incoming) {
          if (!existingIds.has(Number(item.id))) {
            commentsState.items.push(item);
          }
        }
        commentsState.totalCount = Number(res.totalCount ?? commentsState.items.length);
        commentsState.hasMore = Boolean(res.hasMore);
        commentsState.nextOffset = Number(res.nextOffset ?? commentsState.items.length);
        rerenderCommentsThread();
      } catch (err) {
        if (err?.name === 'AbortError' || isViewStale()) return;
        commentsState.loadError = err?.message || 'Unable to load more comments.';
      } finally {
        commentsState.loadingMore = false;
        if (!isViewStale()) renderCommentsPagination();
      }
    };

    const bindCommentItemHandlers = () => {
      const thread = document.getElementById('comments-thread');
      if (!thread) return;

      thread.querySelectorAll('.reply-trigger-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const parentId = btn.dataset.commentId;
          const box = document.getElementById(`reply-box-${parentId}`);
          if (box) {
            box.classList.toggle('hidden');
            if (!box.classList.contains('hidden')) box.querySelector('input')?.focus();
          }
        });
      });

      thread.querySelectorAll('.reply-form').forEach((form) => {
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const parentId = Number(form.dataset.parentId);
          const input = form.querySelector('input');
          const submitBtn = form.querySelector('button[type="submit"]');
          const errEl = form.querySelector('.reply-error');
          const body = String(input?.value || '').trim();
          if (body.length < 2 || body.length > 2000) {
            if (errEl) {
              errEl.textContent = 'Reply must be between 2 and 2000 characters.';
              errEl.classList.remove('hidden');
            }
            return;
          }
          if (errEl) errEl.classList.add('hidden');
          if (submitBtn?.disabled) return;
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = 'Sending…';
          }
          try {
            const res = await apiFetch(`/api/community/comments/${c.id}`, {
              method: 'POST',
              body: { body, parentId },
            });
            if (res?.comment) {
              commentsState.items.push(res.comment);
              commentsState.totalCount += 1;
              commentsState.nextOffset += 1;
            }
            invalidateClientCache();
            showToast('Reply posted.', 'success');
            rerenderCommentsThread();
          } catch (err) {
            if (errEl) {
              errEl.textContent = err?.message || 'Unable to post reply.';
              errEl.classList.remove('hidden');
            }
            showToast(err?.message || 'Unable to post reply.', 'error');
          } finally {
            if (submitBtn) {
              submitBtn.disabled = false;
              submitBtn.textContent = 'Send';
            }
          }
        });
      });

      thread.querySelectorAll('.comment-edit-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          commentsState.editingId = Number(btn.dataset.commentId);
          commentsState.confirmDeleteId = null;
          rerenderCommentsThread();
        });
      });

      thread.querySelectorAll('.comment-edit-cancel').forEach((btn) => {
        btn.addEventListener('click', () => {
          commentsState.editingId = null;
          rerenderCommentsThread();
        });
      });

      thread.querySelectorAll('.comment-edit-form').forEach((form) => {
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          const commentId = Number(form.dataset.commentId);
          const textarea = form.querySelector('textarea');
          const saveBtn = form.querySelector('button[type="submit"]');
          const errEl = form.querySelector('.comment-edit-error');
          const body = String(textarea?.value || '').trim();
          if (body.length < 2 || body.length > 2000) {
            if (errEl) {
              errEl.textContent = 'Comment must be between 2 and 2000 characters.';
              errEl.classList.remove('hidden');
            }
            return;
          }
          if (errEl) errEl.classList.add('hidden');
          if (saveBtn?.disabled) return;
          if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving…';
          }
          try {
            const res = await apiFetch(`/api/community/comments/${commentId}`, {
              method: 'PATCH',
              body: { body },
            });
            const target = commentsState.items.find((x) => Number(x.id) === commentId);
            if (target) target.body = res?.comment?.body ?? body;
            commentsState.editingId = null;
            invalidateClientCache();
            showToast('Comment updated.', 'success');
            rerenderCommentsThread();
          } catch (err) {
            if (errEl) {
              errEl.textContent = err?.message || 'Unable to update comment.';
              errEl.classList.remove('hidden');
            }
            showToast(err?.message || 'Unable to update comment.', 'error');
          } finally {
            if (saveBtn) {
              saveBtn.disabled = false;
              saveBtn.textContent = 'Save';
            }
          }
        });
      });

      thread.querySelectorAll('.comment-delete-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          commentsState.confirmDeleteId = Number(btn.dataset.commentId);
          commentsState.editingId = null;
          rerenderCommentsThread();
        });
      });

      thread.querySelectorAll('.comment-delete-cancel').forEach((btn) => {
        btn.addEventListener('click', () => {
          commentsState.confirmDeleteId = null;
          rerenderCommentsThread();
        });
      });

      thread.querySelectorAll('.comment-delete-confirm').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const commentId = Number(btn.dataset.commentId);
          if (btn.disabled) return;
          btn.disabled = true;
          btn.textContent = 'Deleting…';
          try {
            await apiFetch(`/api/community/comments/${commentId}`, { method: 'DELETE' });
            const removedIds = new Set([commentId]);
            // Also drop direct replies attached to deleted parent
            for (const item of commentsState.items) {
              if (Number(item.parentId) === commentId) removedIds.add(Number(item.id));
            }
            commentsState.items = commentsState.items.filter((x) => !removedIds.has(Number(x.id)));
            commentsState.totalCount = Math.max(0, commentsState.totalCount - removedIds.size);
            commentsState.nextOffset = Math.max(0, commentsState.nextOffset - removedIds.size);
            commentsState.confirmDeleteId = null;
            invalidateClientCache();
            showToast('Comment deleted.', 'success');
            rerenderCommentsThread();
          } catch (err) {
            btn.disabled = false;
            btn.textContent = 'Confirm Delete';
            showToast(err?.message || 'Unable to delete comment.', 'error');
          }
        });
      });
    };

    const rerenderCommentsThread = () => {
      const thread = document.getElementById('comments-thread');
      if (!thread) return;
      thread.innerHTML = renderCommentsTree(commentsState, allowComments);
      updateCommentsCountLabel();
      renderCommentsPagination();
      bindCommentItemHandlers();
    };

    bindCommentItemHandlers();
    renderCommentsPagination();

    if (initialComments.length >= 200) {
      apiFetch(`/api/community/comments/${c.id}?limit=1&offset=0`, { signal: readerController.signal, noCache: true })
        .then((res) => {
          if (isViewStale()) return;
          if (typeof res?.totalCount === 'number') {
            commentsState.totalCount = res.totalCount;
            commentsState.hasMore = commentsState.nextOffset < res.totalCount;
            updateCommentsCountLabel();
            renderCommentsPagination();
          }
        })
        .catch(() => {});
    }

    document.getElementById('comment-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const textarea = document.getElementById('comment-body');
      const submitBtn = document.getElementById('comment-submit-btn');
      const errEl = document.getElementById('comment-form-error');
      const body = String(textarea?.value || '').trim();
      if (body.length < 2 || body.length > 2000) {
        if (errEl) {
          errEl.textContent = 'Comment must be between 2 and 2000 characters.';
          errEl.classList.remove('hidden');
        }
        return;
      }
      if (errEl) errEl.classList.add('hidden');
      if (submitBtn?.disabled) return;
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Posting…';
      }
      try {
        const res = await apiFetch(`/api/community/comments/${c.id}`, {
          method: 'POST',
          body: { body },
        });
        if (textarea) textarea.value = '';
        if (res?.comment) {
          commentsState.items.push(res.comment);
          commentsState.totalCount += 1;
          commentsState.nextOffset += 1;
        }
        invalidateClientCache();
        showToast('Comment posted.', 'success');
        rerenderCommentsThread();
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || 'Unable to post comment.';
          errEl.classList.remove('hidden');
        }
        showToast(err?.message || 'Unable to post comment.', 'error');
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Post Comment';
        }
      }
    });

    // Shared active playback flag for 3-second qualified view counting + backend video progress tracking
    const playbackState = { isVideoPlaying: false, videoStarted: false };
    if (c.hasAccess && videoFiles.length > 0) {
      activeVideoProgressCleanup = attachVideoWatchTracking({
        contentId: c.id,
        savedProgress: data.userState?.watchProgress || null,
        isLoggedIn: Boolean(store.user),
        onPlaybackChange: (playing) => {
          playbackState.isVideoPlaying = Boolean(playing);
          if (playing) playbackState.videoStarted = true;
        },
      });
    }
    activeViewCounterCleanup = attachActiveViewCounter({
      contentId: c.id,
      src: prevUrl,
      playbackState,
      isVideoContent: videoFiles.length > 0,
    });
    loadReaderRecommendations(c.id, data.related || [], {
      signal: readerController.signal,
      watchMode: isVideoWatchLayout,
    });
  } catch (err) {
    if (isViewStale() || err?.name === 'AbortError') return;
    const isMembersOnly = err?.status === 401 || Boolean(err?.data?.membersOnly);
    const isNotFound = err?.status === 404;
    const isTimeout = err?.name === 'TimeoutError' || err?.status === 504;
    const isServiceBusy = err?.status === 503 || err?.status === 502 || err?.code === 'DB_UNAVAILABLE';
    const isNetworkOffline = err?.name === 'TypeError';

    if (isMembersOnly || isNotFound) {
      updatePageSeo({
        title: isMembersOnly ? 'Members-Only Publication | ScholarPress' : 'Publication Not Found | ScholarPress',
        description: err?.message || 'This publication is unavailable.',
        canonicalPath: `/content/${encodeURIComponent(slug)}`,
        robots: 'noindex, nofollow',
      });
    }

    const recoveryTitle = isMembersOnly
      ? 'Members-Only Publication'
      : isNotFound
      ? 'Publication not found'
      : isTimeout
      ? 'Publication request timed out'
      : isServiceBusy
      ? 'ScholarPress is momentarily busy'
      : 'Unable to load publication';

    const recoveryMsg = isTimeout
      ? 'The publication took too long to respond. Your session is safe — please tap Retry.'
      : isNetworkOffline
      ? 'Network connection looks interrupted. Check your connection and tap Retry.'
      : err?.message || 'The server encountered a temporary error while loading this publication.';

    container.innerHTML = renderRecoveryCardHtml({
      title: recoveryTitle,
      message: recoveryMsg,
      retryId: 'rd-recovery-retry',
      showRetry: !isMembersOnly && !isNotFound,
      showBack: true,
      catalogHref: '/explore',
      catalogLabel: 'Return to Catalog',
      homeHref: '/',
      requestId: err?.requestId || '',
      extraHtml: isMembersOnly
        ? `<a href="#/login" class="min-h-[42px] inline-flex items-center justify-center px-5 py-2 text-xs sm:text-sm font-semibold rounded-lg bg-[#6D28D9] hover:bg-[#5B21B6] text-white transition-colors">Sign In to View</a>`
        : '',
    });
    document.getElementById('rd-recovery-retry')?.addEventListener('click', () => {
      renderContentDetailPage(container, slug, { isStale, signal, skipCache: true });
    });
  } finally {
    if (signal && onOuterAbort) {
      signal.removeEventListener('abort', onOuterAbort);
    }
  }
}

function formatSecondsClock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds || 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

let ytApiLoadPromise = null;
function ensureYouTubeIframeApi() {
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (ytApiLoadPromise) return ytApiLoadPromise;
  ytApiLoadPromise = new Promise((resolve) => {
    const prevReady = window.onYouTubeIframeAPIReady;
    const finish = (yt) => {
      if (!yt || typeof yt.Player !== 'function') {
        ytApiLoadPromise = null;
        resolve(null);
      } else {
        resolve(yt);
      }
    };
    const timeoutId = setTimeout(() => finish(window.YT || null), 6000);
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeoutId);
      if (typeof prevReady === 'function') {
        try {
          prevReady();
        } catch {}
      }
      finish(window.YT || null);
    };
    if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      tag.onerror = () => {
        clearTimeout(timeoutId);
        tag.remove();
        finish(null);
      };
      document.head.appendChild(tag);
    }
  });
  return ytApiLoadPromise;
}

function attachVideoWatchTracking({ contentId, savedProgress, isLoggedIn, onPlaybackChange }) {
  let cleanedUp = false;
  let lastSentPos = Number(savedProgress?.lastPositionSeconds || 0);
  let lastPosition = Number(savedProgress?.lastPositionSeconds || 0);
  let totalDuration = Number(savedProgress?.durationSeconds || 0);
  let maxWatched = Number(savedProgress?.watchedSeconds || 0);
  let completionShown = false;
  let ytPlayer = null;
  let ytPollTimer = null;

  const completeCard = document.getElementById('rd-video-complete-card');

  const showCompletePanel = () => {
    if (completionShown) return;
    completionShown = true;
    if (completeCard) completeCard.classList.remove('hidden');
  };

  const sendProgress = async ({ position, duration, completedEvent = false, force = false } = {}) => {
    if (cleanedUp) return;
    const pos = Math.max(0, Math.round(Number(position ?? lastPosition) || 0));
    const dur = Math.max(0, Math.round(Number(duration ?? totalDuration) || 0));
    lastPosition = pos;
    if (dur > 0) totalDuration = dur;
    if (pos > maxWatched) maxWatched = pos;

    const pct = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;

    if (completedEvent || (dur > 0 && pct >= 90 && maxWatched >= 5)) {
      showCompletePanel();
    }

    if (!isLoggedIn) return;
    if (!force && !completedEvent && Math.abs(pos - lastSentPos) < 10) return;
    if (!completedEvent && pos <= 0) return;

    lastSentPos = pos;
    try {
      const token = await getAuthToken();
      await fetch(`/api/videos/${contentId}/progress`, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          watchedSeconds: maxWatched,
          durationSeconds: dur,
          lastPositionSeconds: pos,
          completedEvent,
        }),
      });
    } catch {}
  };

  // HTML5 <video> tracking + loading & error states
  const html5Video = document.getElementById('sp-html5-video-0');
  const html5Loading = document.getElementById('sp-video-loading-0');
  const html5Error = document.getElementById('sp-video-error-0');
  let onTimeUpdate = null;
  let onPlay = null;
  let onPause = null;
  let onEnded = null;
  let onLoadedMeta = null;
  let onWaiting = null;
  let onCanPlay = null;
  let onVideoError = null;

  if (html5Video) {
    onWaiting = () => {
      if (html5Loading && html5Error?.classList.contains('hidden')) {
        html5Loading.classList.remove('hidden');
      }
    };
    onCanPlay = () => {
      html5Loading?.classList.add('hidden');
      html5Error?.classList.add('hidden');
    };
    onVideoError = () => {
      html5Loading?.classList.add('hidden');
      html5Error?.classList.remove('hidden');
      onPlaybackChange?.(false);
    };
    onLoadedMeta = () => {
      html5Loading?.classList.add('hidden');
      if (html5Video.duration && Number.isFinite(html5Video.duration)) {
        totalDuration = Math.round(html5Video.duration);
      }
    };
    onPlay = () => {
      html5Loading?.classList.add('hidden');
      html5Error?.classList.add('hidden');
      onPlaybackChange?.(true);
    };
    onTimeUpdate = () => {
      const pos = html5Video.currentTime || 0;
      const dur = Number.isFinite(html5Video.duration) ? html5Video.duration : totalDuration;
      sendProgress({ position: pos, duration: dur });
    };
    onPause = () => {
      onPlaybackChange?.(false);
      const pos = html5Video.currentTime || 0;
      const dur = Number.isFinite(html5Video.duration) ? html5Video.duration : totalDuration;
      if (pos > 1) sendProgress({ position: pos, duration: dur, force: true });
    };
    onEnded = () => {
      onPlaybackChange?.(false);
      const dur = Number.isFinite(html5Video.duration) ? html5Video.duration : totalDuration;
      sendProgress({ position: dur || lastPosition, duration: dur, completedEvent: true, force: true });
    };

    html5Video.addEventListener('loadedmetadata', onLoadedMeta);
    html5Video.addEventListener('loadstart', onWaiting);
    html5Video.addEventListener('waiting', onWaiting);
    html5Video.addEventListener('canplay', onCanPlay);
    html5Video.addEventListener('error', onVideoError);
    html5Video.addEventListener('play', onPlay);
    html5Video.addEventListener('playing', onPlay);
    html5Video.addEventListener('timeupdate', onTimeUpdate);
    html5Video.addEventListener('pause', onPause);
    html5Video.addEventListener('ended', onEnded);

    document.querySelectorAll('.sp-video-retry-btn').forEach((retryBtn) => {
      retryBtn.addEventListener('click', () => {
        const idx = retryBtn.dataset.videoRetry || '0';
        const vid = document.getElementById(`sp-html5-video-${idx}`);
        const errBox = document.getElementById(`sp-video-error-${idx}`);
        const loadBox = document.getElementById(`sp-video-loading-${idx}`);
        if (!vid) return;
        errBox?.classList.add('hidden');
        loadBox?.classList.remove('hidden');
        const src = vid.dataset.videoSrc || vid.getAttribute('src') || '';
        if (src) {
          vid.src = src;
          vid.load();
        }
      });
    });
  }

  // YouTube IFrame API tracking (deferred until facade activation for zero initial 3P script overhead)
  let pendingSeekSec = null;
  const initYouTubeTracking = (ytIframe) => {
    if (!ytIframe || !ytIframe.dataset.ytVideoId) return;
    ensureYouTubeIframeApi().then((YT) => {
      if (cleanedUp || !YT || typeof YT.Player !== 'function' || !ytIframe.isConnected) return;
      try {
        ytPlayer = new YT.Player(ytIframe.id, {
          events: {
            onReady: () => {
              if (cleanedUp || !ytPlayer) return;
              if (pendingSeekSec !== null) {
                const target = pendingSeekSec;
                pendingSeekSec = null;
                try {
                  ytPlayer.seekTo?.(target, true);
                  ytPlayer.playVideo?.();
                } catch {}
              }
            },
            onStateChange: (event) => {
              if (cleanedUp || !ytPlayer) return;
              const state = event.data;
              if (state === YT.PlayerState?.PLAYING) {
                onPlaybackChange?.(true);
                clearInterval(ytPollTimer);
                ytPollTimer = setInterval(() => {
                  try {
                    const pos = ytPlayer.getCurrentTime?.() || 0;
                    const dur = ytPlayer.getDuration?.() || 0;
                    sendProgress({ position: pos, duration: dur });
                  } catch {}
                }, 5000);
              } else if (state === YT.PlayerState?.PAUSED) {
                onPlaybackChange?.(false);
                clearInterval(ytPollTimer);
                try {
                  const pos = ytPlayer.getCurrentTime?.() || 0;
                  const dur = ytPlayer.getDuration?.() || 0;
                  if (pos > 1) sendProgress({ position: pos, duration: dur, force: true });
                } catch {}
              } else if (state === YT.PlayerState?.ENDED) {
                onPlaybackChange?.(false);
                clearInterval(ytPollTimer);
                try {
                  const dur = ytPlayer.getDuration?.() || totalDuration;
                  sendProgress({
                    position: dur || lastPosition,
                    duration: dur,
                    completedEvent: true,
                    force: true,
                  });
                } catch {}
              }
            },
          },
        });
      } catch {}
    });
  };

  const mountYouTubeFacade = (facadeBtn, seekSeconds = null) => {
    if (!facadeBtn || !facadeBtn.isConnected) return null;
    const containerEl = facadeBtn.parentElement;
    if (!containerEl) return null;

    const idx = facadeBtn.dataset.ytIdx || '0';
    const rawEmbed = facadeBtn.dataset.ytEmbed || '';
    const videoId = facadeBtn.dataset.ytVideoId || '';
    const title = facadeBtn.dataset.ytTitle || 'Video Lecture';

    let finalEmbedSrc = rawEmbed;
    try {
      const u = new URL(rawEmbed);
      u.searchParams.set('autoplay', '1');
      if (videoId) {
        u.searchParams.set('enablejsapi', '1');
        if (window.location?.origin && window.location.origin !== 'null') {
          u.searchParams.set('origin', window.location.origin);
        }
      }
      if (seekSeconds !== null && seekSeconds > 0) {
        u.searchParams.set('start', String(Math.floor(seekSeconds)));
      }
      finalEmbedSrc = u.toString();
    } catch {}

    const iframe = document.createElement('iframe');
    iframe.id = `sp-yt-player-${idx}`;
    if (videoId) iframe.dataset.ytVideoId = videoId;
    iframe.src = finalEmbedSrc;
    iframe.title = title;
    iframe.className = 'w-full h-full border-0';
    iframe.allow =
      'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.allowFullscreen = true;

    containerEl.replaceChildren(iframe);
    onPlaybackChange?.(true);
    if (idx === '0' && videoId) {
      initYouTubeTracking(iframe);
    }
    return iframe;
  };

  document.querySelectorAll('.sp-yt-facade-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      mountYouTubeFacade(btn, null);
    });
  });

  const existingYtIframe = document.querySelector('iframe[id^="sp-yt-player-"][data-yt-video-id]');
  if (existingYtIframe) {
    initYouTubeTracking(existingYtIframe);
  } else {
    const genericVideoIframe = document.querySelector('iframe[id^="sp-yt-player-"]');
    if (genericVideoIframe) {
      genericVideoIframe.addEventListener('load', () => onPlaybackChange?.(true), { once: true });
      onPlaybackChange?.(true);
    }
  }

  const seekAndPlay = (seconds) => {
    const target = Math.max(0, Number(seconds || 0));
    if (completeCard && target === 0) {
      completeCard.classList.add('hidden');
      completionShown = false;
    }
    if (html5Video) {
      try {
        html5Video.currentTime = target;
        html5Video.play().catch(() => {});
      } catch {}
      return;
    }
    const primaryFacade = document.getElementById('sp-yt-facade-0');
    if (primaryFacade) {
      pendingSeekSec = target;
      mountYouTubeFacade(primaryFacade, target);
      return;
    }
    if (ytPlayer && typeof ytPlayer.seekTo === 'function') {
      try {
        ytPlayer.seekTo(target, true);
        ytPlayer.playVideo?.();
      } catch {}
    } else {
      pendingSeekSec = target;
    }
  };

  document.getElementById('rd-replay-video-btn')?.addEventListener('click', () => seekAndPlay(0));

  const onVisChange = () => {
    if (document.hidden && lastPosition > 1) {
      sendProgress({ position: lastPosition, duration: totalDuration, force: true });
    }
  };
  const onBeforeUnload = () => {
    if (lastPosition > 1) {
      sendProgress({ position: lastPosition, duration: totalDuration, force: true });
    }
  };

  document.addEventListener('visibilitychange', onVisChange);
  window.addEventListener('beforeunload', onBeforeUnload);

  return () => {
    cleanedUp = true;
    onPlaybackChange?.(false);
    clearInterval(ytPollTimer);
    document.removeEventListener('visibilitychange', onVisChange);
    window.removeEventListener('beforeunload', onBeforeUnload);
    if (html5Video) {
      if (onLoadedMeta) html5Video.removeEventListener('loadedmetadata', onLoadedMeta);
      if (onWaiting) {
        html5Video.removeEventListener('loadstart', onWaiting);
        html5Video.removeEventListener('waiting', onWaiting);
      }
      if (onCanPlay) html5Video.removeEventListener('canplay', onCanPlay);
      if (onVideoError) html5Video.removeEventListener('error', onVideoError);
      if (onPlay) {
        html5Video.removeEventListener('play', onPlay);
        html5Video.removeEventListener('playing', onPlay);
      }
      if (onTimeUpdate) html5Video.removeEventListener('timeupdate', onTimeUpdate);
      if (onPause) html5Video.removeEventListener('pause', onPause);
      if (onEnded) html5Video.removeEventListener('ended', onEnded);
    }
    if (ytPlayer && typeof ytPlayer.destroy === 'function') {
      try {
        ytPlayer.destroy();
      } catch {}
    }
    ytPlayer = null;
  };
}

const SP_TAB_ID_KEY = 'sp_tab_id_v1';
const SP_TAB_VISIT_KEY = 'sp_tab_visit_token';
const SP_OPEN_TABS_KEY = 'sp_open_tabs_v1';
const SP_SHARED_VISIT_KEY = 'sp_shared_visit_token_v1';
let spVisitSyncInitialized = false;
let spTabHeartbeatTimer = null;

function getOrCreateTabId() {
  try {
    let tid = sessionStorage.getItem(SP_TAB_ID_KEY);
    if (!tid) {
      tid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(SP_TAB_ID_KEY, tid);
    }
    return tid;
  } catch {
    return `mem-${Date.now().toString(36)}`;
  }
}

function pruneAndReadOpenTabs(now = Date.now()) {
  try {
    const raw = localStorage.getItem(SP_OPEN_TABS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const out = {};
    if (parsed && typeof parsed === 'object') {
      for (const [k, ts] of Object.entries(parsed)) {
        if (typeof ts === 'number' && now - ts < 45_000) {
          out[k] = ts;
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

function initSiteVisitCoordinator() {
  if (typeof window === 'undefined' || spVisitSyncInitialized) return;
  spVisitSyncInitialized = true;
  const tabId = getOrCreateTabId();

  const registerHeartbeat = () => {
    try {
      const now = Date.now();
      const map = pruneAndReadOpenTabs(now);
      map[tabId] = now;
      localStorage.setItem(SP_OPEN_TABS_KEY, JSON.stringify(map));
    } catch {}
  };

  registerHeartbeat();
  spTabHeartbeatTimer = setInterval(registerHeartbeat, 10_000);
  window.addEventListener('focus', registerHeartbeat, { passive: true });
  document.addEventListener('visibilitychange', registerHeartbeat, { passive: true });
  window.addEventListener('pagehide', () => {
    try {
      const map = pruneAndReadOpenTabs();
      delete map[tabId];
      localStorage.setItem(SP_OPEN_TABS_KEY, JSON.stringify(map));
    } catch {}
  });

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel('sp_visit_sync');
      ch.addEventListener('message', (ev) => {
        if (ev?.data?.type === 'who-has-visit') {
          try {
            const tok = sessionStorage.getItem(SP_TAB_VISIT_KEY);
            if (tok) ch.postMessage({ type: 'here-is-visit', visitToken: tok });
          } catch {}
        } else if (ev?.data?.type === 'here-is-visit' && ev.data.visitToken) {
          try {
            if (!sessionStorage.getItem(SP_TAB_VISIT_KEY)) {
              sessionStorage.setItem(SP_TAB_VISIT_KEY, ev.data.visitToken);
            }
          } catch {}
        }
      });
    } catch {}
  }
}

async function resolveVisitHeadersForStart() {
  initSiteVisitCoordinator();
  const tabId = getOrCreateTabId();
  try {
    let tabToken = sessionStorage.getItem(SP_TAB_VISIT_KEY);
    if (tabToken) {
      return { visitToken: tabToken, isNewVisit: false };
    }

    const now = Date.now();
    const openTabs = pruneAndReadOpenTabs(now);
    const hasSiblingTabs = Object.keys(openTabs).some((id) => id !== tabId);

    if (hasSiblingTabs) {
      const sharedRaw = localStorage.getItem(SP_SHARED_VISIT_KEY);
      if (sharedRaw) {
        try {
          const parsed = JSON.parse(sharedRaw);
          if (parsed?.token && now - Number(parsed.ts || 0) < 12 * 3600_000) {
            sessionStorage.setItem(SP_TAB_VISIT_KEY, parsed.token);
            return { visitToken: parsed.token, isNewVisit: false };
          }
        } catch {}
      }
      if (typeof BroadcastChannel !== 'undefined') {
        const reply = await new Promise((resolve) => {
          let done = false;
          try {
            const ch = new BroadcastChannel('sp_visit_sync');
            const timer = setTimeout(() => {
              if (done) return;
              done = true;
              ch.close();
              resolve(null);
            }, 90);
            ch.addEventListener('message', (ev) => {
              if (!done && ev?.data?.type === 'here-is-visit' && ev.data.visitToken) {
                done = true;
                clearTimeout(timer);
                ch.close();
                resolve(ev.data.visitToken);
              }
            });
            ch.postMessage({ type: 'who-has-visit' });
          } catch {
            resolve(null);
          }
        });
        if (reply) {
          sessionStorage.setItem(SP_TAB_VISIT_KEY, reply);
          return { visitToken: reply, isNewVisit: false };
        }
      }
      return { visitToken: null, isNewVisit: false };
    }

    return { visitToken: null, isNewVisit: true };
  } catch {
    return { visitToken: null, isNewVisit: false };
  }
}

function storeVisitTokenAcrossOpenSite(visitToken) {
  if (!visitToken) return;
  try {
    sessionStorage.setItem(SP_TAB_VISIT_KEY, visitToken);
    localStorage.setItem(SP_SHARED_VISIT_KEY, JSON.stringify({ token: visitToken, ts: Date.now() }));
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('sp_visit_sync');
      ch.postMessage({ type: 'here-is-visit', visitToken });
      ch.close();
    }
  } catch {}
}

function attachActiveViewCounter({
  contentId,
  src = '',
  playbackState = { isVideoPlaying: false, videoStarted: false },
  isVideoContent = false,
}) {
  let cleanedUp = false;
  let sessionId = null;
  let sessionToken = null;
  let alreadyCounted = false;
  let thresholdSeconds = 3;
  let serverConfirmedActive = 0;
  let pendingActiveMs = 0;
  let lastTickMs = Date.now();
  let lastActivityAt = Date.now();
  let lastMouseTrackAt = 0;
  let pingInFlight = false;
  let tickTimer = null;

  const ACTIVE_GRACE_MS = 90_000;

  const markActivity = () => {
    if (cleanedUp) return;
    lastActivityAt = Date.now();
  };
  const onMouseMove = () => {
    const now = Date.now();
    if (now - lastMouseTrackAt > 3000) {
      lastMouseTrackAt = now;
      lastActivityAt = now;
    }
  };

  const sendPing = async ({ isVisible, isActive, keepalive = false } = {}) => {
    if (!sessionId || !sessionToken || alreadyCounted) return;
    if (pingInFlight && !keepalive) return;

    const deltaSec = Math.min(35, Math.floor(pendingActiveMs / 1000));
    if (deltaSec <= 0 && isVisible && !keepalive) return;

    pendingActiveMs = Math.max(0, pendingActiveMs - deltaSec * 1000);
    pingInFlight = true;
    try {
      const authToken = await getAuthToken();
      const resp = await fetch('/api/catalog/views/ping', {
        method: 'POST',
        credentials: 'include',
        keepalive,
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify({
          sessionId,
          sessionToken,
          activeDeltaSec: deltaSec,
          isVisible: Boolean(isVisible),
          isActive: Boolean(isActive),
        }),
      });
      if (!resp.ok) {
        pendingActiveMs += deltaSec * 1000;
        return;
      }
      const data = await resp.json();
      if (typeof data.activeSeconds === 'number') {
        serverConfirmedActive = data.activeSeconds;
      }
      if (data.counted || data.alreadyCountedInVisit) {
        alreadyCounted = true;
        if (tickTimer) {
          clearInterval(tickTimer);
          tickTimer = null;
        }
      }
      if (data.justCounted && typeof data.viewsCount === 'number') {
        syncContentViewCountInDom(contentId, data.viewsCount);
        invalidateClientCache();
      }
    } catch {
      pendingActiveMs += deltaSec * 1000;
    } finally {
      pingInFlight = false;
    }
  };

  const onVisibilityChange = () => {
    if (cleanedUp) return;
    lastTickMs = Date.now();
    if (document.visibilityState === 'hidden') {
      sendPing({ isVisible: false, isActive: false, keepalive: true });
    } else {
      markActivity();
    }
  };

  const onPageHide = () => {
    if (!cleanedUp && sessionId && sessionToken && !alreadyCounted) {
      sendPing({ isVisible: document.visibilityState === 'visible', isActive: false, keepalive: true });
    }
  };

  window.addEventListener('pointerdown', markActivity, { passive: true });
  window.addEventListener('keydown', markActivity, { passive: true });
  window.addEventListener('wheel', markActivity, { passive: true });
  window.addEventListener('touchstart', markActivity, { passive: true });
  window.addEventListener('scroll', markActivity, { passive: true });
  window.addEventListener('mousemove', onMouseMove, { passive: true });
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', onPageHide);

  (async () => {
    try {
      const { visitToken, isNewVisit } = await resolveVisitHeadersForStart();
      if (cleanedUp) return;
      const authToken = await getAuthToken();
      if (cleanedUp) return;
      const headers = { 'Content-Type': 'application/json' };
      if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
      if (visitToken) headers['X-SP-Visit'] = visitToken;
      if (isNewVisit) headers['X-SP-New-Visit'] = '1';

      const resp = await fetch('/api/catalog/views/start', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({ contentId, src }),
      });
      if (!resp.ok || cleanedUp) return;
      const data = await resp.json();
      if (cleanedUp) return;

      if (data.visitToken) {
        storeVisitTokenAcrossOpenSite(data.visitToken);
      }
      if (typeof data.thresholdSeconds === 'number' && data.thresholdSeconds > 0) {
        thresholdSeconds = data.thresholdSeconds;
      }
      if (data.alreadyCountedInVisit || !data.sessionId || !data.sessionToken) {
        alreadyCounted = true;
        return;
      }

      sessionId = data.sessionId;
      sessionToken = data.sessionToken;
      serverConfirmedActive = Number(data.activeSeconds || 0);
      lastTickMs = Date.now();

      tickTimer = setInterval(() => {
        if (cleanedUp || alreadyCounted) return;
        const now = Date.now();
        const elapsedMs = Math.max(0, Math.min(2000, now - lastTickMs));
        lastTickMs = now;

        const isVisible = document.visibilityState === 'visible';
        const isUserActive = isVideoContent
          ? Boolean(playbackState.isVideoPlaying)
          : playbackState.isVideoPlaying || now - lastActivityAt <= ACTIVE_GRACE_MS;

        if (isVisible && isUserActive) {
          pendingActiveMs += elapsedMs;
        }

        const totalEstSec = serverConfirmedActive + Math.floor(pendingActiveMs / 1000);
        if (pendingActiveMs >= 20_000 || (totalEstSec >= thresholdSeconds && pendingActiveMs >= 1000)) {
          sendPing({ isVisible, isActive: isUserActive });
        }
      }, 1000);
    } catch {}
  })();

  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    window.removeEventListener('pointerdown', markActivity);
    window.removeEventListener('keydown', markActivity);
    window.removeEventListener('wheel', markActivity);
    window.removeEventListener('touchstart', markActivity);
    window.removeEventListener('scroll', markActivity);
    window.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHide);
    if (sessionId && sessionToken && !alreadyCounted && pendingActiveMs >= 1000) {
      sendPing({ isVisible: document.visibilityState === 'visible', isActive: false, keepalive: true });
    }
  };
}

function renderWatchRecommendationItem(item) {
  const thumb = String(item.coverImageUrl || '').trim();
  const safeThumb = thumb && /^(https?:\/\/|\/)/i.test(thumb) ? thumb : '';
  const dur = formatDurationShort(item.durationSeconds);
  const views = formatEngagementCount(item.viewsCount);
  const relDate = formatRelativeUploadTime(item.publishedAt || item.createdAt) || formatDate(item.publishedAt || item.createdAt);
  return `
    <a
      href="/content/${esc(item.slug)}"
      data-rec-id="${esc(item.id)}"
      data-rec-section="watchUpNext"
      class="rd-watch-rec-item group flex flex-col sm:flex-row gap-3 rounded-xl hover:bg-slate-50 dark:hover:bg-[#111A2E] p-1.5 -m-1.5 transition-colors"
    >
      <div class="relative w-full sm:w-44 lg:w-40 xl:w-44 aspect-video rounded-lg overflow-hidden bg-slate-200 dark:bg-slate-800 shrink-0">
        ${
          safeThumb
            ? `<img src="${esc(safeThumb)}" alt="${esc(item.title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" class="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200" />`
            : `<div class="w-full h-full bg-gradient-to-br from-[#0F2547] to-[#1B3B6F] flex items-center justify-center text-white/75">
                <svg class="w-7 h-7" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
              </div>`
        }
        ${
          dur
            ? `<span class="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded bg-black/80 text-white text-[10px] font-semibold tabular-nums">${esc(dur)}</span>`
            : ''
        }
      </div>
      <div class="min-w-0 flex-1 py-0.5 space-y-1">
        <div class="text-sm font-semibold text-slate-900 dark:text-white leading-snug line-clamp-2 group-hover:text-[#0F2547] dark:group-hover:text-sky-300 transition-colors">
          ${esc(item.title)}
        </div>
        <div class="text-xs text-slate-500 dark:text-slate-400 truncate">
          ${esc(item.creatorName || item.authorName || '')}
        </div>
        <div class="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
          ${esc(views)} views${relDate ? ` · ${esc(relDate)}` : ''}
        </div>
      </div>
    </a>
  `;
}

async function loadReaderRecommendations(contentId, fallbackRelated = [], { signal, watchMode = false } = {}) {
  const slot = document.getElementById('rd-recommendations-slot');
  if (!slot) return;

  try {
    const data = await apiFetch(`/api/videos/${contentId}/related?includeExternal=1`, { signal });
    if (!slot.isConnected || signal?.aborted) return;

    // Populate post-completion "Up Next" list
    const nextList = document.getElementById('rd-complete-next-list');
    const nextWrap = document.getElementById('rd-complete-next-wrap');
    const nextItems = [
      ...(data.nextLearningStep || []),
      ...(data.moreOnChapter || []),
      ...(data.relatedVideos || []),
    ].slice(0, 2);

    if (nextList && nextWrap && nextItems.length > 0) {
      nextWrap.classList.remove('hidden');
      nextList.innerHTML = nextItems
        .map(
          (item) => `
        <a href="/content/${esc(item.slug)}" data-rec-id="${esc(item.id)}" data-rec-section="postComplete" class="rd-rec-link flex items-center gap-3 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111A2E] hover:border-[#0F2547] dark:hover:border-sky-400 transition-colors">
          ${item.coverImageUrl ? `<img src="${esc(item.coverImageUrl)}" alt="${esc(item.title)}" class="w-16 h-12 rounded object-cover shrink-0 bg-slate-100" />` : ''}
          <div class="min-w-0">
            <div class="text-xs font-semibold text-slate-900 dark:text-white line-clamp-2">${esc(item.title)}</div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">${esc(item.creatorName || '')}${item.durationSeconds ? ` · ${esc(formatDurationShort(item.durationSeconds))}` : ''}</div>
          </div>
        </a>`
        )
        .join('');
    }

    const trackClick = (targetId, section) => {
      if (!targetId) return;
      apiFetch('/api/recommendations/event', {
        method: 'POST',
        body: {
          sourceContentId: contentId,
          targetContentId: Number(targetId),
          section: section || 'relatedVideos',
          eventType: 'click',
        },
      }).catch(() => {});
    };

    if (watchMode) {
      const seen = new Set([Number(contentId)]);
      const merged = [];
      for (const bucket of [
        data.nextLearningStep,
        data.moreOnChapter,
        data.otherTeachers,
        data.relatedVideos,
        data.recommendedForYou,
        data.continueLearning,
        fallbackRelated,
      ]) {
        if (!Array.isArray(bucket)) continue;
        for (const item of bucket) {
          const idNum = Number(item?.id);
          if (!idNum || seen.has(idNum)) continue;
          seen.add(idNum);
          merged.push(item);
        }
      }
      if (merged.length > 0) {
        slot.innerHTML = `<div class="space-y-4 lg:space-y-3" data-rec-section="watchUpNext">${merged
          .slice(0, 14)
          .map(renderWatchRecommendationItem)
          .join('')}</div>`;
        slot.querySelectorAll('.rd-watch-rec-item').forEach((link) => {
          link.addEventListener('click', () => trackClick(link.dataset.recId, 'watchUpNext'));
        });
      } else {
        slot.innerHTML = '';
      }
      document.querySelectorAll('#rd-complete-next-list .rd-rec-link').forEach((link) => {
        link.addEventListener('click', () => trackClick(link.dataset.recId, 'postComplete'));
      });
      return;
    }

    const sections = [
      { key: 'continueLearning', title: 'Continue Learning', items: data.continueLearning || [] },
      { key: 'moreOnChapter', title: 'More on This Chapter', items: data.moreOnChapter || [] },
      { key: 'nextLearningStep', title: 'Next Learning Step', items: data.nextLearningStep || [] },
      {
        key: 'otherTeachers',
        title: 'Other Teachers Explaining This Topic',
        items: data.otherTeachers || [],
      },
      {
        key: 'relatedVideos',
        title: 'Related Videos & Study Material',
        items: (data.relatedVideos && data.relatedVideos.length ? data.relatedVideos : fallbackRelated) || [],
      },
      { key: 'recommendedForYou', title: 'Recommended for You', items: data.recommendedForYou || [] },
    ].filter((sec) => sec.items.length > 0);

    const externalVideos = Array.isArray(data.externalVideos) ? data.externalVideos : [];
    const sectionsHtml = sections
      .map(
        (sec) => `
      <section class="mt-10 sm:mt-14 pt-8 border-t border-slate-200 dark:border-slate-800">
        <h2 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white mb-5">${esc(sec.title)}</h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 sm:gap-6" data-rec-section="${esc(sec.key)}">
          ${sec.items.map(renderContentCard).join('')}
        </div>
      </section>`
      )
      .join('');

    const externalHtml = externalVideos.length
      ? `<section class="mt-10 sm:mt-14 pt-8 border-t border-slate-200 dark:border-slate-800">
          <div class="flex flex-wrap items-baseline justify-between gap-2 mb-5">
            <h2 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">External Educational Videos</h2>
            <span class="text-xs text-slate-500 dark:text-slate-400">From YouTube · External educational reference</span>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            ${externalVideos
              .map(
                (v) => `
              <a href="${esc(v.watchUrl)}" target="_blank" rel="noopener noreferrer" class="group bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden flex flex-col hover:border-slate-300 dark:hover:border-slate-700 transition-colors">
                ${v.thumbnailUrl ? `<div class="aspect-video w-full bg-slate-100 dark:bg-slate-900 overflow-hidden"><img src="${esc(v.thumbnailUrl)}" alt="${esc(v.title)}" loading="lazy" class="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200" /></div>` : ''}
                <div class="p-4 flex-1 flex flex-col">
                  <div class="text-[11px] font-medium text-red-700 dark:text-red-400 mb-1">External YouTube Video</div>
                  <div class="font-display text-sm font-semibold text-slate-900 dark:text-white line-clamp-2 mb-2">${esc(v.title)}</div>
                  <div class="mt-auto text-xs text-slate-500 dark:text-slate-400 truncate">${esc(v.channelTitle || 'YouTube')}</div>
                </div>
              </a>`
              )
              .join('')}
          </div>
        </section>`
      : '';

    slot.innerHTML = sectionsHtml + externalHtml;

    slot.querySelectorAll('[data-rec-section] article[data-content-id]').forEach((card) => {
      const sectionKey = card.closest('[data-rec-section]')?.dataset.recSection || 'relatedVideos';
      const targetId = card.dataset.contentId;
      card.addEventListener('click', () => trackClick(targetId, sectionKey));
    });

    document.querySelectorAll('#rd-complete-next-list .rd-rec-link').forEach((link) => {
      link.addEventListener('click', () => trackClick(link.dataset.recId, 'postComplete'));
    });
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted || !slot.isConnected) return;
    if (fallbackRelated?.length) {
      if (watchMode) {
        slot.innerHTML = `<div class="space-y-4 lg:space-y-3" data-rec-section="watchUpNext">${fallbackRelated
          .slice(0, 12)
          .map(renderWatchRecommendationItem)
          .join('')}</div>`;
      } else {
        slot.innerHTML = `
          <section class="mt-10 sm:mt-16 pt-8 sm:pt-10 border-t border-slate-200 dark:border-slate-800">
            <h2 class="font-display text-2xl font-semibold text-slate-900 dark:text-white mb-6">Related Publications</h2>
            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 sm:gap-6">
              ${fallbackRelated.map(renderContentCard).join('')}
            </div>
          </section>
        `;
      }
    }
  }
}

function renderCommentActions(item, commentsState) {
  const canManage =
    store.user && (Number(store.user.id) === Number(item.userId) || store.user.role === 'admin');
  if (!canManage) return '';
  if (Number(commentsState.confirmDeleteId) === Number(item.id)) {
    return `
      <span class="inline-flex items-center gap-1.5">
        <button type="button" data-comment-id="${item.id}" class="comment-delete-confirm px-2 py-0.5 text-[11px] font-semibold rounded bg-red-600 text-white hover:bg-red-700">Confirm Delete</button>
        <button type="button" class="comment-delete-cancel px-2 py-0.5 text-[11px] font-medium rounded border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300">Cancel</button>
      </span>`;
  }
  return `
    <span class="inline-flex items-center gap-2">
      <button type="button" data-comment-id="${item.id}" class="comment-edit-btn text-[11px] font-medium text-slate-500 hover:text-[#0F2547] dark:hover:text-sky-400">Edit</button>
      <button type="button" data-comment-id="${item.id}" class="comment-delete-btn text-[11px] font-medium text-slate-500 hover:text-red-600 dark:hover:text-red-400">Delete</button>
    </span>`;
}

function renderCommentBodyOrEditor(item, commentsState, textClass = 'text-sm text-slate-700 dark:text-slate-200') {
  if (Number(commentsState.editingId) === Number(item.id)) {
    return `
      <form data-comment-id="${item.id}" class="comment-edit-form mt-1.5 space-y-2" novalidate>
        <textarea rows="2" maxlength="2000" required class="w-full px-3 py-1.5 text-xs sm:text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]">${esc(item.body)}</textarea>
        <div class="comment-edit-error hidden text-xs text-red-600 dark:text-red-400"></div>
        <div class="flex items-center gap-2">
          <button type="submit" class="px-3 py-1 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 disabled:opacity-60">Save</button>
          <button type="button" class="comment-edit-cancel px-3 py-1 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300">Cancel</button>
        </div>
      </form>`;
  }
  return `<p class="${textClass} whitespace-pre-wrap break-words">${esc(item.body)}</p>`;
}

function renderCommentsTree(commentsStateOrArray, allowReplies = true) {
  const commentsState = Array.isArray(commentsStateOrArray)
    ? { items: commentsStateOrArray, editingId: null, confirmDeleteId: null }
    : commentsStateOrArray;
  const comments = Array.isArray(commentsState.items) ? commentsState.items : [];
  if (!comments.length) {
    return `<p class="text-sm text-slate-500 py-4 text-center border border-dashed border-slate-200 dark:border-slate-800 rounded-xl">No comments yet. Start a thoughtful discussion.</p>`;
  }
  const roots = comments.filter((c) => !c.parentId);
  const byParent = new Map();
  for (const c of comments) {
    if (c.parentId) {
      const list = byParent.get(c.parentId) || [];
      list.push(c);
      byParent.set(c.parentId, list);
    }
  }

  return roots
    .map((c) => {
      const replies = byParent.get(c.id) || [];
      const relTime = formatRelativeUploadTime(c.createdAt) || formatDate(c.createdAt);
      const fullTime = formatDate(c.createdAt);
      return `
        <div class="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-[#0B1120]">
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 mb-1.5">
            <span class="min-w-0">
              <strong class="text-slate-900 dark:text-white">${esc(c.userName)}</strong>
              ${c.userRole === 'admin' ? '<span class="ml-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#0F2547] dark:text-sky-400">Admin</span>' : ''}
              <span class="mx-1">·</span>
              <time title="${esc(fullTime)}">${esc(relTime)}</time>
            </span>
            <div class="flex items-center gap-3 shrink-0">
              ${
                store.user && allowReplies
                  ? `<button type="button" data-comment-id="${c.id}" class="reply-trigger-btn font-semibold text-[#1B3B6F] dark:text-sky-400 hover:underline">Reply</button>`
                  : ''
              }
              ${renderCommentActions(c, commentsState)}
            </div>
          </div>
          ${renderCommentBodyOrEditor(c, commentsState)}

          <form id="reply-box-${c.id}" data-parent-id="${c.id}" class="reply-form hidden mt-3 space-y-1.5" novalidate>
            <div class="flex gap-2">
              <input required maxlength="2000" placeholder="Write a reply..." class="flex-1 px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
              <button type="submit" class="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 disabled:opacity-60">Send</button>
            </div>
            <div class="reply-error hidden text-[11px] text-red-600 dark:text-red-400"></div>
          </form>

          ${
            replies.length
              ? `<div class="mt-3 pl-4 border-l border-slate-200 dark:border-slate-800 space-y-2.5">
                  ${replies
                    .map((r) => {
                      const rRel = formatRelativeUploadTime(r.createdAt) || formatDate(r.createdAt);
                      const rFull = formatDate(r.createdAt);
                      return `
                        <div class="text-sm">
                          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 mb-0.5">
                            <span>
                              <strong class="text-slate-900 dark:text-white">${esc(r.userName)}</strong>
                              ${r.userRole === 'admin' ? '<span class="ml-1 text-[10px] font-semibold uppercase tracking-wide text-[#0F2547] dark:text-sky-400">Admin</span>' : ''}
                              <span class="mx-1">·</span>
                              <time title="${esc(rFull)}">${esc(rRel)}</time>
                            </span>
                            ${renderCommentActions(r, commentsState)}
                          </div>
                          ${renderCommentBodyOrEditor(r, commentsState, 'text-slate-700 dark:text-slate-300 text-xs')}
                        </div>
                      `;
                    })
                    .join('')}
                </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

function openCheckoutModal(order, onSuccess) {
  const useRazorpayCheckout = Boolean(order.keyId);
  const isRazorpayTestKey = Boolean(order.keyId && String(order.keyId).startsWith('rzp_test_'));

  openModal({
    title: 'Complete Your Purchase',
    bodyHtml: `
      <div class="space-y-5">
        <div class="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-900/70 text-xs text-emerald-900 dark:text-emerald-200">
          <svg class="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z"/>
          </svg>
          <span><strong>One-time payment</strong> — Once unlocked, this publication stays free forever in your account.</span>
        </div>

        <div class="p-4 sm:p-5 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-slate-800 space-y-3 text-sm">
          <div class="flex items-start justify-between gap-4">
            <span class="text-slate-500 dark:text-slate-400 shrink-0">Publication</span>
            <span class="font-semibold text-slate-900 dark:text-white text-right">${esc(order.contentTitle)}</span>
          </div>
          <div class="flex items-center justify-between gap-4">
            <span class="text-slate-500 dark:text-slate-400">Access</span>
            <span class="font-medium text-emerald-700 dark:text-emerald-400 text-right">Instant Lifetime Access</span>
          </div>
          <div class="flex items-center justify-between gap-4">
            <span class="text-slate-500 dark:text-slate-400">Receipt No.</span>
            <span class="font-mono text-xs text-slate-700 dark:text-slate-300">${esc(order.receiptNumber)}</span>
          </div>
          <div class="pt-3 border-t border-slate-200 dark:border-slate-800 flex justify-between items-baseline">
            <span class="font-semibold text-slate-900 dark:text-white">Total Price</span>
            <span class="font-mono text-2xl font-bold text-[#0F2547] dark:text-sky-300 tabular-nums">${formatInr(order.amountInr)}</span>
          </div>
        </div>

        ${
          !useRazorpayCheckout
            ? `<div class="space-y-3">
                <div class="text-xs font-semibold text-slate-700 dark:text-slate-300">Choose Payment Method</div>
                <div class="grid grid-cols-3 gap-2 text-xs">
                  <button type="button" data-pm="upi" class="chk-pm-btn py-2.5 px-2 rounded-lg border-2 border-[#0F2547] dark:border-sky-400 bg-slate-50 dark:bg-[#0B1120] font-semibold text-slate-900 dark:text-white">UPI / QR</button>
                  <button type="button" data-pm="card" class="chk-pm-btn py-2.5 px-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-medium">Card</button>
                  <button type="button" data-pm="netbanking" class="chk-pm-btn py-2.5 px-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-medium">NetBanking</button>
                </div>
                <button type="button" id="chk-sandbox-pay" class="w-full min-h-[48px] py-3 px-4 text-sm font-semibold rounded-xl bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors shadow-sm">
                  Pay ${formatInr(order.amountInr)} &amp; Unlock Content
                </button>
                <div class="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 pt-0.5">
                  <span>Test Checkout Mode</span>
                  <button type="button" id="chk-sandbox-fail" class="text-red-600 dark:text-red-400 hover:underline font-medium shrink-0">Simulate Failed Payment</button>
                </div>
              </div>`
            : `<div class="space-y-2.5">
                ${
                  isRazorpayTestKey
                    ? `<div class="px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-800 dark:text-amber-200">
                        <strong>Test Mode</strong> — Use test UPI (<code class="font-mono">success@razorpay</code>) or test card safely with zero real charges.
                      </div>`
                    : ''
                }
                <button type="button" id="chk-razorpay-live" class="w-full min-h-[48px] py-3 px-4 text-sm font-semibold rounded-xl bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 disabled:opacity-60 disabled:cursor-not-allowed dark:text-slate-950 text-white transition-colors shadow-sm">
                  Pay ${formatInr(order.amountInr)} Securely
                </button>
                <p class="text-center text-[11px] text-slate-500 dark:text-slate-400">
                  Supports UPI, Credit/Debit Cards, NetBanking &amp; Wallets
                </p>
              </div>`
        }
      </div>
    `,
    onMount: (close) => {
      document.querySelectorAll('.chk-pm-btn').forEach((pmBtn) => {
        pmBtn.addEventListener('click', () => {
          document.querySelectorAll('.chk-pm-btn').forEach((b) => {
            const active = b === pmBtn;
            b.className = active
              ? 'chk-pm-btn py-2.5 px-2 rounded-lg border-2 border-[#0F2547] dark:border-sky-400 bg-slate-50 dark:bg-[#0B1120] font-semibold text-slate-900 dark:text-white'
              : 'chk-pm-btn py-2.5 px-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-medium';
          });
        });
      });

      document.getElementById('chk-sandbox-pay')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Processing & verifying payment...';
        try {
          const res = await apiFetch('/api/payments/verify', {
            method: 'POST',
            body: {
              orderId: order.orderId,
              providerPaymentId: order.sandboxCheckout.providerPaymentId,
              providerSignature: order.sandboxCheckout.providerSignature,
            },
          });
          showToast(res.message, 'success');
          close();
          onSuccess();
        } catch (err) {
          showToast(err.message, 'error');
          btn.disabled = false;
          btn.textContent = `Pay ${formatInr(order.amountInr)} & Unlock Content`;
        }
      });

      document.getElementById('chk-sandbox-fail')?.addEventListener('click', async () => {
        try {
          const res = await apiFetch('/api/payments/fail', {
            method: 'POST',
            body: { orderId: order.orderId, reason: 'Simulated bank decline in sandbox mode' },
          });
          showToast(res.message, 'info');
          close();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });

      document.getElementById('chk-razorpay-live')?.addEventListener('click', (e) => {
        const btn = e.currentTarget;
        const resetBtn = () => {
          btn.disabled = false;
          btn.textContent = `Pay ${formatInr(order.amountInr)} Securely`;
        };
        btn.disabled = true;
        btn.textContent = 'Opening secure checkout...';

        const launch = () => {
          const rzp = new window.Razorpay({
            key: order.keyId,
            amount: order.amountPaise,
            currency: 'INR',
            name: 'ScholarPress',
            description: order.contentTitle,
            image: `${window.location.origin}/scholarpress-app-icon.png`,
            order_id: order.orderId,
            prefill: {
              name: store.user?.name || '',
              email: store.user?.email || '',
            },
            theme: {
              color: '#0F2547',
            },
            modal: {
              ondismiss: () => {
                resetBtn();
              },
            },
            handler: async (resp) => {
              btn.textContent = 'Confirming payment & unlocking...';
              try {
                const verified = await apiFetch('/api/payments/verify', {
                  method: 'POST',
                  body: {
                    orderId: resp.razorpay_order_id,
                    providerPaymentId: resp.razorpay_payment_id,
                    providerSignature: resp.razorpay_signature,
                  },
                });
                showToast(verified.message, 'success');
                close();
                onSuccess();
              } catch (err) {
                showToast(err.message || 'Payment verification failed.', 'error');
                resetBtn();
              }
            },
          });
          rzp.on('payment.failed', async (failResp) => {
            const desc = failResp?.error?.description || 'Payment declined by Razorpay';
            try {
              await apiFetch('/api/payments/fail', {
                method: 'POST',
                body: { orderId: order.orderId, reason: desc },
              });
            } catch {}
            showToast(desc, 'error');
            resetBtn();
          });
          rzp.open();
        };

        if (window.Razorpay) {
          launch();
        } else {
          const script = document.createElement('script');
          script.src = 'https://checkout.razorpay.com/v1/checkout.js';
          script.onload = launch;
          script.onerror = () => {
            showToast('Unable to load Razorpay Checkout script. Please check your internet connection.', 'error');
            resetBtn();
          };
          document.head.appendChild(script);
        }
      });
    },
  });
}

function buildWatermarkSvgUrl(text) {
  const safeWm = String(text || 'ScholarPress')
    .replace(/[<>&"']/g, '')
    .slice(0, 68);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="190"><g transform="rotate(-24 160 95)"><text x="14" y="92" fill="rgba(15,23,42,0.22)" stroke="rgba(255,255,255,0.4)" stroke-width="0.6" paint-order="stroke" font-family="system-ui,sans-serif" font-size="13" font-weight="700">${safeWm}</text></g></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function attachContentProtectionShield(rootEl, watermarkText) {
  let cleanedUp = false;
  let tampered = false;
  let blurTimer = null;

  const wmUrl = buildWatermarkSvgUrl(watermarkText);

  const wmOverlay = document.createElement('div');
  wmOverlay.dataset.spReaderWatermark = '1';
  wmOverlay.setAttribute('aria-hidden', 'true');
  wmOverlay.style.cssText = [
    'position:absolute',
    'inset:0',
    'z-index:30',
    'pointer-events:none',
    'user-select:none',
    'margin:0',
    `background-image:url("${wmUrl}")`,
    'background-repeat:repeat',
  ].join(';');

  const shieldOverlay = document.createElement('div');
  shieldOverlay.dataset.spCaptureShield = '1';
  shieldOverlay.style.cssText = [
    'position:absolute',
    'inset:0',
    'z-index:40',
    'margin:0',
    'display:none',
    'align-items:center',
    'justify-content:center',
    'padding:1.5rem',
    'background:rgba(15,23,42,0.82)',
    'backdrop-filter:blur(10px)',
    '-webkit-backdrop-filter:blur(10px)',
    'color:#f8fafc',
    'text-align:center',
    'border-radius:0.75rem',
  ].join(';');
  shieldOverlay.innerHTML =
    '<div style="max-width:340px"><div style="font-weight:700;font-size:15px;margin-bottom:6px">Protected Content Paused</div><div style="font-size:12px;color:#cbd5e1;line-height:1.5">Return focus to this window to continue reading. Screen capture, printing, and copying are restricted on paid publications.</div></div>';

  const safeWmText = String(watermarkText || 'ScholarPress')
    .replace(/[<>&"']/g, '')
    .slice(0, 68);

  const movingBadge = document.createElement('div');
  movingBadge.dataset.spMovingWatermark = '1';
  movingBadge.setAttribute('aria-hidden', 'true');
  movingBadge.textContent = safeWmText;
  movingBadge.style.cssText = [
    'position:absolute',
    'top:8%',
    'left:8%',
    'z-index:32',
    'pointer-events:none',
    'user-select:none',
    'margin:0',
    'padding:3px 9px',
    'border-radius:6px',
    'background:rgba(15,23,42,0.48)',
    'border:1px solid rgba(255,255,255,0.2)',
    'color:rgba(255,255,255,0.86)',
    'font-size:11px',
    'font-weight:600',
    'font-family:ui-monospace,SFMono-Regular,monospace',
    'max-width:80%',
    'white-space:nowrap',
    'overflow:hidden',
    'text-overflow:ellipsis',
    'transition:top 1100ms ease, left 1100ms ease',
  ].join(';');

  rootEl.appendChild(wmOverlay);
  rootEl.appendChild(movingBadge);
  rootEl.appendChild(shieldOverlay);

  const videoOverlays = [];
  rootEl.querySelectorAll('.sp-video-wrap').forEach((wrap) => {
    const vWm = document.createElement('div');
    vWm.setAttribute('aria-hidden', 'true');
    vWm.style.cssText = [
      'position:absolute',
      'inset:0',
      'z-index:20',
      'pointer-events:none',
      'user-select:none',
      `background-image:url("${wmUrl}")`,
      'background-repeat:repeat',
    ].join(';');
    wrap.appendChild(vWm);
    videoOverlays.push(vWm);

    const fsBtn = wrap.querySelector('.sp-video-fs-btn');
    if (fsBtn) {
      fsBtn.addEventListener('click', () => {
        if (document.fullscreenElement === wrap) {
          document.exitFullscreen?.();
        } else {
          wrap.requestFullscreen?.();
        }
      });
    }
    const vid = wrap.querySelector('video');
    if (vid) {
      vid.addEventListener('enterpictureinpicture', () => {
        try {
          vid.pause();
          document.exitPictureInPicture?.();
        } catch {}
      });
    }
  });

  const movingTimer = setInterval(() => {
    if (cleanedUp || tampered || !rootEl.isConnected) return;
    const topPct = 6 + Math.floor(Math.random() * 78);
    const leftPct = 5 + Math.floor(Math.random() * 52);
    movingBadge.style.top = `${topPct}%`;
    movingBadge.style.left = `${leftPct}%`;
    const shiftX = Math.floor(Math.random() * 140);
    const shiftY = Math.floor(Math.random() * 90);
    for (const vo of videoOverlays) {
      vo.style.backgroundPosition = `${shiftX}px ${shiftY}px`;
    }
  }, 4000);

  const contentSections = () =>
    Array.from(rootEl.children).filter(
      (el) => el !== wmOverlay && el !== movingBadge && el !== shieldOverlay
    );

  const setShieldActive = (active) => {
    if (cleanedUp || tampered) return;
    for (const sec of contentSections()) {
      sec.classList.toggle('sp-protected-blur', active);
    }
    if (active) {
      rootEl.querySelectorAll('video').forEach((v) => {
        try {
          if (!v.paused) v.pause();
        } catch {}
      });
      shieldOverlay.style.display = 'flex';
    } else {
      shieldOverlay.style.display = 'none';
    }
  };

  const lockForTampering = () => {
    if (cleanedUp || tampered || !rootEl.isConnected) return;
    tampered = true;
    observer.disconnect();
    clearInterval(integrityTimer);
    clearInterval(movingTimer);
    clearTimeout(blurTimer);
    rootEl.querySelectorAll('video').forEach((v) => {
      try {
        v.pause();
        v.removeAttribute('src');
      } catch {}
    });
    rootEl.innerHTML = `
      <div class="p-6 sm:p-8 rounded-xl border border-red-300 dark:border-red-900 bg-red-50 dark:bg-red-950/30 text-center space-y-3">
        <div class="text-sm font-semibold text-red-800 dark:text-red-300">Protected Content Locked</div>
        <p class="text-xs text-red-700 dark:text-red-400 max-w-md mx-auto leading-relaxed">
          Security watermark or reader protection was altered in the browser. Reload the page to restore authorized viewing.
        </p>
        <button type="button" id="sp-reload-protected-btn" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950">
          Reload Page
        </button>
      </div>
    `;
    document.getElementById('sp-reload-protected-btn')?.addEventListener('click', () => {
      window.location.reload();
    });
    showToast('Protected content locked: tampering detected.', 'error');
  };

  const checkIntegrity = () => {
    if (cleanedUp || tampered || !rootEl.isConnected) return;
    if (rootEl.dataset.paidProtected !== '1') {
      lockForTampering();
      return;
    }
    if (
      !rootEl.contains(wmOverlay) ||
      !rootEl.contains(movingBadge) ||
      !rootEl.contains(shieldOverlay)
    ) {
      lockForTampering();
      return;
    }
    if (!rootEl.classList.contains('hidden')) {
      const cs = window.getComputedStyle(wmOverlay);
      const mbCs = window.getComputedStyle(movingBadge);
      if (
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        Number(cs.opacity) < 0.5 ||
        !wmOverlay.style.backgroundImage ||
        mbCs.display === 'none' ||
        mbCs.visibility === 'hidden' ||
        Number(mbCs.opacity) < 0.5
      ) {
        lockForTampering();
      }
    }
  };

  const observer = new MutationObserver(() => {
    checkIntegrity();
  });
  observer.observe(rootEl, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style', 'class', 'hidden', 'data-paid-protected'],
  });
  const integrityTimer = setInterval(checkIntegrity, 2000);

  const blockAction = (e) => {
    e.preventDefault();
    return false;
  };

  const onBlur = () => setShieldActive(true);
  const onFocus = () => {
    if (!document.hidden) setShieldActive(false);
  };
  const onVisibilityChange = () => {
    setShieldActive(document.hidden);
  };
  const onKeyDown = (e) => {
    const k = String(e.key || '').toLowerCase();
    const hasMod = e.ctrlKey || e.metaKey;
    const isInspect =
      e.key === 'F12' ||
      (hasMod && e.shiftKey && ['i', 'j', 'c', 's'].includes(k)) ||
      (hasMod && ['s', 'p', 'u'].includes(k)) ||
      (e.metaKey && e.shiftKey && ['3', '4', '5'].includes(k));
    const isCopyInsideReader =
      hasMod && k === 'c' && rootEl.contains(document.activeElement);

    if (e.key === 'PrintScreen' || isInspect || isCopyInsideReader) {
      e.preventDefault();
      setShieldActive(true);
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!document.hidden && document.hasFocus()) setShieldActive(false);
      }, 1500);
    }
  };

  rootEl.addEventListener('contextmenu', blockAction);
  rootEl.addEventListener('copy', blockAction);
  rootEl.addEventListener('cut', blockAction);
  rootEl.addEventListener('dragstart', blockAction);
  rootEl.addEventListener('selectstart', blockAction);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('keydown', onKeyDown, true);

  return () => {
    cleanedUp = true;
    clearTimeout(blurTimer);
    clearInterval(integrityTimer);
    clearInterval(movingTimer);
    observer.disconnect();
    rootEl.removeEventListener('contextmenu', blockAction);
    rootEl.removeEventListener('copy', blockAction);
    rootEl.removeEventListener('cut', blockAction);
    rootEl.removeEventListener('dragstart', blockAction);
    rootEl.removeEventListener('selectstart', blockAction);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('keydown', onKeyDown, true);
  };
}
