import {
  apiFetch,
  CONTENT_TYPES,
  ensureCatalogCategories,
  esc,
  formatDate,
  formatEngagementCount,
  formatInr,
  formatRelativeUploadTime,
  getCachedHomeSnapshot,
  getCurrentUrlKey,
  getResponsiveImageSources,
  getRouteQueryString,
  HOME_HERO_BANNER,
  isHomeSnapshotFresh,
  LANGUAGES,
  navigateTo,
  renderContentCard,
  renderCoverImage,
  renderEyeSvg,
  renderRecoveryCardHtml,
  renderThumbsUpSvg,
  saveHomeSnapshot,
  showToast,
  store,
} from './api.js';
import { importChunkWithRecovery } from './chunk-loader.js';

function attachLazySmartSearch({ formEl, inputEl, dropdownAlign, minDropdownWidthClass, onSelectQuery }) {
  if (!formEl || !inputEl) return () => {};
  let active = true;
  let bound = false;
  let cleanup = null;

  const activate = () => {
    if (!active || bound) return;
    bound = true;
    importChunkWithRecovery(() => import('./smart-search.js'), {
      moduleName: 'smart-search',
      maxRetries: 1,
      allowAutoReload: false,
    })
      .then(({ attachSmartSearch }) => {
        if (!active || !formEl.isConnected || !inputEl.isConnected) return;
        cleanup = attachSmartSearch({ formEl, inputEl, dropdownAlign, minDropdownWidthClass, onSelectQuery });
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

// ===== INFINITE SCROLL FEED CACHE & CLEANUP REGISTRY =====
let activeExploreCleanup = null;
let activeHomeSearchCleanup = null;
const exploreFeedCache = new Map();
const MAX_EXPLORE_CACHE = 8;

export function cleanupExploreObservers() {
  if (typeof activeExploreCleanup === 'function') {
    activeExploreCleanup();
    activeExploreCleanup = null;
  }
  if (typeof activeHomeSearchCleanup === 'function') {
    activeHomeSearchCleanup();
    activeHomeSearchCleanup = null;
  }
}

function saveExploreFeedState(key, snapshot) {
  if (exploreFeedCache.size >= MAX_EXPLORE_CACHE && !exploreFeedCache.has(key)) {
    const oldest = exploreFeedCache.keys().next().value;
    if (oldest) exploreFeedCache.delete(oldest);
  }
  exploreFeedCache.set(key, { ...snapshot, savedAt: Date.now() });
}

function getExploreFeedState(key) {
  const entry = exploreFeedCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > 5 * 60 * 1000) {
    exploreFeedCache.delete(key);
    return null;
  }
  return entry;
}

function renderCardSkeletons(count = 6, aspectClass = 'aspect-[4/3]') {
  return Array.from({ length: count })
    .map(
      () => `
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden animate-pulse flex flex-col">
        <div class="${aspectClass} w-full bg-slate-200/80 dark:bg-slate-800"></div>
        <div class="p-5 space-y-3 flex-1">
          <div class="h-3 w-2/3 bg-slate-200 dark:bg-slate-800 rounded"></div>
          <div class="h-5 w-11/12 bg-slate-200 dark:bg-slate-800 rounded"></div>
          <div class="h-3 w-full bg-slate-100 dark:bg-slate-800/80 rounded"></div>
          <div class="h-3 w-4/5 bg-slate-100 dark:bg-slate-800/80 rounded"></div>
          <div class="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
            <div class="h-3 w-24 bg-slate-200 dark:bg-slate-800 rounded"></div>
            <div class="h-4 w-12 bg-slate-200 dark:bg-slate-800 rounded"></div>
          </div>
        </div>
      </div>
    `
    )
    .join('');
}

function formatCompactCount(num) {
  const n = Number(num || 0);
  if (n >= 100000) return `${(n / 100000).toFixed(1).replace(/\.0$/, '')}L+`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K+`;
  return String(n);
}

function getTypeBadgeStyle(contentType = '') {
  const t = String(contentType);
  if (/note/i.test(t)) return { label: 'Notes', cls: 'bg-[#1558b8] text-white' };
  if (/video|lecture|tutorial/i.test(t)) return { label: 'Lecture', cls: 'bg-[#0f7a4b] text-white' };
  if (/article|research|essay/i.test(t)) return { label: 'Article', cls: 'bg-[#7c3aed] text-white' };
  if (/story|stories/i.test(t)) return { label: 'Story', cls: 'bg-[#b45309] text-white' };
  if (/poem|poetry/i.test(t)) return { label: 'Poetry', cls: 'bg-[#be185d] text-white' };
  if (/pdf|book|doc/i.test(t)) return { label: 'PDF', cls: 'bg-[#4f46e5] text-white' };
  return { label: t || 'Resource', cls: 'bg-[#5a1fd8] text-white' };
}

function renderHomeTrendingCard(item, idx = 0) {
  const isVideo = /video|tutorial|lecture/i.test(item.contentType || '');
  const likesCount = Number(item.likesCount || 0);
  const viewsCount = Number(item.viewsCount || 0);
  const liked = Boolean(item.isLiked);
  const uploadedAgo = formatRelativeUploadTime(item.publishedAt || item.createdAt);
  const badge = getTypeBadgeStyle(item.contentType);

  return `
    <article class="group shrink-0 w-[195px] sm:w-[225px] lg:w-auto snap-start bg-white dark:bg-[#0D1629] border border-indigo-100/90 dark:border-slate-800 rounded-2xl overflow-hidden flex flex-col shadow-[0_4px_14px_rgba(70,80,160,0.06)] dark:shadow-none hover:border-indigo-300 dark:hover:border-violet-500/60 hover:shadow-md transition-all">
      <a href="/content/${esc(item.slug)}" class="block aspect-[16/10] bg-slate-100 dark:bg-slate-900 overflow-hidden relative">
        ${renderCoverImage(item.coverImageUrl, item.title, 'aspect-[16/10]', {
          priority: idx < 2,
          width: 320,
          sizes: '(max-width: 640px) 195px, (max-width: 1024px) 225px, 280px',
        })}
        ${
          isVideo
            ? `<div class="sp-thumb-overlay cursor-zoom-in absolute inset-0 flex items-center justify-center bg-slate-950/15 group-hover:bg-slate-950/25 transition-colors">
                 <span class="w-10 h-10 rounded-full bg-white/95 text-[#2d3ec9] flex items-center justify-center shadow-lg">
                   <svg class="w-5 h-5 translate-x-0.5" fill="currentColor" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"></path></svg>
                 </span>
               </div>`
            : ''
        }
        <span class="absolute left-2 bottom-2 px-2.5 py-0.5 rounded-full text-[10px] font-bold tracking-wide shadow-sm ${badge.cls}">
          ${esc(badge.label)}
        </span>
      </a>
      <div class="p-2.5 sm:p-3 flex-1 flex flex-col">
        <a href="/content/${esc(item.slug)}" class="font-bold text-[13px] sm:text-sm text-[#14143c] dark:text-white leading-snug line-clamp-2 min-h-[2.45rem] sm:min-h-[2.65rem] hover:text-[#5a1fd8] dark:hover:text-violet-300 transition-colors mb-1 flex-1">
          ${esc(item.title)}
        </a>
        ${
          uploadedAgo
            ? `<div class="text-[11px] text-slate-600 dark:text-slate-400 mb-2 truncate">${esc(uploadedAgo)}</div>`
            : ''
        }
        <div class="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-1.5 text-[11px] sm:text-xs">
          <div class="flex items-center gap-2.5 text-slate-900 dark:text-white tabular-nums min-w-0">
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
          <span class="px-2 py-0.5 rounded-full text-[11px] font-bold tabular-nums shrink-0 ${
            item.isFree
              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
              : 'bg-orange-50 text-[#c2410c] dark:bg-orange-950/60 dark:text-amber-300'
          }">
            ${item.isFree ? 'Free' : formatInr(item.priceInr)}
          </span>
        </div>
      </div>
    </article>
  `;
}

function getCategoryIconSvg(idx) {
  const icons = [
    '<path d="M12 14l9-5-9-5-9 5 9 5zm0 0l6.16-3.422a12.083 12.083 0 01.665 6.479A11.952 11.952 0 0012 20.055a11.952 11.952 0 00-6.824-2.998 12.078 12.078 0 01.665-6.479L12 14z"></path>',
    '<path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path><path d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path>',
    '<path d="M8 21h8m-4-4v4m-5-9a5 5 0 0010 0V5H7v7zm0-5H4a1 1 0 00-1 1v1a3 3 0 003 3h1m10-5h3a1 1 0 011 1v1a3 3 0 01-3 3h-1"></path>',
    '<path d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z"></path>',
    '<path d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"></path>',
    '<path d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z"></path>',
  ];
  return icons[idx % icons.length];
}

function renderHomeMarkup(container, data) {
  store.settings = data.settings || {};
  const stats = data.stats || {};
  const commissionRate = stats.defaultCommissionRate || 10;
  const creatorKeep = 100 - commissionRate;
  const announcement = (data.settings?.announcement_banner || '').trim();
  const isCreatorOrAdmin = store.user?.role === 'creator' || store.user?.role === 'admin';
  const uploadHref = isCreatorOrAdmin ? '#/creator/upload' : '#/become-creator';
  const creatorCtaHref = isCreatorOrAdmin ? '#/creator/overview' : '#/become-creator';
  const creatorCtaLabel = isCreatorOrAdmin ? 'Creator Studio' : 'Become a Creator';

  const quickFormatTiles = [
    {
      title: 'Notes',
      sub: 'Study Guides & PDFs',
      href: '/notes',
      surface:
        'bg-[#eef5ff] hover:bg-[#e2eeff] dark:bg-blue-950/35 dark:hover:bg-blue-950/55 border-blue-200/80 dark:border-blue-900/60',
      iconBg: 'bg-gradient-to-br from-[#3b82f6] to-[#1d63eb]',
      arrowCls: 'text-[#1d4ed8] bg-white/90 dark:bg-blue-900/70 dark:text-blue-200',
      svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"></path>',
    },
    {
      title: 'Lectures',
      sub: 'Video Tutorials',
      href: '/videos',
      surface:
        'bg-[#ebf9f1] hover:bg-[#ddf4e7] dark:bg-emerald-950/35 dark:hover:bg-emerald-950/55 border-emerald-200/80 dark:border-emerald-900/60',
      iconBg: 'bg-gradient-to-br from-[#22c55e] to-[#0ea865]',
      arrowCls: 'text-[#0f7a4b] bg-white/90 dark:bg-emerald-900/70 dark:text-emerald-200',
      svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z"></path><path stroke-linecap="round" stroke-linejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path>',
    },
    {
      title: 'Articles',
      sub: 'Essays & Research',
      href: '/articles',
      surface:
        'bg-[#f3eeff] hover:bg-[#eae0ff] dark:bg-violet-950/35 dark:hover:bg-violet-950/55 border-violet-200/80 dark:border-violet-900/60',
      iconBg: 'bg-gradient-to-br from-[#9353f8] to-[#7432db]',
      arrowCls: 'text-[#6d28d9] bg-white/90 dark:bg-violet-900/70 dark:text-violet-200',
      svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"></path>',
    },
    {
      title: 'Stories',
      sub: 'Short Stories',
      href: '/poems-stories',
      surface:
        'bg-[#fff6e8] hover:bg-[#ffedd4] dark:bg-amber-950/35 dark:hover:bg-amber-950/55 border-amber-200/80 dark:border-amber-900/60',
      iconBg: 'bg-gradient-to-br from-[#fb923c] to-[#ea7b0c]',
      arrowCls: 'text-[#b45309] bg-white/90 dark:bg-amber-900/70 dark:text-amber-200',
      svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"></path>',
    },
    {
      title: 'Poetry',
      sub: 'Poems & Verse',
      href: '/poems-stories',
      surface:
        'bg-[#ffeff5] hover:bg-[#ffe1ec] dark:bg-rose-950/35 dark:hover:bg-rose-950/55 border-rose-200/80 dark:border-rose-900/60',
      iconBg: 'bg-gradient-to-br from-[#f43f7a] to-[#d92363]',
      arrowCls: 'text-[#be185d] bg-white/90 dark:bg-rose-900/70 dark:text-rose-200',
      svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"></path>',
    },
    {
      title: 'Community',
      sub: 'Join & Discuss',
      href: '/creators',
      surface:
        'bg-[#e9f9f9] hover:bg-[#d8f4f4] dark:bg-teal-950/35 dark:hover:bg-teal-950/55 border-teal-200/80 dark:border-teal-900/60',
      iconBg: 'bg-gradient-to-br from-[#14b8b8] to-[#0d9696]',
      arrowCls: 'text-[#0f766e] bg-white/90 dark:bg-teal-900/70 dark:text-teal-200',
      svg: '<path stroke-linecap="round" stroke-linejoin="round" d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z"></path>',
    },
  ];

  const CATEGORY_ICON_COLORS = [
    'text-[#1d4ed8] dark:text-blue-400',
    'text-[#1558b8] dark:text-sky-400',
    'text-[#b45309] dark:text-amber-400',
    'text-[#7c3aed] dark:text-violet-400',
    'text-[#9333ea] dark:text-purple-400',
    'text-[#b45309] dark:text-yellow-400',
  ];

  const renderTrendingSlotHtml = (trendingItems, booting) => {
    if (trendingItems.length) {
      return trendingItems.map(renderHomeTrendingCard).join('');
    }
    if (booting) {
      return Array.from({ length: 4 })
        .map(
          () => `
          <div class="shrink-0 w-[195px] sm:w-[225px] lg:w-auto rounded-2xl bg-white dark:bg-[#0D1629] border border-indigo-100/90 dark:border-slate-800 overflow-hidden flex flex-col animate-pulse">
            <div class="aspect-[16/10] w-full bg-slate-200/75 dark:bg-slate-800"></div>
            <div class="p-2.5 sm:p-3 flex-1 flex flex-col">
              <div class="min-h-[2.45rem] sm:min-h-[2.65rem] mb-2.5 space-y-1.5">
                <div class="h-3.5 w-11/12 bg-slate-200 dark:bg-slate-800 rounded"></div>
                <div class="h-3.5 w-2/3 bg-slate-200 dark:bg-slate-800 rounded"></div>
              </div>
              <div class="pt-2 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
                <div class="h-3 w-16 bg-slate-200 dark:bg-slate-800 rounded"></div>
                <div class="h-[21px] w-11 bg-slate-200 dark:bg-slate-800 rounded-full"></div>
              </div>
            </div>
          </div>`
        )
        .join('');
    }
    return `<p class="col-span-full w-full text-sm text-slate-600 dark:text-slate-400 py-8 text-center bg-white dark:bg-[#111A2E] rounded-2xl">No published resources yet. Be the first to share your notes or video lecture.</p>`;
  };

  const renderCategoriesSlotHtml = (popularCategories, booting) => {
    if (popularCategories.length) {
      return popularCategories
        .map(
          (cat, idx) => `
      <li>
        <a href="/explore?category=${esc(cat.slug)}" class="group w-full flex items-center justify-between gap-2.5 py-2 min-h-[38px] hover:text-[#5a1fd8] dark:hover:text-violet-300 transition-colors">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${CATEGORY_ICON_COLORS[idx % CATEGORY_ICON_COLORS.length]}">
              <svg class="w-4 h-4 sm:w-[18px] sm:h-[18px]" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">${getCategoryIconSvg(idx)}</svg>
            </span>
            <span class="text-sm font-semibold text-[#14143c] dark:text-slate-100 group-hover:text-[#5a1fd8] dark:group-hover:text-violet-300 truncate">${esc(cat.name)}</span>
          </div>
          <span class="w-5 h-5 rounded-full bg-indigo-50 dark:bg-slate-800 text-[#1d4ed8] dark:text-sky-400 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform" aria-hidden="true">
            <svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
          </span>
        </a>
      </li>`
        )
        .join('');
    }
    if (booting) {
      return Array.from({ length: 6 })
        .map(
          () => `
          <li class="flex items-center justify-between gap-2.5 py-2 min-h-[38px] animate-pulse">
            <div class="flex items-center gap-2.5 flex-1 min-w-0">
              <span class="w-7 h-7 rounded-lg bg-slate-200 dark:bg-slate-800 shrink-0"></span>
              <span class="h-3.5 w-32 bg-slate-200 dark:bg-slate-800 rounded"></span>
            </div>
            <span class="w-5 h-5 rounded-full bg-slate-100 dark:bg-slate-800 shrink-0"></span>
          </li>`
        )
        .join('');
    }
    return `<li class="py-3 text-xs text-slate-600 dark:text-slate-400">Categories coming soon.</li>`;
  };

  const popularCategories = (data.categories || []).slice(0, 6);
  const trendingItems = (data.trending || []).slice(0, 4);

  container.innerHTML = `
    <div id="sp-home-root">
      <div id="home-announcement-slot">${
        announcement
          ? `<div class="bg-[#1b1a88] text-white text-xs sm:text-sm py-2 px-4 text-center">
               <div class="max-w-7xl mx-auto">${esc(announcement)}</div>
             </div>`
          : ''
      }</div>

      <!-- Compact Sticky Search Bar when Hero Search scrolls past the Fixed Header (Mobile / Tablet) -->
      <div id="home-sticky-search-bar" class="hidden xl:hidden fixed top-14 sm:top-[68px] inset-x-0 z-30 bg-[#eaf1ff]/95 dark:bg-[#0B1120]/95 backdrop-blur-md border-b border-indigo-100/90 dark:border-slate-800 px-3.5 sm:px-6 py-2 shadow-sm">
        <form id="home-sticky-search-form" class="max-w-2xl mx-auto flex items-center bg-white dark:bg-[#111A2E] border border-indigo-200/80 dark:border-slate-700 rounded-full p-1 shadow-xs">
          <svg class="w-4 h-4 text-slate-600 ml-3 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z"></path></svg>
          <input
            type="search"
            id="home-sticky-search-input"
            aria-label="Search notes, lectures, articles"
            placeholder="Search notes, lectures, articles..."
            class="flex-1 min-w-0 bg-transparent border-0 outline-none focus:outline-none px-2.5 py-1 text-xs sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-800 dark:placeholder:text-slate-300"
          />
          <button
            type="submit"
            class="min-h-[38px] px-4 py-1 text-xs font-bold rounded-full bg-gradient-to-r from-[#5a1fd8] to-[#7429e8] hover:from-[#4a14c4] hover:to-[#6320d4] text-white shadow-xs transition-colors whitespace-nowrap shrink-0"
          >
            Search
          </button>
        </form>
      </div>

      <!-- Sky-Periwinkle Hero + Responsive Home Canvas -->
      <div class="bg-gradient-to-b from-[#dceaff] via-[#eef4ff] to-[#f4f7ff] dark:from-[#0b152b] dark:via-[#0e182e] dark:to-[#0B1120] pt-2 sm:pt-4 lg:pt-5 pb-7 sm:pb-10">
        <div class="max-w-[1440px] mx-auto px-3 sm:px-5 lg:px-8 space-y-3.5 sm:space-y-5">

          <!-- HERO SECTION -->
          <section class="relative rounded-2xl lg:rounded-3xl overflow-hidden border border-indigo-200/75 dark:border-slate-800 shadow-[0_12px_34px_rgba(65,70,165,0.10)] dark:shadow-none bg-gradient-to-br from-[#e2eeff] via-[#d7e8ff] to-[#c7e0ff] dark:from-[#0e1933] dark:via-[#111e3d] dark:to-[#0b152b]">
            ${(() => {
              const heroSrc = getResponsiveImageSources(HOME_HERO_BANNER, 768);
              return `
                <picture class="contents">
                  ${heroSrc?.avifSrcSet ? `<source type="image/avif" srcset="${esc(heroSrc.avifSrcSet)}" sizes="(max-width: 768px) 75vw, 100vw" />` : ''}
                  ${heroSrc?.webpSrcSet ? `<source type="image/webp" srcset="${esc(heroSrc.webpSrcSet)}" sizes="(max-width: 768px) 75vw, 100vw" />` : ''}
                  <img
                    src="${esc(heroSrc?.fallbackSrc || HOME_HERO_BANNER)}"
                    alt="ScholarPress study desk with books, glowing lightbulb, laptop, graduation cap, and globe"
                    width="1280"
                    height="720"
                    loading="eager"
                    fetchpriority="high"
                    decoding="sync"
                    class="absolute right-0 top-0 h-[230px] sm:h-[285px] lg:h-full w-[72%] sm:w-[68%] lg:w-full object-cover object-[84%_center] sm:object-[80%_center] lg:object-right select-none pointer-events-none"
                  />
                </picture>
              `;
            })()}
            <div class="absolute inset-0 bg-gradient-to-r from-[#e6f0ff] via-[#e6f0ff]/95 via-[44%] sm:via-[46%] lg:via-[42%] to-transparent dark:from-[#0c162d] dark:via-[#0d1831]/94 dark:via-[46%] dark:to-[#0d1831]/20 pointer-events-none"></div>
            <div class="lg:hidden absolute inset-x-0 bottom-0 h-32 bg-gradient-to-t from-[#e8f1ff] via-[#e8f1ff]/90 to-transparent dark:from-[#0c162d] dark:via-[#0c162d]/90 dark:to-transparent pointer-events-none"></div>

            <div class="relative z-10 px-3.5 sm:px-7 lg:px-12 pt-4 pb-5 sm:py-8 lg:py-11">
              <div class="inline-flex items-center gap-1.5 text-[11px] sm:text-xs font-bold text-[#14143c] dark:text-slate-100 bg-white/95 dark:bg-slate-900/85 border border-indigo-100 dark:border-slate-700/80 rounded-full px-3 py-1 shadow-sm mb-2.5 sm:mb-4">
                <svg class="w-3.5 h-3.5 sm:w-4 sm:h-4 text-amber-600 dark:text-amber-400 shrink-0" fill="currentColor" viewBox="0 0 20 20"><path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z"></path></svg>
                <span>India's Largest Education Platform</span>
              </div>

              <div class="max-w-[58%] sm:max-w-[56%] lg:max-w-[55%]">
                <h1 class="font-display text-[1.75rem] sm:text-4xl lg:text-[3.4rem] font-extrabold tracking-tight text-[#0f0f4d] dark:text-white leading-[1.06]">
                  Welcome to <br class="sm:hidden" /><span class="text-[#5a1fd8] dark:text-violet-400">ScholarPress</span>
                </h1>
                <p class="text-[15px] sm:text-xl lg:text-[1.75rem] font-bold text-[#14143c] dark:text-slate-100 mt-1 sm:mt-1.5 leading-snug">
                  Learn, Create, Share &amp; Earn
                </p>
                <p class="text-[11.5px] sm:text-sm lg:text-[15px] text-[#2b2b4a] dark:text-slate-300 leading-snug sm:leading-relaxed mt-1.5 sm:mt-2.5 max-w-lg">
                  Explore notes, lectures, articles, poems and stories. Share your knowledge with the world and grow together.
                </p>
              </div>

              <form id="hero-search-form" class="mt-4 sm:mt-6 flex items-center bg-white dark:bg-[#0B1120] border border-indigo-200/80 dark:border-slate-700 rounded-full p-1 shadow-[0_6px_18px_rgba(80,80,160,0.13)] dark:shadow-none w-full lg:max-w-[540px]">
                <svg class="w-4 h-4 sm:w-5 sm:h-5 text-slate-600 dark:text-slate-400 ml-3 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z"></path></svg>
                <input
                  type="search"
                  id="hero-search-input"
                  aria-label="Search for notes, lectures, articles"
                  placeholder="Search for notes, lectures, articles..."
                  class="flex-1 min-w-0 bg-transparent border-0 outline-none focus:outline-none px-2.5 sm:px-3 py-1.5 sm:py-2 text-xs sm:text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-800 dark:placeholder:text-slate-300"
                />
                <button
                  type="submit"
                  class="min-h-[40px] sm:min-h-[44px] px-4 sm:px-7 py-1.5 sm:py-2 text-xs sm:text-sm font-bold rounded-full bg-gradient-to-r from-[#5a1fd8] to-[#7429e8] hover:from-[#4a14c4] hover:to-[#6320d4] text-white shadow-sm transition-colors whitespace-nowrap shrink-0"
                >
                  Search
                </button>
              </form>

              <div class="mt-3 sm:mt-4 grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2.5 sm:gap-3.5 max-w-md sm:max-w-none">
                <a
                  id="home-hero-upload-btn"
                  href="${uploadHref}"
                  class="min-h-[40px] sm:min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-3 sm:px-6 py-2 text-xs sm:text-sm font-bold rounded-full bg-gradient-to-r from-[#5a1fd8] to-[#7429e8] hover:from-[#4a14c4] hover:to-[#6320d4] text-white shadow-[0_8px_18px_rgba(90,31,216,0.28)] transition-colors whitespace-nowrap"
                >
                  <svg class="w-4 h-4 shrink-0" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"></path></svg>
                  <span>Upload Content →</span>
                </a>
                <a
                  href="/explore"
                  class="min-h-[40px] sm:min-h-[44px] inline-flex items-center justify-center gap-1.5 sm:gap-2 px-3 sm:px-6 py-2 text-xs sm:text-sm font-bold rounded-full bg-white/95 hover:bg-white dark:bg-slate-900/90 dark:hover:bg-slate-900 border border-[#5a1fd8]/55 dark:border-violet-400/50 text-[#0f0f4d] dark:text-white shadow-sm transition-colors whitespace-nowrap"
                >
                  <svg class="w-4 h-4 text-[#5a1fd8] dark:text-violet-400 shrink-0" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM9.555 7.168A1 1 0 008 8v4a1 1 0 001.555.832l3-2a1 1 0 000-1.664l-3-2z" clip-rule="evenodd"></path></svg>
                  <span>Explore Resources</span>
                </a>
              </div>
            </div>
          </section>

          <!-- 6-TILE QUICK CATEGORY STRIP -->
          <section aria-label="Quick Categories" class="lg:bg-white lg:dark:bg-[#111A2E] lg:rounded-2xl lg:p-3 lg:border lg:border-indigo-100/90 lg:dark:border-slate-800 lg:shadow-[0_10px_28px_rgba(70,80,160,0.08)] lg:dark:shadow-none">
            <div class="grid grid-cols-2 lg:grid-cols-6 gap-2.5 sm:gap-3">
              ${quickFormatTiles
                .map(
                  (tile) => `
                <a href="${tile.href}" class="group flex items-center gap-2.5 sm:gap-3 rounded-2xl px-2.5 sm:px-3 py-2.5 sm:py-3 border shadow-[0_4px_12px_rgba(70,80,160,0.05)] lg:shadow-none transition-all ${tile.surface}">
                  <div class="w-9 h-9 sm:w-10 sm:h-10 rounded-xl ${tile.iconBg} text-white flex items-center justify-center shrink-0 shadow-sm">
                    <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">${tile.svg}</svg>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="font-bold text-[13px] sm:text-sm text-[#14143c] dark:text-white truncate leading-tight">${tile.title}</div>
                    <div class="text-[10.5px] sm:text-[11px] text-slate-600 dark:text-slate-400 truncate mt-0.5">${tile.sub}</div>
                  </div>
                  <span class="w-6 h-6 rounded-full ${tile.arrowCls} flex items-center justify-center shrink-0 shadow-xs group-hover:translate-x-0.5 transition-transform" aria-hidden="true">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6"></path></svg>
                  </span>
                </a>
              `
                )
                .join('')}
            </div>
          </section>

          <!-- STATS + BECOME A CREATOR STRIP -->
          <section class="bg-white/95 dark:bg-[#111A2E] rounded-2xl border border-indigo-100/90 dark:border-slate-800 shadow-[0_8px_24px_rgba(70,80,160,0.07)] dark:shadow-none overflow-hidden lg:grid lg:grid-cols-12">
            <div class="lg:col-span-7 grid grid-cols-3 lg:grid-cols-4 divide-x divide-indigo-100/90 dark:divide-slate-800">
              <div class="px-2.5 sm:px-4 py-3 sm:py-4 flex items-center justify-center sm:justify-start gap-2 sm:gap-3">
                <div class="w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-[#1d4ed8] dark:text-blue-400 flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="currentColor" viewBox="0 0 20 20"><path d="M9 6a3 3 0 11-6 0 3 3 0 016 0zM17 6a3 3 0 11-6 0 3 3 0 016 0zM12.93 17c.046-.327.07-.66.07-1a6.97 6.97 0 00-1.5-4.33A5 5 0 0119 16v1h-6.07zM6 11a5 5 0 015 5v1H1v-1a5 5 0 015-5z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div id="home-stat-members" class="font-display text-sm sm:text-lg font-extrabold text-[#0f0f4d] dark:text-white tabular-nums leading-tight">${esc(formatCompactCount(stats.registeredMembers))}</div>
                  <div class="text-[10px] sm:text-[11px] text-slate-600 dark:text-slate-400 truncate">Happy Users</div>
                </div>
              </div>
              <div class="px-2.5 sm:px-4 py-3 sm:py-4 flex items-center justify-center sm:justify-start gap-2 sm:gap-3">
                <div class="w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-[#3b5bdb] dark:text-indigo-400 flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h6a1 1 0 100-2H7z" clip-rule="evenodd"></path></svg>
                </div>
                <div class="min-w-0">
                  <div id="home-stat-works" class="font-display text-sm sm:text-lg font-extrabold text-[#0f0f4d] dark:text-white tabular-nums leading-tight">${esc(formatCompactCount(stats.publishedWorks))}</div>
                  <div class="text-[10px] sm:text-[11px] text-slate-600 dark:text-slate-400 truncate">Study Resources</div>
                </div>
              </div>
              <div class="px-2.5 sm:px-4 py-3 sm:py-4 flex items-center justify-center sm:justify-start gap-2 sm:gap-3">
                <div class="w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-sky-50 dark:bg-sky-950/50 text-[#1558b8] dark:text-sky-400 flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="currentColor" viewBox="0 0 20 20"><path d="M13 6a3 3 0 11-6 0 3 3 0 016 0zM18 8a2 2 0 11-4 0 2 2 0 014 0zM14 15a4 4 0 00-8 0v3h8v-3zM6 8a2 2 0 11-4 0 2 2 0 014 0zM16 18v-3a5.972 5.972 0 00-.75-2.906A3.005 3.005 0 0119 15v3h-3zM4.75 12.094A5.973 5.973 0 004 15v3H1v-3a3 3 0 013.75-2.906z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div id="home-stat-creators" class="font-display text-sm sm:text-lg font-extrabold text-[#0f0f4d] dark:text-white tabular-nums leading-tight">${esc(formatCompactCount(stats.activeCreators))}</div>
                  <div class="text-[10px] sm:text-[11px] text-slate-600 dark:text-slate-400 truncate">Active Creators</div>
                </div>
              </div>
              <div class="hidden lg:flex px-4 py-4 items-center gap-3">
                <div class="w-9 h-9 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                  <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 20 20"><path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div id="home-stat-share" class="font-display text-lg font-extrabold text-[#0f0f4d] dark:text-white tabular-nums leading-tight">${creatorKeep}%</div>
                  <div class="text-[11px] text-slate-600 dark:text-slate-400 truncate">Creator Share</div>
                </div>
              </div>
            </div>

            <div class="hidden lg:flex lg:col-span-5 bg-gradient-to-r from-[#2863eb] via-[#4a36dc] to-[#6320df] text-white px-5 py-3.5 items-center justify-between gap-4 rounded-l-full">
              <div class="flex items-center gap-3 min-w-0 pl-1">
                <div class="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                  <svg class="w-6 h-6 text-[#ffc830]" fill="currentColor" viewBox="0 0 24 24"><path d="M19 5h-2V3H7v2H5c-1.1 0-2 .9-2 2v1c0 2.55 1.92 4.63 4.39 4.94.63 1.5 1.98 2.63 3.61 2.96V19H7v2h10v-2h-4v-3.1c1.63-.33 2.98-1.46 3.61-2.96C19.08 12.63 21 10.55 21 8V7c0-1.1-.9-2-2-2zM5 8V7h2v3.82C5.84 10.4 5 9.3 5 8zm14 0c0 1.3-.84 2.4-2 2.82V7h2v1z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div class="font-bold text-sm leading-snug">Share Your Knowledge</div>
                  <div class="text-xs text-indigo-100">Earn from Your Content</div>
                </div>
              </div>
              <a
                id="home-creator-cta-btn"
                href="${creatorCtaHref}"
                class="min-h-[42px] inline-flex items-center justify-center px-5 py-2 rounded-full bg-[#ffc422] hover:bg-[#f2b312] text-[#14143c] font-extrabold text-xs shadow-md transition-colors whitespace-nowrap shrink-0"
              >
                ${creatorCtaLabel} →
              </a>
            </div>
          </section>

          <!-- MAIN SHOWCASE: TRENDING CONTENT + POPULAR CATEGORIES -->
          <section class="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5 items-stretch">
            <div class="lg:col-span-8 xl:col-span-9 lg:bg-white lg:dark:bg-[#111A2E] lg:rounded-2xl lg:border lg:border-indigo-100/90 lg:dark:border-slate-800 lg:shadow-[0_8px_24px_rgba(70,80,160,0.07)] lg:dark:shadow-none lg:p-5">
              <div class="flex items-center justify-between gap-4 mb-3 lg:mb-4">
                <div class="flex items-center gap-2">
                  <span class="text-orange-500 flex items-center justify-center shrink-0">
                    <svg class="w-5 h-5 sm:w-6 sm:h-6" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M12.395 2.553a1 1 0 00-1.45-.385c-.345.23-.614.558-.822.88-.214.33-.403.713-.57 1.116-.334.804-.614 1.768-.84 2.734a31.365 31.365 0 00-.613 3.58 2.64 2.64 0 01-.945-1.067c-.328-.68-.398-1.534-.398-2.654A1 1 0 005.05 6.05 6.981 6.981 0 003 11a7 7 0 1011.95-4.95c-.592-.591-.98-.985-1.348-1.467-.363-.476-.724-1.063-1.207-2.03zM12.12 15.12A3 3 0 017 13s.879.5 2.5.5c0-1 .5-4 1.25-4.5.5 1 .786 1.293 1.371 1.879A2.99 2.99 0 0113 13a2.99 2.99 0 01-.879 2.121z" clip-rule="evenodd"></path></svg>
                  </span>
                  <h2 class="font-display text-lg sm:text-xl font-extrabold text-[#0f0f4d] dark:text-white">Trending Content</h2>
                </div>
                <a href="/explore?sort=popular" class="inline-flex items-center min-h-[40px] px-1 text-xs sm:text-sm font-bold text-[#1d4ed8] dark:text-violet-400 hover:underline whitespace-nowrap shrink-0">
                  View All →
                </a>
              </div>
              <div id="home-trending-slot" class="flex lg:grid lg:grid-cols-4 gap-3 sm:gap-3.5 overflow-x-auto lg:overflow-visible snap-x snap-mandatory pb-1 lg:pb-0 -mx-1 px-1 lg:mx-0 lg:px-0">
                ${renderTrendingSlotHtml(trendingItems, Boolean(data._booting))}
              </div>
            </div>

            <aside class="lg:col-span-4 xl:col-span-3 bg-white dark:bg-[#111A2E] rounded-2xl border border-indigo-100/90 dark:border-slate-800 shadow-[0_8px_24px_rgba(70,80,160,0.07)] dark:shadow-none p-4 sm:p-5 flex flex-col justify-between">
              <div class="flex items-center justify-between gap-3 mb-1.5">
                <h2 class="font-display text-lg sm:text-xl font-extrabold text-[#0f0f4d] dark:text-white">Popular Categories</h2>
                <a href="/categories" class="inline-flex items-center min-h-[36px] px-1 text-xs font-bold text-[#1d4ed8] dark:text-violet-400 hover:underline whitespace-nowrap shrink-0">View All →</a>
              </div>
              <ul id="home-categories-slot" class="divide-y divide-slate-100 dark:divide-slate-800">
                ${renderCategoriesSlotHtml(popularCategories, Boolean(data._booting))}
              </ul>
            </aside>
          </section>
        </div>
      </div>

      <!-- DEEP ROYAL INDIGO TRUST & TAGLINE BAR -->
      <section class="bg-gradient-to-r from-[#17177a] via-[#261fa0] to-[#3421b5] text-white">
        <div class="max-w-[1440px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-6 lg:py-8 xl:py-9">
          <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4 lg:gap-6">
            <div class="grid grid-cols-3 lg:grid-cols-4 gap-2.5 sm:gap-5 flex-1 lg:divide-x lg:divide-white/15">
              <div class="flex items-center gap-2 sm:gap-3">
                <div class="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-white/10 text-sky-300 flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div class="font-bold text-[11px] sm:text-sm leading-tight truncate">Secure &amp; Trusted</div>
                  <div class="text-[9.5px] sm:text-xs text-indigo-100 truncate">Your data is safe</div>
                </div>
              </div>
              <div class="flex items-center gap-2 sm:gap-3 lg:pl-5">
                <div class="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-white/10 text-sky-300 flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div class="font-bold text-[11px] sm:text-sm leading-tight truncate">Instant Access</div>
                  <div class="text-[9.5px] sm:text-xs text-indigo-100 truncate">Read &amp; Watch Anytime</div>
                </div>
              </div>
              <div class="hidden lg:flex items-center gap-3 lg:pl-5">
                <div class="w-10 h-10 rounded-xl bg-white/10 text-sky-300 flex items-center justify-center shrink-0">
                  <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div class="font-bold text-sm leading-tight truncate">Fair Earnings</div>
                  <div id="home-fair-keep" class="text-xs text-indigo-100 truncate">Keep ${creatorKeep}% (${commissionRate}% fee)</div>
                </div>
              </div>
              <div class="flex items-center gap-2 sm:gap-3 lg:pl-5">
                <div class="w-8 h-8 sm:w-10 sm:h-10 rounded-xl bg-white/10 text-sky-300 flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4 sm:w-5 sm:h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M18.364 5.636l-3.536 3.536m0 5.656l3.536 3.536M9.172 9.172L5.636 5.636m3.536 9.192l-3.536 3.536M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-5 0a4 4 0 11-8 0 4 4 0 018 0z"></path></svg>
                </div>
                <div class="min-w-0">
                  <div class="font-bold text-[11px] sm:text-sm leading-tight truncate">24×7 Support</div>
                  <div class="text-[9.5px] sm:text-xs text-indigo-100 truncate">We're here to help</div>
                </div>
              </div>
            </div>

            <div class="flex items-center justify-center lg:justify-end lg:pl-6 lg:border-l lg:border-white/20 shrink-0 pt-2 lg:pt-0 border-t lg:border-t-0 border-white/15">
              <div class="text-center lg:text-right">
                <p class="font-script font-bold text-xl sm:text-2xl text-white leading-tight tracking-tight">
                  Together for a <span class="text-[#ffd23f]">Smarter Education!</span>
                </p>
                <svg class="w-44 h-2.5 mx-auto lg:ml-auto lg:mr-0 mt-1 text-[#ffd23f]" viewBox="0 0 180 10" fill="none"><path d="M3 7C46 2 128 1.5 177 6.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/></svg>
              </div>
            </div>
          </div>
        </div>
      </section>

      <div id="home-personalized-slot"></div>

      <section id="home-latest-feed-slot" class="bg-[#f4f7ff] dark:bg-[#0B1120] py-7 sm:py-9 border-t border-indigo-100/80 dark:border-slate-800/80 min-h-[430px]">
        <div class="max-w-[1440px] mx-auto px-3.5 sm:px-6 lg:px-8">
          <div class="flex items-center justify-between gap-4 mb-4">
            <div>
              <h2 class="font-display text-lg sm:text-xl font-extrabold text-[#0f0f4d] dark:text-white">Latest Publications</h2>
              <p class="text-xs text-slate-600 dark:text-slate-400 mt-0.5">Fresh study notes, PDFs, lectures, and articles from our community.</p>
            </div>
            <a href="/explore" class="inline-flex items-center min-h-[40px] px-1 text-xs sm:text-sm font-bold text-[#1d4ed8] dark:text-violet-400 hover:underline whitespace-nowrap shrink-0">Explore Catalog →</a>
          </div>
          <div id="home-feed-grid" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5"></div>
          <div id="home-feed-skeleton" class="hidden grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5 mt-5">
            ${renderCardSkeletons(4)}
          </div>
          <div id="home-feed-sentinel" class="h-2 w-full" aria-hidden="true"></div>
          <div id="home-feed-footer" class="mt-6 text-center"></div>
        </div>
      </section>
    </div>
  `;

  wireHomeHandlers(data);
}

function hydrateHomeInPlace(data) {
  store.settings = data.settings || {};
  const stats = data.stats || {};
  const commissionRate = stats.defaultCommissionRate || 10;
  const creatorKeep = 100 - commissionRate;
  const announcement = (data.settings?.announcement_banner || '').trim();
  const isCreatorOrAdmin = store.user?.role === 'creator' || store.user?.role === 'admin';
  const uploadHref = isCreatorOrAdmin ? '#/creator/upload' : '#/become-creator';
  const creatorCtaHref = isCreatorOrAdmin ? '#/creator/overview' : '#/become-creator';
  const creatorCtaLabel = isCreatorOrAdmin ? 'Creator Studio →' : 'Become a Creator →';

  const annEl = document.getElementById('home-announcement-slot');
  if (annEl) {
    annEl.innerHTML = announcement
      ? `<div class="bg-[#1b1a88] text-white text-xs sm:text-sm py-2 px-4 text-center"><div class="max-w-7xl mx-auto">${esc(announcement)}</div></div>`
      : '';
  }

  const uploadBtn = document.getElementById('home-hero-upload-btn');
  if (uploadBtn) uploadBtn.setAttribute('href', uploadHref);

  const statMembers = document.getElementById('home-stat-members');
  if (statMembers) statMembers.textContent = formatCompactCount(stats.registeredMembers);
  const statWorks = document.getElementById('home-stat-works');
  if (statWorks) statWorks.textContent = formatCompactCount(stats.publishedWorks);
  const statCreators = document.getElementById('home-stat-creators');
  if (statCreators) statCreators.textContent = formatCompactCount(stats.activeCreators);
  const statShare = document.getElementById('home-stat-share');
  if (statShare) statShare.textContent = `${creatorKeep}%`;

  const creatorBtn = document.getElementById('home-creator-cta-btn');
  if (creatorBtn) {
    creatorBtn.setAttribute('href', creatorCtaHref);
    creatorBtn.textContent = creatorCtaLabel;
  }

  const fairKeep = document.getElementById('home-fair-keep');
  if (fairKeep) fairKeep.textContent = `Keep ${creatorKeep}% (${commissionRate}% fee)`;

  const trendingSlot = document.getElementById('home-trending-slot');
  const trendingItems = (data.trending || []).slice(0, 4);
  if (trendingSlot) {
    trendingSlot.innerHTML = trendingItems.length
      ? trendingItems.map(renderHomeTrendingCard).join('')
      : `<p class="col-span-full w-full text-sm text-slate-600 dark:text-slate-400 py-8 text-center bg-white dark:bg-[#111A2E] rounded-2xl">No published resources yet. Be the first to share your notes or video lecture.</p>`;
  }

  const categoriesSlot = document.getElementById('home-categories-slot');
  const popularCategories = (data.categories || []).slice(0, 6);
  const catColors = [
    'text-[#1d4ed8] dark:text-blue-400',
    'text-[#1558b8] dark:text-sky-400',
    'text-[#b45309] dark:text-amber-400',
    'text-[#7c3aed] dark:text-violet-400',
    'text-[#9333ea] dark:text-purple-400',
    'text-[#b45309] dark:text-yellow-400',
  ];
  if (categoriesSlot) {
    categoriesSlot.innerHTML = popularCategories.length
      ? popularCategories
          .map(
            (cat, idx) => `
          <li>
            <a href="/explore?category=${esc(cat.slug)}" class="group flex items-center justify-between gap-3 py-3 min-h-[44px] hover:text-[#5a1fd8] dark:hover:text-violet-300 transition-colors">
              <div class="flex items-center gap-3 min-w-0">
                <span class="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${catColors[idx % catColors.length]}">
                  <svg class="w-4 h-4 sm:w-[18px] sm:h-[18px]" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">${getCategoryIconSvg(idx)}</svg>
                </span>
                <span class="text-sm font-semibold text-[#14143c] dark:text-slate-100 group-hover:text-[#5a1fd8] dark:group-hover:text-violet-300 truncate">${esc(cat.name)}</span>
              </div>
              <span class="w-5 h-5 rounded-full bg-indigo-50 dark:bg-slate-800 text-[#1d4ed8] dark:text-sky-400 flex items-center justify-center shrink-0 group-hover:translate-x-0.5 transition-transform" aria-hidden="true">
                <svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7"></path></svg>
              </span>
            </a>
          </li>`
          )
          .join('')
      : `<li class="py-4 text-xs text-slate-600 dark:text-slate-400">Categories coming soon.</li>`;
  }

  wireHomeHandlers(data);
}

function wireHomeHandlers(data) {
  if (typeof activeHomeSearchCleanup === 'function') {
    activeHomeSearchCleanup();
    activeHomeSearchCleanup = null;
  }

  const cleanupFns = [];
  const heroForm = document.getElementById('hero-search-form');
  const heroInput = document.getElementById('hero-search-input');
  if (heroForm && heroForm.dataset.spBound !== '1') {
    heroForm.dataset.spBound = '1';
    heroForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = heroInput?.value.trim() || '';
      navigateTo(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore');
    });
  }
  const cleanupHeroSearch = attachLazySmartSearch({
    formEl: heroForm,
    inputEl: heroInput,
    dropdownAlign: 'left',
    minDropdownWidthClass: 'w-full',
  });
  if (typeof cleanupHeroSearch === 'function') cleanupFns.push(cleanupHeroSearch);

  const stickyBar = document.getElementById('home-sticky-search-bar');
  const stickyForm = document.getElementById('home-sticky-search-form');
  const stickyInput = document.getElementById('home-sticky-search-input');
  if (stickyForm && stickyForm.dataset.spBound !== '1') {
    stickyForm.dataset.spBound = '1';
    stickyForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = stickyInput?.value.trim() || '';
      navigateTo(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore');
    });
  }
  const cleanupStickySearch = attachLazySmartSearch({
    formEl: stickyForm,
    inputEl: stickyInput,
    dropdownAlign: 'left',
    minDropdownWidthClass: 'w-full',
  });
  if (typeof cleanupStickySearch === 'function') cleanupFns.push(cleanupStickySearch);

  if (heroForm && stickyBar) {
    const topOffset = window.matchMedia?.('(min-width: 640px)').matches ? 68 : 56;
    if (typeof IntersectionObserver === 'function') {
      const io = new IntersectionObserver(
        (entries) => {
          if (!heroForm.isConnected || !stickyBar.isConnected) {
            io.disconnect();
            return;
          }
          const entry = entries[0];
          const scrolledPastHero = !entry.isIntersecting && entry.boundingClientRect.bottom <= topOffset + 8;
          stickyBar.classList.toggle('hidden', !scrolledPastHero);
        },
        { threshold: 0, rootMargin: `-${topOffset}px 0px 0px 0px` }
      );
      io.observe(heroForm);
      cleanupFns.push(() => io.disconnect());
    } else {
      const onScroll = () => {
        if (!heroForm.isConnected || !stickyBar.isConnected) {
          window.removeEventListener('scroll', onScroll);
          return;
        }
        const rect = heroForm.getBoundingClientRect();
        stickyBar.classList.toggle('hidden', rect.bottom > topOffset);
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      cleanupFns.push(() => window.removeEventListener('scroll', onScroll));
    }
  }

  // Mount cursor-paginated homepage infinite scroll once live catalog data is hydrated
  if (!data._booting) {
    const feedGrid = document.getElementById('home-feed-grid');
    const feedSkel = document.getElementById('home-feed-skeleton');
    const feedSentinel = document.getElementById('home-feed-sentinel');
    const feedFooter = document.getElementById('home-feed-footer');
    if (feedSkel && !feedSkel.children.length) {
      feedSkel.innerHTML = renderCardSkeletons(4);
    }
    if (feedGrid && feedSentinel && feedGrid.dataset.spMounted !== '1') {
      feedGrid.dataset.spMounted = '1';
      const HOME_BATCH_SIZE = 8;
      let homeFeedItems = [];
      const homeSeenIds = new Set();
      let homeCursor = null;
      let homeHasMore = true;
      let homeFetching = false;
      let homeAbort = null;

      const renderHomeFeedFooter = (errMsg = '') => {
        if (!feedFooter) return;
        if (errMsg) {
          feedFooter.innerHTML = `
            <div class="inline-flex flex-col sm:flex-row items-center gap-3 px-5 py-3.5 rounded-xl border border-red-200 dark:border-red-900/70 bg-red-50/70 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
              <span>${esc(errMsg)}</span>
              <button type="button" id="home-feed-retry" class="min-h-[38px] px-4 py-1.5 rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 font-semibold">Retry</button>
            </div>
          `;
          document.getElementById('home-feed-retry')?.addEventListener('click', () => loadHomeBatch());
          return;
        }
        if (!homeHasMore && homeFeedItems.length > 0) {
          feedFooter.innerHTML = `
            <div class="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
              <span>All ${homeFeedItems.length} latest publications loaded · <a href="/explore" class="font-semibold text-[#5a1fd8] dark:text-violet-400 hover:underline">Explore full library</a></span>
            </div>
          `;
          return;
        }
        feedFooter.innerHTML = '';
      };

      const loadHomeBatch = async () => {
        if (homeFetching || !homeHasMore || !feedGrid.isConnected) return;
        homeFetching = true;
        feedSkel?.classList.remove('hidden');
        renderHomeFeedFooter('');
        if (homeAbort) {
          try {
            homeAbort.abort();
          } catch {}
        }
        homeAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;
        try {
          const qs = new URLSearchParams({ sort: 'latest', limit: String(HOME_BATCH_SIZE) });
          if (homeCursor) qs.set('cursor', homeCursor);
          const res = await apiFetch(`/api/catalog/contents?${qs.toString()}`, {
            signal: homeAbort?.signal,
          });
          if (!feedGrid.isConnected) return;
          homeHasMore = Boolean(res.hasMore && res.nextCursor);
          homeCursor = res.nextCursor || null;

          const fresh = [];
          for (const item of res.items || []) {
            if (!homeSeenIds.has(item.id)) {
              homeSeenIds.add(item.id);
              homeFeedItems.push(item);
              fresh.push(item);
            }
          }
          if (fresh.length > 0) {
            feedGrid.insertAdjacentHTML('beforeend', fresh.map(renderContentCard).join(''));
          } else if (homeFeedItems.length === 0 && !homeHasMore) {
            document.getElementById('home-latest-feed-slot')?.classList.remove('min-h-[430px]');
            feedFooter.innerHTML = `<p class="text-xs text-slate-600 dark:text-slate-400">No publications yet.</p>`;
          }
          renderHomeFeedFooter('');
        } catch (err) {
          if (err?.name === 'AbortError' || !feedGrid.isConnected) return;
          renderHomeFeedFooter(err?.message || 'Unable to load latest publications.');
        } finally {
          homeFetching = false;
          feedSkel?.classList.add('hidden');
        }
      };

      if (typeof IntersectionObserver === 'function') {
        const feedIo = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting) && homeHasMore && !homeFetching) {
              loadHomeBatch();
            }
          },
          { root: null, rootMargin: '0px 0px 350px 0px', threshold: 0 }
        );
        feedIo.observe(feedSentinel);
        cleanupFns.push(() => feedIo.disconnect());
      }
      cleanupFns.push(() => {
        if (homeAbort) {
          try {
            homeAbort.abort();
          } catch {}
        }
      });
    }
  }

  activeHomeSearchCleanup = () => {
    for (const fn of cleanupFns) {
      try {
        fn();
      } catch {}
    }
  };
}

const HOME_BOOT_PLACEHOLDER = {
  _booting: true,
  stats: { registeredMembers: 0, publishedWorks: 0, activeCreators: 0, defaultCommissionRate: 10 },
  categories: [],
  trending: [],
  settings: {},
};

async function loadHomePersonalizedSections(isStale = () => false) {
  const slot = document.getElementById('home-personalized-slot');
  if (!slot || !store.user) return;
  try {
    const rec = await apiFetch('/api/recommendations?limit=4');
    if (isStale() || !slot.isConnected) return;
    const cw = Array.isArray(rec.continueWatching) ? rec.continueWatching : [];
    const items = rec.personalized && Array.isArray(rec.items) ? rec.items : [];
    if (cw.length === 0 && items.length === 0) return;

    slot.innerHTML = `
      <div class="bg-[#f4f7ff] dark:bg-[#0B1120] py-7 sm:py-9 border-t border-indigo-100/80 dark:border-slate-800/80">
        <div class="max-w-[1440px] mx-auto px-3.5 sm:px-6 lg:px-8 space-y-8">
          ${
            cw.length > 0
              ? `<div>
                  <div class="flex items-center justify-between gap-4 mb-4">
                    <h2 class="font-display text-lg sm:text-xl font-extrabold text-[#0f0f4d] dark:text-white">Continue Watching</h2>
                    <a href="/explore" class="inline-flex items-center min-h-[40px] px-1 text-xs sm:text-sm font-bold text-[#1d4ed8] dark:text-violet-400 hover:underline">Browse More →</a>
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
                    ${cw.map(renderContentCard).join('')}
                  </div>
                </div>`
              : ''
          }
          ${
            items.length > 0
              ? `<div>
                  <div class="flex items-center justify-between gap-4 mb-4">
                    <h2 class="font-display text-lg sm:text-xl font-extrabold text-[#0f0f4d] dark:text-white">Recommended for You</h2>
                    <a href="/explore?sort=relevant" class="inline-flex items-center min-h-[40px] px-1 text-xs sm:text-sm font-bold text-[#1d4ed8] dark:text-violet-400 hover:underline">Explore All →</a>
                  </div>
                  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
                    ${items.map(renderContentCard).join('')}
                  </div>
                </div>`
              : ''
          }
        </div>
      </div>
    `;
  } catch {}
}

export async function renderHomePage(container, { isStale = () => false } = {}) {
  const hasExistingHomeRoot = Boolean(
    container.querySelector('#home-trending-slot') && container.querySelector('#home-categories-slot')
  );
  const cached = getCachedHomeSnapshot();

  if (cached) {
    if (!store.categories?.length && Array.isArray(cached.categories)) {
      store.categories = cached.categories;
    }
    if (hasExistingHomeRoot) {
      hydrateHomeInPlace(cached);
    } else {
      renderHomeMarkup(container, cached);
    }
    loadHomePersonalizedSections(isStale);
    if (isHomeSnapshotFresh(30_000) && !(typeof window !== 'undefined' && window.__spEarlyHomePromise)) {
      return;
    }
  } else if (hasExistingHomeRoot) {
    wireHomeHandlers(HOME_BOOT_PLACEHOLDER);
  } else {
    renderHomeMarkup(container, HOME_BOOT_PLACEHOLDER);
  }

  try {
    let data = null;
    if (typeof window !== 'undefined' && window.__spEarlyHomePromise) {
      data = await window.__spEarlyHomePromise;
      window.__spEarlyHomePromise = null;
    }
    if (!data) {
      data = await apiFetch('/api/catalog/home');
    }
    saveHomeSnapshot(data);
    if (isStale() || !container.isConnected) return;
    if (!store.categories?.length && Array.isArray(data.categories)) {
      store.categories = data.categories;
    }
    if (cached && JSON.stringify(cached) === JSON.stringify(data)) {
      return;
    }
    if (container.querySelector('#home-trending-slot') && container.querySelector('#home-categories-slot')) {
      hydrateHomeInPlace(data);
    } else {
      renderHomeMarkup(container, data);
    }
    loadHomePersonalizedSections(isStale);
  } catch (err) {
    if (isStale() || !container.isConnected) return;
    if (!cached) {
      container.innerHTML = renderRecoveryCardHtml({
        title: 'Unable to load catalog',
        message: err?.message || 'The server encountered a temporary issue while loading the homepage.',
        retryId: 'home-recovery-retry',
        showRetry: true,
        showBack: true,
        catalogHref: '/explore',
        catalogLabel: 'Browse Catalog',
        homeHref: '/',
      });
      document.getElementById('home-recovery-retry')?.addEventListener('click', () => {
        renderHomePage(container, { isStale });
      });
    }
  }
}

export async function renderExplorePage(container, preset = {}, { isStale = () => false } = {}) {
  cleanupExploreObservers();

  const hashQuery = new URLSearchParams(getRouteQueryString());

  const initialQ = hashQuery.get('q') || '';
  const state = {
    q: initialQ,
    category: hashQuery.get('category') || '',
    subject: hashQuery.get('subject') || '',
    contentType: preset.contentType || hashQuery.get('contentType') || '',
    language: hashQuery.get('language') || 'all',
    pricing: hashQuery.get('pricing') || 'all',
    classLevel: hashQuery.get('classLevel') || 'all',
    chapter: hashQuery.get('chapter') || '',
    topic: hashQuery.get('topic') || '',
    duration: hashQuery.get('duration') || 'all',
    teacher: hashQuery.get('teacher') || '',
    sort: hashQuery.get('sort') || (initialQ ? 'relevant' : 'latest'),
  };

  const pageTitle = preset.title || 'Explore Educational Catalog';
  const pageSubtitle =
    preset.subtitle ||
    'Smart educational search across notes, PDFs, articles, e-books, research papers, video lectures, poems, and stories.';

  const isVideoFeed = state.contentType === 'Video Lectures';
  const cardAspectClass = isVideoFeed ? 'aspect-video' : 'aspect-[4/3]';
  const renderExploreCard = (item, idx = 0) =>
    renderContentCard(item, {
      index: idx,
      aspectClass: cardAspectClass,
      sizes: '(max-width: 640px) 92vw, (max-width: 1024px) 46vw, 380px',
    });

  container.innerHTML = `
    <div class="max-w-7xl mx-auto px-3.5 sm:px-6 lg:px-8 pb-6 sm:pb-8 pt-1 sm:pt-2">
      <!-- Top YouTube-inspired Sticky Search Bar [ ← ] [ Search Query ] [ ⋮ ] + Collapsible Filter Menu -->
      <form id="explore-filter-form" class="sticky top-14 sm:top-[68px] z-30 bg-[#F8FAFC]/95 dark:bg-[#0B1120]/95 backdrop-blur-md py-2.5 -mx-3.5 px-3.5 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8 mb-4 sm:mb-5 border-b border-slate-200/80 dark:border-slate-800/80">
        <div class="flex items-center gap-1.5 sm:gap-2.5 w-full min-w-0">
          <button
            type="button"
            id="ex-back-btn"
            aria-label="Go back"
            title="Back"
            class="w-11 h-11 rounded-full flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </button>

          <div class="flex-1 min-w-0 flex items-center gap-1 h-11 pl-3.5 sm:pl-4 pr-1.5 rounded-full border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E] shadow-xs focus-within:border-[#0F2547] dark:focus-within:border-sky-400 transition-colors">
            <input
              id="ex-q"
              type="search"
              value="${esc(state.q)}"
              placeholder="Search notes, lectures, chapters, topics..."
              aria-label="Search ScholarPress"
              class="flex-1 min-w-0 bg-transparent border-0 outline-none text-sm text-slate-900 dark:text-white placeholder:text-slate-800 dark:placeholder:text-slate-300 py-1"
            />
            <button
              type="submit"
              aria-label="Search"
              title="Search"
              class="w-9 h-9 rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
            </button>
          </div>

          <button
            type="button"
            id="ex-filter-menu-btn"
            aria-label="Search filters"
            aria-haspopup="true"
            aria-expanded="false"
            aria-controls="ex-filter-panel"
            title="Search filters"
            class="relative w-11 h-11 rounded-full flex items-center justify-center text-slate-700 dark:text-slate-200 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition-colors shrink-0"
          >
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="5.5" r="1.75" />
              <circle cx="12" cy="12" r="1.75" />
              <circle cx="12" cy="18.5" r="1.75" />
            </svg>
            <span id="ex-filter-active-dot" class="hidden absolute top-2 right-2 w-2 h-2 rounded-full bg-[#0F2547] dark:bg-sky-400"></span>
          </button>
        </div>

        <!-- Three-Dot Dropdown / Popover Containing All Existing Search Filters -->
        <div
          id="ex-filter-panel"
          role="dialog"
          aria-label="Search filters"
          class="hidden absolute left-3.5 right-3.5 sm:left-auto sm:right-6 lg:right-8 sm:w-[600px] lg:w-[680px] top-full mt-1 z-50 bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-700 rounded-2xl shadow-2xl p-4 sm:p-5 space-y-4 max-h-[76vh] overflow-y-auto overscroll-contain"
        >
          <div class="flex items-center justify-between gap-3 pb-2.5 border-b border-slate-100 dark:border-slate-800">
            <h2 class="font-display text-sm sm:text-base font-semibold text-slate-900 dark:text-white">Search Filters</h2>
            <button
              type="button"
              id="ex-filter-close-btn"
              aria-label="Close filters"
              class="p-1.5 rounded-lg text-slate-600 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24" aria-hidden="true">
                <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label for="ex-category" class="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">Category</label>
              <select id="ex-category" class="w-full min-h-[38px] px-3 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="">All Categories</option>
                ${(Array.isArray(store.categories) ? store.categories : [])
                  .map(
                    (c) => `<option value="${esc(c.slug)}" ${state.category === c.slug ? 'selected' : ''}>${esc(c.name)}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label for="ex-subject" class="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">Subject</label>
              <select id="ex-subject" class="w-full min-h-[38px] px-3 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="">All Subjects</option>
                ${(Array.isArray(store.subjects) ? store.subjects : [])
                  .map(
                    (s) => `<option value="${esc(s.slug)}" ${state.subject === s.slug ? 'selected' : ''}>${esc(s.name)}</option>`
                  )
                  .join('')}
              </select>
            </div>
            <div>
              <label for="ex-type" class="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1">Content Type</label>
              <select id="ex-type" ${preset.lockType ? 'disabled' : ''} class="w-full min-h-[38px] px-3 py-1.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white disabled:opacity-60">
                <option value="">All Formats</option>
                ${CONTENT_TYPES.map(
                  (t) => `<option value="${esc(t)}" ${state.contentType === t ? 'selected' : ''}>${esc(t)}</option>`
                ).join('')}
                ${
                  preset.contentType === 'PoemsAndStories'
                    ? `<option value="PoemsAndStories" selected>Poems &amp; Stories</option>`
                    : ''
                }
                ${
                  preset.contentType === 'StudyMaterials'
                    ? `<option value="StudyMaterials" selected>Study Materials</option>`
                    : ''
                }
              </select>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label for="ex-class" class="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Class / Level</label>
              <select id="ex-class" class="w-full min-h-[38px] px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="all">All Levels</option>
                ${state.classLevel && state.classLevel !== 'all' ? `<option value="${esc(state.classLevel)}" selected>${esc(state.classLevel)}</option>` : ''}
              </select>
            </div>
            <div>
              <label for="ex-language" class="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Language</label>
              <select id="ex-language" class="w-full min-h-[38px] px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="all">All Languages</option>
                ${LANGUAGES.map(
                  (l) => `<option value="${esc(l)}" ${state.language === l ? 'selected' : ''}>${esc(l)}</option>`
                ).join('')}
              </select>
            </div>
            <div>
              <label for="ex-duration" class="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Duration</label>
              <select id="ex-duration" class="w-full min-h-[38px] px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="all" ${state.duration === 'all' ? 'selected' : ''}>Any Duration</option>
                <option value="short" ${state.duration === 'short' ? 'selected' : ''}>Under 10 mins</option>
                <option value="medium" ${state.duration === 'medium' ? 'selected' : ''}>10 – 30 mins</option>
                <option value="long" ${state.duration === 'long' ? 'selected' : ''}>30+ mins</option>
              </select>
            </div>
            <div>
              <label for="ex-teacher" class="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Teacher / Creator</label>
              <select id="ex-teacher" class="w-full min-h-[38px] px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="">All Creators</option>
                ${state.teacher ? `<option value="${esc(state.teacher)}" selected>${esc(state.teacher)}</option>` : ''}
              </select>
            </div>
            <div class="sm:col-span-2 lg:col-span-2">
              <label for="ex-chapter" class="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">Chapter / Topic</label>
              <input id="ex-chapter" type="text" value="${esc(state.chapter || state.topic)}" placeholder="Filter by chapter or topic..."
                class="w-full min-h-[38px] px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white placeholder:text-slate-800 dark:placeholder:text-slate-300" />
            </div>
          </div>

          <div class="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center justify-between gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
            <!-- Interactive Segmented Price Filter -->
            <div class="w-full sm:w-auto grid grid-cols-3 sm:flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#0B1120] rounded-lg" role="group" aria-label="Pricing filter">
              ${[
                { id: 'all', label: 'All' },
                { id: 'free', label: 'Free' },
                { id: 'paid', label: 'Paid' },
              ]
                .map(
                  (opt) => `
                <button type="button" data-pricing="${opt.id}" class="ex-pricing-btn min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-md transition-colors text-center whitespace-nowrap shrink-0 ${
                  state.pricing === opt.id
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }">${opt.label}</button>
              `
                )
                .join('')}
            </div>

            <div class="flex flex-wrap items-center gap-2.5">
              <select id="ex-sort" aria-label="Sort results" class="flex-1 sm:flex-none min-h-[38px] px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-slate-900 dark:text-white">
                <option value="relevant" ${state.sort === 'relevant' ? 'selected' : ''}>Most Relevant</option>
                <option value="latest" ${state.sort === 'latest' ? 'selected' : ''}>Latest Uploads</option>
                <option value="popular" ${state.sort === 'popular' ? 'selected' : ''}>Most Popular</option>
                <option value="highest_rated" ${state.sort === 'highest_rated' ? 'selected' : ''}>Highest Rated</option>
                <option value="price_asc" ${state.sort === 'price_asc' ? 'selected' : ''}>Price: Low to High</option>
                <option value="price_desc" ${state.sort === 'price_desc' ? 'selected' : ''}>Price: High to Low</option>
              </select>
              <button type="submit" id="ex-apply-btn" class="min-h-[38px] px-4 py-1.5 text-xs font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 transition-colors whitespace-nowrap shrink-0">
                Apply
              </button>
              <button type="button" id="ex-reset-btn" class="min-h-[38px] px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white whitespace-nowrap shrink-0">
                Reset
              </button>
            </div>
          </div>
        </div>
      </form>

      <div class="mb-3">
        <h1 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">${esc(pageTitle)}</h1>
        <p class="text-xs sm:text-sm text-slate-600 dark:text-slate-400 mt-0.5">${esc(pageSubtitle)}</p>
      </div>

      <div id="explore-results-meta" class="min-h-[1.25rem] text-xs text-slate-600 dark:text-slate-400 mb-4 tabular-nums">Loading publications...</div>
      <div id="explore-virtual-top" aria-hidden="true"></div>
      <div id="explore-results-grid" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6"></div>
      <div id="explore-virtual-bottom" aria-hidden="true"></div>
      <div id="explore-batch-skeleton" class="hidden grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6 mt-6">
        ${renderCardSkeletons(3, cardAspectClass)}
      </div>
      <!-- Proactive IntersectionObserver sentinel (prefetches 700px before reaching end) -->
      <div id="explore-scroll-sentinel" class="h-2 w-full" aria-hidden="true"></div>
      <div id="explore-feed-footer" class="mt-8 text-center"></div>
      <div id="explore-external-slot" class="mt-10"></div>
    </div>
  `;

  const grid = document.getElementById('explore-results-grid');
  const topSpacer = document.getElementById('explore-virtual-top');
  const bottomSpacer = document.getElementById('explore-virtual-bottom');
  const meta = document.getElementById('explore-results-meta');
  const batchSkeleton = document.getElementById('explore-batch-skeleton');
  const sentinel = document.getElementById('explore-scroll-sentinel');
  const feedFooter = document.getElementById('explore-feed-footer');
  const externalSlot = document.getElementById('explore-external-slot');
  if (!grid || !sentinel) return;

  const BATCH_SIZE = 10;
  const VIRTUALIZE_THRESHOLD = 48;
  const ESTIMATED_ROW_HEIGHT = 415;
  const BUFFER_ROWS = 3;

  let loadedItems = [];
  let seenIds = new Set();
  let nextCursor = null;
  let hasMore = true;
  let totalCount = null;
  let lastHistoryEntryId = null;
  let lastParsedIntent = null;
  let isFetching = false;
  let activeFetchId = 0;
  let activeAbort = null;
  let lastVirtRange = '';
  let rafVirtPending = false;

  const getCacheKey = () =>
    JSON.stringify({
      route: getCurrentUrlKey().split('?')[0],
      q: state.q,
      category: state.category,
      subject: state.subject,
      contentType: state.contentType,
      language: state.language,
      pricing: state.pricing,
      classLevel: state.classLevel,
      chapter: state.chapter,
      topic: state.topic,
      duration: state.duration,
      teacher: state.teacher,
      sort: state.sort,
    });

  const getGridCols = () => {
    const w = window.innerWidth;
    if (w >= 1024) return 3;
    if (w >= 640) return 2;
    return 1;
  };

  const populateDynamicFacets = (facets) => {
    if (!facets) return;
    const classSel = document.getElementById('ex-class');
    if (classSel && Array.isArray(facets.classLevels) && facets.classLevels.length > 0) {
      const current = state.classLevel || 'all';
      classSel.innerHTML = `<option value="all">All Levels</option>${facets.classLevels
        .map((cl) => `<option value="${esc(cl)}" ${current === cl ? 'selected' : ''}>${esc(cl)}</option>`)
        .join('')}`;
    }
    const teacherSel = document.getElementById('ex-teacher');
    if (teacherSel && Array.isArray(facets.teachers) && facets.teachers.length > 0) {
      const currentT = state.teacher || '';
      teacherSel.innerHTML = `<option value="">All Creators</option>${facets.teachers
        .map(
          (t) =>
            `<option value="${esc(t.name)}" ${
              currentT === t.name || currentT === String(t.id) ? 'selected' : ''
            }>${esc(t.name)}</option>`
        )
        .join('')}`;
    }
  };

  const renderExternalVideosSection = (extVideos) => {
    if (!externalSlot) return;
    if (!Array.isArray(extVideos) || extVideos.length === 0) {
      externalSlot.innerHTML = '';
      return;
    }
    externalSlot.innerHTML = `
      <section class="pt-8 border-t border-slate-200 dark:border-slate-800">
        <div class="flex items-center justify-between gap-4 mb-4">
          <div>
            <h2 class="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-white">External Educational Videos</h2>
            <p class="text-xs text-slate-600 dark:text-slate-400">Supplementary external video lectures matched to your topic.</p>
          </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
          ${extVideos
            .map(
              (ev) => `
            <a href="${esc(ev.watchUrl)}" target="_blank" rel="noopener noreferrer" class="group bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden flex flex-col hover:border-slate-300 dark:hover:border-slate-700 transition-colors">
              <div class="aspect-video bg-slate-100 dark:bg-slate-900 overflow-hidden">
                <img src="${esc(ev.thumbnailUrl)}" alt="${esc(ev.title)}" width="480" height="270" loading="lazy" decoding="async" class="w-full h-full object-cover group-hover:scale-[1.02] transition-transform" />
              </div>
              <div class="p-4 flex-1 flex flex-col">
                <div class="text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">${esc(ev.sourceLabel || 'External Educational Video')}</div>
                <div class="font-display text-sm font-semibold text-slate-900 dark:text-white line-clamp-2 mb-2 flex-1">${esc(ev.title)}</div>
                <div class="text-xs text-slate-600 dark:text-slate-400 truncate">${esc(ev.channelTitle)} ↗</div>
              </div>
            </a>`
            )
            .join('')}
        </div>
      </section>
    `;
  };

  const updateMetaText = () => {
    if (!meta) return;
    const intentHints = [];
    if (lastParsedIntent?.classLevel) intentHints.push(lastParsedIntent.classLevel);
    if (lastParsedIntent?.chapterOrder) intentHints.push(`Chapter ${lastParsedIntent.chapterOrder}`);
    if (lastParsedIntent?.studyLabelHint) intentHints.push(lastParsedIntent.studyLabelHint);
    if (lastParsedIntent?.languageHint) intentHints.push(lastParsedIntent.languageHint);

    const intentSuffix =
      intentHints.length > 0 ? ` · Understood: ${intentHints.join(', ')}` : '';

    if (totalCount !== null) {
      meta.textContent = `Showing ${loadedItems.length} of ${totalCount} matching ${
        totalCount === 1 ? 'publication' : 'publications'
      }${intentSuffix}`;
    } else if (loadedItems.length > 0) {
      meta.textContent = `Loaded ${loadedItems.length} publications${intentSuffix}`;
    } else {
      meta.textContent = '';
    }
  };

  const renderFeedFooter = (errorMsg = '') => {
    if (!feedFooter) return;
    if (errorMsg) {
      feedFooter.innerHTML = `
        <div class="inline-flex flex-col sm:flex-row items-center gap-3 px-5 py-3.5 rounded-xl border border-red-200 dark:border-red-900/70 bg-red-50/70 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-300">
          <span>${esc(errorMsg)}</span>
          <button type="button" id="ex-retry-batch" class="px-3.5 py-1.5 rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 font-semibold">Retry</button>
        </div>
      `;
      document.getElementById('ex-retry-batch')?.addEventListener('click', () => loadNextBatch());
      return;
    }
    if (!hasMore && loadedItems.length > 0) {
      feedFooter.innerHTML = `
        <div class="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-400">
          <span>You've reached the end — all ${loadedItems.length} ${loadedItems.length === 1 ? 'publication' : 'publications'} loaded.</span>
        </div>
      `;
      return;
    }
    if (hasMore && loadedItems.length > 0) {
      feedFooter.innerHTML = `
        <button type="button" id="ex-load-more-btn" class="min-h-[42px] px-5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E] text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors">
          Load More Resources
        </button>
      `;
      document.getElementById('ex-load-more-btn')?.addEventListener('click', () => loadNextBatch(false));
      return;
    }
    feedFooter.innerHTML = '';
  };

  // Windowed DOM virtualization activates automatically for very long feeds (>48 items)
  // keeping DOM size bounded while preserving smooth continuous scrolling.
  const renderVirtualizedWindow = (force = false) => {
    if (loadedItems.length <= VIRTUALIZE_THRESHOLD) {
      if (topSpacer) topSpacer.style.height = '0px';
      if (bottomSpacer) bottomSpacer.style.height = '0px';
      if (force) {
        grid.innerHTML = loadedItems.map((it, idx) => renderExploreCard(it, idx)).join('');
      }
      return;
    }

    // Batch all layout reads before any DOM style writes to prevent forced reflow
    const cols = getGridCols();
    const scrollY = window.scrollY;
    const viewportH = window.innerHeight || 800;
    const anchorRect = (topSpacer || grid).getBoundingClientRect();
    const gridTopDoc = anchorRect.top + scrollY;
    const relScrollTop = Math.max(0, scrollY - gridTopDoc);

    const totalRows = Math.ceil(loadedItems.length / cols);
    const firstVisibleRow = Math.floor(relScrollTop / ESTIMATED_ROW_HEIGHT);
    const visibleRowCount = Math.ceil(viewportH / ESTIMATED_ROW_HEIGHT);
    const startRow = Math.max(0, firstVisibleRow - BUFFER_ROWS);
    const endRow = Math.min(totalRows, firstVisibleRow + visibleRowCount + BUFFER_ROWS);

    const rangeKey = `${cols}:${startRow}:${endRow}:${loadedItems.length}`;
    if (!force && rangeKey === lastVirtRange) return;
    lastVirtRange = rangeKey;

    const startIdx = startRow * cols;
    const endIdx = Math.min(loadedItems.length, endRow * cols);
    if (topSpacer) topSpacer.style.height = `${startRow * ESTIMATED_ROW_HEIGHT}px`;
    if (bottomSpacer) bottomSpacer.style.height = `${Math.max(0, (totalRows - endRow) * ESTIMATED_ROW_HEIGHT)}px`;
    grid.innerHTML = loadedItems
      .slice(startIdx, endIdx)
      .map((it, offsetIdx) => renderExploreCard(it, startIdx + offsetIdx))
      .join('');
  };

  let persistTimer = null;
  const persistCurrentState = () => {
    saveExploreFeedState(getCacheKey(), {
      items: loadedItems,
      nextCursor,
      hasMore,
      totalCount,
      lastParsedIntent,
      scrollY: window.scrollY,
    });
  };
  const schedulePersistState = () => {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistCurrentState();
    }, 250);
  };

  const onWindowScrollOrResize = () => {
    schedulePersistState();
    if (loadedItems.length <= VIRTUALIZE_THRESHOLD) return;
    if (rafVirtPending) return;
    rafVirtPending = true;
    requestAnimationFrame(() => {
      rafVirtPending = false;
      renderVirtualizedWindow(false);
    });
  };

  async function loadNextBatch(isInitial = false) {
    if (isFetching || (!isInitial && !hasMore)) return;
    isFetching = true;
    const myFetchId = ++activeFetchId;

    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {}
    }
    activeAbort = typeof AbortController !== 'undefined' ? new AbortController() : null;

    if (isInitial) {
      if (topSpacer) topSpacer.style.height = '0px';
      if (bottomSpacer) bottomSpacer.style.height = '0px';
      grid.innerHTML = renderCardSkeletons(6, cardAspectClass);
      batchSkeleton?.classList.add('hidden');
      renderFeedFooter('');
      renderExternalVideosSection([]);
    } else {
      batchSkeleton?.classList.remove('hidden');
      renderFeedFooter('');
    }

    try {
      const qs = new URLSearchParams();
      if (state.q) qs.set('q', state.q);
      if (state.category) qs.set('category', state.category);
      if (state.subject) qs.set('subject', state.subject);
      if (state.contentType) qs.set('contentType', state.contentType);
      if (state.language && state.language !== 'all') qs.set('language', state.language);
      if (state.pricing && state.pricing !== 'all') qs.set('pricing', state.pricing);
      if (state.classLevel && state.classLevel !== 'all') qs.set('classLevel', state.classLevel);
      if (state.chapter) qs.set('chapter', state.chapter);
      if (state.topic) qs.set('topic', state.topic);
      if (state.duration && state.duration !== 'all') qs.set('duration', state.duration);
      if (state.teacher) qs.set('teacher', state.teacher);
      qs.set('sort', state.sort);
      qs.set('limit', String(BATCH_SIZE));
      if (!isInitial && nextCursor) {
        qs.set('cursor', nextCursor);
      }

      const res = await apiFetch(`/api/catalog/contents?${qs.toString()}`, {
        signal: activeAbort?.signal,
      });

      if (myFetchId !== activeFetchId || isStale() || !grid.isConnected) return;

      if (typeof res.total === 'number') {
        totalCount = res.total;
      }
      if (res.historyEntryId) {
        lastHistoryEntryId = res.historyEntryId;
      }
      if (res.parsedIntent) {
        lastParsedIntent = res.parsedIntent;
      }
      if (res.facets) {
        populateDynamicFacets(res.facets);
      }
      if (isInitial && Array.isArray(res.externalVideos)) {
        renderExternalVideosSection(res.externalVideos);
      }

      hasMore = Boolean(res.hasMore && res.nextCursor);
      nextCursor = res.nextCursor || null;

      const freshItems = [];
      for (const item of res.items || []) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          loadedItems.push(item);
          freshItems.push(item);
        }
      }

      updateMetaText();

      if (isInitial && loadedItems.length === 0) {
        const altQueries = Array.isArray(res.alternativeQueries) ? res.alternativeQueries : [];
        const relRecs = Array.isArray(res.relatedRecommendations) ? res.relatedRecommendations : [];
        grid.innerHTML = `
          <div class="col-span-full bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-8 sm:p-10 text-center space-y-4">
            <h3 class="font-display text-xl font-semibold text-slate-900 dark:text-white">No exact match found</h3>
            <p class="text-sm text-slate-600 dark:text-slate-400 max-w-lg mx-auto">
              We couldn't find an exact match for your current query and filters.
            </p>
            ${
              altQueries.length > 0
                ? `<div class="flex flex-wrap items-center justify-center gap-2 pt-1 text-xs">
                     <span class="text-slate-600 dark:text-slate-400">Try searching:</span>
                     ${altQueries
                       .map(
                         (aq) =>
                           `<button type="button" data-alt-q="${esc(aq)}" class="ex-alt-q px-3 py-1.5 rounded-lg border border-indigo-200 dark:border-slate-700 bg-indigo-50/60 dark:bg-slate-800 text-[#3a1fc7] dark:text-sky-300 font-medium hover:bg-indigo-100 dark:hover:bg-slate-700">${esc(aq)}</button>`
                       )
                       .join('')}
                   </div>`
                : ''
            }
            <div>
              <button type="button" id="ex-empty-reset" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950">Clear All Filters</button>
            </div>
          </div>
          ${
            relRecs.length > 0
              ? `<div class="col-span-full pt-4 space-y-4">
                   <h3 class="font-display text-lg font-semibold text-slate-900 dark:text-white">Closest Related Educational Resources</h3>
                   <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                     ${relRecs.map(renderContentCard).join('')}
                   </div>
                 </div>`
              : ''
          }
        `;
        document.getElementById('ex-empty-reset')?.addEventListener('click', () => {
          document.getElementById('ex-reset-btn')?.click();
        });
        grid.querySelectorAll('.ex-alt-q').forEach((btn) => {
          btn.addEventListener('click', () => {
            const qText = btn.dataset.altQ || '';
            state.q = qText;
            state.sort = 'relevant';
            const qEl = document.getElementById('ex-q');
            const sortEl = document.getElementById('ex-sort');
            if (qEl) qEl.value = qText;
            if (sortEl) sortEl.value = 'relevant';
            resetAndFetch();
          });
        });
        renderFeedFooter('');
        return;
      }

      if (loadedItems.length > VIRTUALIZE_THRESHOLD) {
        renderVirtualizedWindow(true);
      } else if (isInitial) {
        grid.innerHTML = loadedItems.map((it, idx) => renderExploreCard(it, idx)).join('');
      } else if (freshItems.length > 0) {
        const startOffset = loadedItems.length - freshItems.length;
        grid.insertAdjacentHTML(
          'beforeend',
          freshItems.map((it, i) => renderExploreCard(it, startOffset + i)).join('')
        );
      }

      renderFeedFooter('');
      persistCurrentState();
    } catch (err) {
      if (err?.name === 'AbortError' || myFetchId !== activeFetchId || isStale() || !grid.isConnected) return;
      if (isInitial) {
        grid.innerHTML = `<div class="col-span-full">${renderRecoveryCardHtml({
          title: 'Unable to load catalog',
          message: err?.message || 'The server could not load publications right now.',
          retryId: 'ex-recovery-retry',
          showRetry: true,
          showBack: true,
          catalogHref: '',
          homeHref: '/',
        })}</div>`;
        document.getElementById('ex-recovery-retry')?.addEventListener('click', () => resetAndFetch());
      } else {
        renderFeedFooter(err.message || 'Could not load more publications.');
      }
    } finally {
      if (myFetchId === activeFetchId) {
        isFetching = false;
        batchSkeleton?.classList.add('hidden');
      }
    }
  }

  function resetAndFetch() {
    loadedItems = [];
    seenIds = new Set();
    nextCursor = null;
    hasMore = true;
    totalCount = null;
    lastVirtRange = '';
    isFetching = false;
    loadNextBatch(true);
  }

  const observer =
    typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting) && hasMore && !isFetching && loadedItems.length > 0) {
              loadNextBatch(false);
            }
          },
          { root: null, rootMargin: '0px 0px 700px 0px', threshold: 0 }
        )
      : null;
  observer?.observe(sentinel);

  const exFilterForm = document.getElementById('explore-filter-form');
  const exQInput = document.getElementById('ex-q');
  const exBackBtn = document.getElementById('ex-back-btn');
  const filterMenuBtn = document.getElementById('ex-filter-menu-btn');
  const filterPanel = document.getElementById('ex-filter-panel');
  const filterCloseBtn = document.getElementById('ex-filter-close-btn');
  const filterActiveDot = document.getElementById('ex-filter-active-dot');

  const updateFilterActiveDot = () => {
    if (!filterActiveDot) return;
    const hasActive = Boolean(
      state.category ||
        state.subject ||
        (!preset.lockType && state.contentType) ||
        (state.language && state.language !== 'all') ||
        (state.pricing && state.pricing !== 'all') ||
        (state.classLevel && state.classLevel !== 'all') ||
        state.chapter ||
        state.topic ||
        (state.duration && state.duration !== 'all') ||
        state.teacher ||
        (state.sort && state.sort !== (state.q ? 'relevant' : 'latest'))
    );
    filterActiveDot.classList.toggle('hidden', !hasActive);
  };

  const syncExploreHashUrl = () => {
    try {
      const qs = new URLSearchParams();
      if (state.q) qs.set('q', state.q);
      if (state.category) qs.set('category', state.category);
      if (state.subject) qs.set('subject', state.subject);
      if (!preset.lockType && state.contentType) qs.set('contentType', state.contentType);
      if (state.language && state.language !== 'all') qs.set('language', state.language);
      if (state.pricing && state.pricing !== 'all') qs.set('pricing', state.pricing);
      if (state.classLevel && state.classLevel !== 'all') qs.set('classLevel', state.classLevel);
      if (state.chapter) qs.set('chapter', state.chapter);
      if (state.topic) qs.set('topic', state.topic);
      if (state.duration && state.duration !== 'all') qs.set('duration', state.duration);
      if (state.teacher) qs.set('teacher', state.teacher);
      if (state.sort && state.sort !== (state.q ? 'relevant' : 'latest')) qs.set('sort', state.sort);

      if (window.location.hash.startsWith('#/')) {
        const basePath = (window.location.hash.split('?')[0] || '#/explore') || '#/explore';
        const nextHash = `${basePath}${qs.toString() ? `?${qs.toString()}` : ''}`;
        if (window.location.hash !== nextHash) {
          window.history.replaceState(null, '', nextHash);
        }
      } else {
        const basePath = window.location.pathname.replace(/\/+$/, '') || '/explore';
        const nextUrl = `${basePath}${qs.toString() ? `?${qs.toString()}` : ''}`;
        const currUrl = `${window.location.pathname || '/'}${window.location.search || ''}`;
        if (currUrl !== nextUrl) {
          window.history.replaceState(null, '', nextUrl);
        }
      }
    } catch {}
  };

  const setFilterMenuOpen = (open) => {
    if (!filterPanel || !filterMenuBtn) return;
    filterPanel.classList.toggle('hidden', !open);
    filterMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  exBackBtn?.addEventListener('click', () => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      navigateTo('/');
    }
  });

  let cleanupExploreSmartSearch = null;

  filterMenuBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isClosed = filterPanel?.classList.contains('hidden');
    if (isClosed) {
      exQInput?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    }
    setFilterMenuOpen(Boolean(isClosed));
  });

  filterCloseBtn?.addEventListener('click', () => setFilterMenuOpen(false));
  exQInput?.addEventListener('focus', () => setFilterMenuOpen(false));

  const onExploreDocClick = (e) => {
    if (!filterPanel || filterPanel.classList.contains('hidden')) return;
    if (!filterPanel.contains(e.target) && !filterMenuBtn?.contains(e.target)) {
      setFilterMenuOpen(false);
    }
  };
  const onExploreDocKeyDown = (e) => {
    if (e.key === 'Escape' && filterPanel && !filterPanel.classList.contains('hidden')) {
      setFilterMenuOpen(false);
    }
  };
  document.addEventListener('click', onExploreDocClick);
  document.addEventListener('keydown', onExploreDocKeyDown);

  window.addEventListener('scroll', onWindowScrollOrResize, { passive: true });
  window.addEventListener('resize', onWindowScrollOrResize, { passive: true });

  activeExploreCleanup = () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    persistCurrentState();
    observer?.disconnect();
    window.removeEventListener('scroll', onWindowScrollOrResize);
    window.removeEventListener('resize', onWindowScrollOrResize);
    document.removeEventListener('click', onExploreDocClick);
    document.removeEventListener('keydown', onExploreDocKeyDown);
    if (typeof cleanupExploreSmartSearch === 'function') {
      cleanupExploreSmartSearch();
      cleanupExploreSmartSearch = null;
    }
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {}
    }
  };

  let searchDebounceTimer = null;
  const origCleanupExplore = activeExploreCleanup;
  activeExploreCleanup = () => {
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    origCleanupExplore?.();
  };

  // Track search result clicks for logged-in personalization history
  grid.addEventListener('click', (e) => {
    const card = e.target.closest('article[data-content-id]');
    if (card && store.user && lastHistoryEntryId) {
      const contentId = Number(card.dataset.contentId);
      if (contentId > 0) {
        apiFetch('/api/search/history/click', {
          method: 'POST',
          body: { historyId: lastHistoryEntryId, contentId },
        }).catch(() => {});
      }
    }
  });

  cleanupExploreSmartSearch = attachLazySmartSearch({
    formEl: exFilterForm,
    inputEl: exQInput,
    dropdownAlign: 'left',
    minDropdownWidthClass: 'w-full',
    onSelectQuery: (qText) => {
      if (searchDebounceTimer) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      state.q = qText;
      if (qText && state.sort === 'latest') {
        state.sort = 'relevant';
        const sortEl = document.getElementById('ex-sort');
        if (sortEl) sortEl.value = 'relevant';
      }
      setFilterMenuOpen(false);
      updateFilterActiveDot();
      syncExploreHashUrl();
      resetAndFetch();
    },
  });

  exQInput?.addEventListener('input', () => {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      const nextQ = exQInput.value.trim();
      if (nextQ === state.q) return;
      state.q = nextQ;
      state.sort = nextQ ? 'relevant' : 'latest';
      const sortEl = document.getElementById('ex-sort');
      if (sortEl) sortEl.value = state.sort;
      updateFilterActiveDot();
      syncExploreHashUrl();
      resetAndFetch();
    }, 320);
  });

  exFilterForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    state.q = exQInput?.value.trim() || '';
    state.category = document.getElementById('ex-category')?.value || '';
    state.subject = document.getElementById('ex-subject')?.value || '';
    if (!preset.lockType) {
      state.contentType = document.getElementById('ex-type')?.value || '';
    }
    state.language = document.getElementById('ex-language')?.value || 'all';
    state.classLevel = document.getElementById('ex-class')?.value || 'all';
    state.duration = document.getElementById('ex-duration')?.value || 'all';
    state.teacher = document.getElementById('ex-teacher')?.value || '';
    state.chapter = document.getElementById('ex-chapter')?.value.trim() || '';
    state.sort = document.getElementById('ex-sort')?.value || (state.q ? 'relevant' : 'latest');
    if (e.submitter?.id === 'ex-apply-btn') {
      setFilterMenuOpen(false);
    }
    updateFilterActiveDot();
    syncExploreHashUrl();
    resetAndFetch();
  });

  ['ex-sort', 'ex-category', 'ex-subject', 'ex-type', 'ex-class', 'ex-language', 'ex-duration', 'ex-teacher'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => {
      exFilterForm?.dispatchEvent(new Event('submit', { cancelable: true }));
    });
  });

  document.querySelectorAll('.ex-pricing-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.pricing = btn.dataset.pricing;
      document.querySelectorAll('.ex-pricing-btn').forEach((b) => {
        const active = b.dataset.pricing === state.pricing;
        b.className = `ex-pricing-btn min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-md transition-colors text-center whitespace-nowrap shrink-0 ${
          active
            ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
            : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
        }`;
      });
      updateFilterActiveDot();
      syncExploreHashUrl();
      resetAndFetch();
    });
  });

  document.getElementById('ex-reset-btn')?.addEventListener('click', () => {
    state.q = '';
    state.category = '';
    state.subject = '';
    if (!preset.lockType) state.contentType = '';
    state.language = 'all';
    state.pricing = 'all';
    state.classLevel = 'all';
    state.chapter = '';
    state.topic = '';
    state.duration = 'all';
    state.teacher = '';
    state.sort = 'latest';
    if (exQInput) exQInput.value = '';
    const resetIds = [
      ['ex-category', ''],
      ['ex-subject', ''],
      ['ex-language', 'all'],
      ['ex-class', 'all'],
      ['ex-duration', 'all'],
      ['ex-teacher', ''],
      ['ex-chapter', ''],
      ['ex-sort', 'latest'],
    ];
    for (const [id, val] of resetIds) {
      const el = document.getElementById(id);
      if (el) el.value = val;
    }
    if (!preset.lockType) {
      const tEl = document.getElementById('ex-type');
      if (tEl) tEl.value = '';
    }
    document.querySelectorAll('.ex-pricing-btn').forEach((b) => {
      const active = b.dataset.pricing === 'all';
      b.className = `ex-pricing-btn min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-md transition-colors text-center whitespace-nowrap shrink-0 ${
        active
          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-sm'
          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
      }`;
    });
    updateFilterActiveDot();
    syncExploreHashUrl();
    setFilterMenuOpen(false);
    resetAndFetch();
  });

  updateFilterActiveDot();

  // Lazily populate Explore category/subject filter dropdowns without blocking cards
  if (!store.categories?.length || !store.subjects?.length) {
    ensureCatalogCategories().then(() => {
      if (isStale() || !grid.isConnected) return;
      const catSel = document.getElementById('ex-category');
      if (catSel && Array.isArray(store.categories) && store.categories.length > 0) {
        catSel.innerHTML = `<option value="">All Categories</option>${store.categories
          .map((c) => `<option value="${esc(c.slug)}" ${state.category === c.slug ? 'selected' : ''}>${esc(c.name)}</option>`)
          .join('')}`;
      }
      const subSel = document.getElementById('ex-subject');
      if (subSel && Array.isArray(store.subjects) && store.subjects.length > 0) {
        subSel.innerHTML = `<option value="">All Subjects</option>${store.subjects
          .map((s) => `<option value="${esc(s.slug)}" ${state.subject === s.slug ? 'selected' : ''}>${esc(s.name)}</option>`)
          .join('')}`;
      }
    });
  }

  // Instant restore when navigating Back to Explore (preserves loaded batches + exact scroll position!)
  const cachedFeed = getExploreFeedState(getCacheKey());
  if (cachedFeed && cachedFeed.items?.length > 0) {
    loadedItems = [...cachedFeed.items];
    seenIds = new Set(loadedItems.map((i) => i.id));
    nextCursor = cachedFeed.nextCursor;
    hasMore = cachedFeed.hasMore;
    totalCount = cachedFeed.totalCount;
    lastParsedIntent = cachedFeed.lastParsedIntent || null;
    updateMetaText();
    renderVirtualizedWindow(true);
    renderFeedFooter('');
    if (cachedFeed.scrollY > 0) {
      requestAnimationFrame(() => {
        try {
          window.scrollTo({ top: cachedFeed.scrollY, behavior: 'instant' });
        } catch {
          window.scrollTo(0, cachedFeed.scrollY);
        }
      });
    }
    return;
  }

  await loadNextBatch(true);
}

export async function renderCategoriesPage(container, { isStale = () => false } = {}) {
  container.innerHTML = `<div class="max-w-7xl mx-auto px-4 py-12 text-sm text-slate-600 dark:text-slate-400">Loading categories...</div>`;
  try {
    const data = await apiFetch('/api/catalog/categories');
    const categoryList = Array.isArray(data?.categories) ? data.categories : [];
    store.categories = categoryList;
    if (isStale() || !container.isConnected) return;
    container.innerHTML = `
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div class="mb-10 max-w-2xl">
          <h1 class="font-display text-3xl font-semibold text-slate-900 dark:text-white">Categories &amp; Subjects</h1>
          <p class="text-sm text-slate-600 dark:text-slate-400 mt-1.5">
            Explore curated academic disciplines, competitive examination tracks, and literary collections.
          </p>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          ${categoryList
            .map(
              (cat) => `
            <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-6 flex flex-col justify-between">
              <div>
                <div class="flex items-baseline justify-between gap-4 mb-2">
                  <a href="/explore?category=${esc(cat.slug)}" class="font-display text-xl font-semibold text-slate-900 dark:text-white hover:text-[#1B3B6F] dark:hover:text-sky-400">
                    ${esc(cat.name)}
                  </a>
                  <span class="font-mono text-xs text-slate-600 dark:text-slate-400 tabular-nums">${cat.contentCount} works</span>
                </div>
                <p class="text-sm text-slate-600 dark:text-slate-400 mb-4">${esc(cat.description || '')}</p>
                ${
                  cat.subjects?.length
                    ? `<div class="pt-3 border-t border-slate-100 dark:border-slate-800">
                        <div class="text-xs font-semibold text-slate-600 dark:text-slate-400 mb-2">Subjects</div>
                        <div class="flex flex-wrap gap-x-4 gap-y-1.5 text-sm">
                          ${cat.subjects
                            .map(
                              (s) =>
                                `<a href="/explore?category=${esc(cat.slug)}&subject=${esc(s.slug)}" class="text-[#1B3B6F] dark:text-sky-400 hover:underline">${esc(s.name)}</a>`
                            )
                            .join('')}
                        </div>
                      </div>`
                    : ''
                }
              </div>
              <div class="mt-5 pt-3 border-t border-slate-100 dark:border-slate-800">
                <a href="/explore?category=${esc(cat.slug)}" class="text-xs font-semibold text-slate-700 dark:text-slate-300 hover:text-[#0F2547] dark:hover:text-white">
                  Browse ${esc(cat.name)} →
                </a>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `;
  } catch (err) {
    if (isStale() || !container.isConnected) return;
    container.innerHTML = renderRecoveryCardHtml({
      title: 'Unable to load categories',
      message: err?.message || 'The server encountered a temporary error while loading categories.',
      retryId: 'cat-recovery-retry',
      showRetry: true,
      showBack: true,
      catalogHref: '/explore',
      catalogLabel: 'Browse Catalog',
      homeHref: '/',
    });
    document.getElementById('cat-recovery-retry')?.addEventListener('click', () => {
      renderCategoriesPage(container, { isStale });
    });
  }
}

export async function renderCreatorsDirectoryPage(container, { isStale = () => false } = {}) {
  container.innerHTML = `<div class="max-w-7xl mx-auto px-4 py-12 text-sm text-slate-600 dark:text-slate-400">Loading creators...</div>`;
  try {
    const data = await apiFetch('/api/catalog/creators');
    if (isStale() || !container.isConnected) return;
    container.innerHTML = `
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div class="flex flex-wrap items-end justify-between gap-4 mb-10">
          <div>
            <h1 class="font-display text-3xl font-semibold text-slate-900 dark:text-white">Educators &amp; Publishers</h1>
            <p class="text-sm text-slate-600 dark:text-slate-400 mt-1.5">Follow your favourite professors, authors, and subject specialists.</p>
          </div>
          <a href="#/become-creator" class="px-4 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 whitespace-nowrap shrink-0">
            Become a Creator
          </a>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          ${(data.creators || [])
            .map(
              (cr) => `
            <a href="/creator-profile/${cr.id}" class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-6 hover:border-slate-300 dark:hover:border-slate-700 transition-colors flex flex-col justify-between">
              <div>
                <div class="flex items-center gap-3.5 mb-3">
                  <div class="w-12 h-12 rounded-full bg-[#0F2547] dark:bg-sky-900 text-white font-display font-semibold text-lg flex items-center justify-center shrink-0">
                    ${esc((cr.displayName || cr.name).slice(0, 2).toUpperCase())}
                  </div>
                  <div class="min-w-0">
                    <h2 class="font-display text-lg font-semibold text-slate-900 dark:text-white truncate">${esc(cr.displayName || cr.name)}</h2>
                    <div class="text-xs text-slate-600 dark:text-slate-400">
                      ${cr.verified ? 'Verified Publisher · ' : ''}${esc(cr.tagline || 'Independent Educator')}
                    </div>
                  </div>
                </div>
                <p class="text-sm text-slate-600 dark:text-slate-400 line-clamp-3 mb-4">${esc(cr.bio || cr.expertise || '')}</p>
              </div>
              <div class="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                <span>${cr.publishedCount} published works</span>
                <span>${cr.followerCount} followers · ${cr.totalSales} sales</span>
              </div>
            </a>
          `
            )
            .join('')}
        </div>
      </div>
    `;
  } catch (err) {
    if (isStale() || !container.isConnected) return;
    container.innerHTML = renderRecoveryCardHtml({
      title: 'Unable to load creator directory',
      message: err?.message || 'The server encountered a temporary error while loading creators.',
      retryId: 'creators-recovery-retry',
      showRetry: true,
      showBack: true,
      catalogHref: '/explore',
      catalogLabel: 'Browse Catalog',
      homeHref: '/',
    });
    document.getElementById('creators-recovery-retry')?.addEventListener('click', () => {
      renderCreatorsDirectoryPage(container, { isStale });
    });
  }
}

export async function renderCreatorPublicProfilePage(container, creatorId, { isStale = () => false } = {}) {
  container.innerHTML = `<div class="max-w-7xl mx-auto px-4 py-12 text-sm text-slate-600 dark:text-slate-400">Loading creator profile...</div>`;
  try {
    const data = await apiFetch(`/api/catalog/creators/${creatorId}`);
    if (isStale() || !container.isConnected) return;
    const cr = data.creator;
    const creatorContents = Array.isArray(data?.contents) ? data.contents : [];
    let isFollowing = Boolean(data.isFollowing);
    let followers = Number(cr.followerCount || 0);

    container.innerHTML = `
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-8 mb-8 sm:mb-10">
          <div class="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div class="flex flex-col sm:flex-row items-start gap-4 sm:gap-5">
              <div class="w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-[#0F2547] dark:bg-sky-900 text-white font-display text-xl sm:text-2xl font-semibold flex items-center justify-center shrink-0">
                ${esc((cr.displayName || cr.name).slice(0, 2).toUpperCase())}
              </div>
              <div class="min-w-0">
                <div class="text-xs text-slate-600 dark:text-slate-400 mb-1">
                  ${cr.verified ? 'Verified Publisher' : 'Creator'} · Member since ${formatDate(cr.createdAt)}
                </div>
                <h1 class="font-display text-2xl sm:text-3xl font-semibold text-slate-900 dark:text-white">${esc(cr.displayName || cr.name)}</h1>
                ${cr.tagline ? `<p class="text-sm font-medium text-[#1B3B6F] dark:text-sky-400 mt-1">${esc(cr.tagline)}</p>` : ''}
                <p class="text-sm text-slate-600 dark:text-slate-400 mt-3 max-w-2xl leading-relaxed">${esc(cr.bio || 'Publishing educational study notes and digital resources on ScholarPress.')}</p>
                ${cr.expertise ? `<p class="text-xs text-slate-600 dark:text-slate-400 mt-2">Expertise: ${esc(cr.expertise)}</p>` : ''}
              </div>
            </div>

            <div class="flex flex-col sm:items-end gap-2.5 shrink-0">
              <button type="button" id="profile-follow-btn" class="w-full sm:w-auto min-h-[42px] px-5 py-2.5 text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                isFollowing
                  ? 'border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100'
                  : 'bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 text-white dark:text-slate-950'
              }">
                ${isFollowing ? 'Following' : 'Follow Creator'}
              </button>
              <div class="text-xs text-slate-600 dark:text-slate-400 tabular-nums">
                <span id="profile-follower-count">${followers}</span> followers · ${creatorContents.length} publications
              </div>
            </div>
          </div>
        </div>

        <h2 class="font-display text-2xl font-semibold text-slate-900 dark:text-white mb-6">Published Works</h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
          ${creatorContents.length ? creatorContents.map(renderContentCard).join('') : '<p class="text-sm text-slate-600 dark:text-slate-400">No published resources yet.</p>'}
        </div>
      </div>
    `;

    document.getElementById('profile-follow-btn')?.addEventListener('click', async () => {
      if (!store.user) {
        showToast('Please sign in to follow creators.', 'info');
        window.location.hash = '#/login';
        return;
      }
      try {
        const res = await apiFetch(`/api/community/follow/${cr.id}`, { method: 'POST' });
        isFollowing = res.following;
        followers = Math.max(0, followers + (isFollowing ? 1 : -1));
        const btn = document.getElementById('profile-follow-btn');
        btn.textContent = isFollowing ? 'Following' : 'Follow Creator';
        btn.className = `w-full sm:w-auto min-h-[42px] px-5 py-2.5 text-sm font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
          isFollowing
            ? 'border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100'
            : 'bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 text-white dark:text-slate-950'
        }`;
        document.getElementById('profile-follower-count').textContent = String(followers);
        showToast(isFollowing ? 'Now following creator.' : 'Unfollowed creator.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  } catch (err) {
    if (isStale() || !container.isConnected) return;
    const isNotFound = err?.status === 404 || err?.status === 400;
    container.innerHTML = renderRecoveryCardHtml({
      title: isNotFound ? 'Creator profile not found' : 'Unable to load creator profile',
      message: err?.message || 'This creator profile could not be loaded.',
      retryId: 'crp-recovery-retry',
      showRetry: !isNotFound,
      showBack: true,
      catalogHref: '/creators',
      catalogLabel: 'Browse Creators',
      homeHref: '/',
    });
    document.getElementById('crp-recovery-retry')?.addEventListener('click', () => {
      renderCreatorPublicProfilePage(container, creatorId, { isStale });
    });
  }
}

export function renderStaticPage(container, pageKey) {
  if (pageKey === 'contact') {
    container.innerHTML = `
      <div class="max-w-3xl mx-auto px-4 sm:px-6 py-14">
        <h1 class="font-display text-3xl font-semibold text-slate-900 dark:text-white mb-2">Contact Us</h1>
        <p class="text-sm text-slate-600 dark:text-slate-400 mb-8">
          Reach our editorial review team, creator payout desk, or copyright compliance office.
        </p>
        <form id="contact-form" class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-6 space-y-4">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Full Name</label>
              <input name="name" required class="w-full px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Email Address</label>
              <input name="email" type="email" required class="w-full px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
            </div>
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Subject</label>
            <input name="subject" required placeholder="e.g. Creator Payout Inquiry, Copyright Notice, Partnership" class="w-full px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-600 dark:text-slate-300 mb-1">Message</label>
            <textarea name="message" rows="5" required class="w-full px-3.5 py-2.5 text-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]"></textarea>
          </div>
          <button type="submit" class="px-5 py-2.5 text-sm font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 text-white dark:text-slate-950">
            Send Inquiry
          </button>
        </form>
      </div>
    `;
    document.getElementById('contact-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        const res = await apiFetch('/api/catalog/contact', {
          method: 'POST',
          body: Object.fromEntries(fd.entries()),
        });
        showToast(res.message, 'success');
        e.target.reset();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
    return;
  }

  const docs = {
    about: {
      title: 'About ScholarPress',
      body: `
        <p>ScholarPress is an independent educational content publishing and monetization marketplace designed for educators, researchers, students, and literary authors.</p>
        <h2>Our Mission</h2>
        <p>High-quality study notes, monograph PDFs, lectures, and original literature deserve sustainable readership. ScholarPress empowers creators to publish freely accessible resources or set fair INR pricing while maintaining transparent revenue sharing (5%–20% platform commission).</p>
        <h2>Built for Academic Rigor &amp; Fair Payouts</h2>
        <ul>
          <li>Multi-format publishing across Notes, PDF Documents, Articles, E-books, Video Lectures, Tutorials, Research Papers, Poems, and Stories.</li>
          <li>Server-enforced access control for paid publications and protected downloads.</li>
          <li>Verified-purchase reviews to preserve scholarly trust.</li>
          <li>Full transaction ledger, commission transparency, and audited creator withdrawal workflows.</li>
        </ul>
      `,
    },
    terms: {
      title: 'Terms of Service, Creator Agreement & Content Guidelines',
      body: `
        <h2>1. Platform Terms of Service</h2>
        <p>By registering on ScholarPress, readers and creators agree to respect intellectual property laws, maintain accurate account details, and use purchased resources strictly for personal educational study unless otherwise licensed.</p>
        <h2>2. Creator Publishing Agreement</h2>
        <p>Creators retain copyright ownership of all original works they publish on ScholarPress and grant the platform a non-exclusive license to host, preview, deliver, and process purchases for those works. Creators warrant that every uploaded file, text, diagram, and video is either original or properly authorized for commercial distribution.</p>
        <h2>3. Revenue Share &amp; Commission</h2>
        <p>Platform commission is configurable between 5% and 20% per transaction (default 10%, unless a custom creator or content rate is assigned by administration). Failed or refunded transactions do not generate creator earnings and are reversed cleanly from pending/available balances.</p>
        <h2>4. Content Guidelines</h2>
        <ul>
          <li>No plagiarized textbooks, pirated exam papers, or unauthorized scanned copies.</li>
          <li>No malicious files, deceptive metadata, or harmful content.</li>
          <li>All submissions are subject to editorial approval and community moderation.</li>
        </ul>
      `,
    },
    privacy: {
      title: 'Privacy Policy & Data Protection',
      body: `
        <h2>1. Data We Collect</h2>
        <p>We store account profile information (name, email, institution), publishing metadata, library entitlements, and payment gateway references necessary to deliver purchased resources and creator payouts.</p>
        <h2>2. Payment Security</h2>
        <p>ScholarPress never collects or stores raw credit card, debit card, or UPI PIN credentials. All INR payments are routed through tokenized Razorpay orders with backend HMAC signature verification.</p>
        <h2>3. Age &amp; Student Privacy Safeguards</h2>
        <p>Users under the age of 18 should obtain parental or guardian consent before purchasing paid content or registering as a monetized creator. You may update your profile or request account deactivation at any time through our editorial contact desk.</p>
        <h2>4. User Data Deletion Instructions</h2>
        <p>You may request permanent deletion of your ScholarPress account and associated social login data (including Google or Facebook sign-in records) at any time from your account settings or by emailing <strong>mail.scholarpress@gmail.com</strong> from your registered email address. Verified deletion requests remove your personal profile, saved session tokens, and login identifiers within 7 business days.</p>
      `,
    },
    copyright: {
      title: 'Copyright Policy, Takedown Process & Refund Policy',
      body: `
        <h2>1. Copyright Ownership &amp; Takedown Mechanism</h2>
        <p>Every creator must explicitly affirm ownership or publishing rights before submitting content. If you believe any publication infringes your copyright, open the resource page and click <strong>Report / Copyright Notice</strong> to submit a formal takedown request with proof of ownership. Administrators review copyright claims promptly and remove infringing works with a full audit log.</p>
        <h2>2. Realistic Content Protection</h2>
        <p>Paid documents and videos are served exclusively through authenticated server-side access controls rather than public links. While no web browser can guarantee absolute screenshot prevention or DRM, unauthorized redistribution violates our Terms and results in immediate account suspension.</p>
        <h2>3. Refund Policy</h2>
        <p>Refund requests for defective files, materially misrepresented content, or duplicate charges may be submitted within 7 days of purchase via Contact Us. Approved refunds are processed by administrators and automatically reverse associated creator earnings and platform commission.</p>
      `,
    },
  };

  const doc = docs[pageKey] || docs.about;
  container.innerHTML = `
    <div class="max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-14">
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-10">
        <h1 class="font-display text-2xl sm:text-3xl font-semibold text-slate-900 dark:text-white mb-6">${esc(doc.title)}</h1>
        <div class="reading-prose">${doc.body}</div>
      </div>
    </div>
  `;
}
