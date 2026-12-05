import {
  esc,
  formatBytes,
  formatInr,
  openModal,
  resolveVideoEmbed,
  store,
} from '../api.js';
import {
  classifyFileKind,
  countResourceBreakdown,
  getVisibleAttachedFiles,
} from './state.js';

export function renderBannerIllustrationSvg() {
  return `
    <svg class="w-28 h-20 sm:w-36 sm:h-24 shrink-0" viewBox="0 0 180 120" fill="none" aria-hidden="true">
      <rect x="28" y="76" width="110" height="18" rx="4" fill="#22C55E"/>
      <rect x="34" y="79" width="96" height="4" rx="2" fill="#86EFAC" fill-opacity="0.5"/>
      <rect x="24" y="56" width="118" height="20" rx="4" fill="#F59E0B"/>
      <rect x="30" y="59" width="104" height="4" rx="2" fill="#FDE68A" fill-opacity="0.6"/>
      <rect x="32" y="36" width="102" height="20" rx="4" fill="#3B82F6"/>
      <rect x="38" y="39" width="88" height="4" rx="2" fill="#93C5FD" fill-opacity="0.55"/>
      <path d="M84 8L130 22L84 36L38 22L84 8Z" fill="#0F172A"/>
      <path d="M56 26V36C56 41 68 45 84 45C100 45 112 41 112 36V26" fill="#1E293B"/>
      <path d="M124 24V40" stroke="#FBBF24" stroke-width="3" stroke-linecap="round"/>
      <circle cx="124" cy="42" r="3.5" fill="#FBBF24"/>
      <circle cx="20" cy="30" r="3" fill="#C4B5FD" fill-opacity="0.7"/>
      <circle cx="155" cy="24" r="4" fill="#A5B4FC" fill-opacity="0.6"/>
      <circle cx="160" cy="70" r="2.5" fill="#DDD6FE" fill-opacity="0.65"/>
    </svg>
  `;
}

export function renderInlineFieldError(msg) {
  if (!msg) return '';
  return `<p class="mt-1.5 text-xs font-medium text-[#DC2626] dark:text-rose-400 flex items-center gap-1" role="alert"><span>⚠</span><span>${esc(msg)}</span></p>`;
}

export function renderWizardBannerHtml(draft) {
  const step = draft.currentStep;
  const isSuccess = step === 'success';
  const heading = isSuccess
    ? 'Content Submitted on ScholarPress'
    : step === 3
    ? 'Review &amp; Publish Your Content'
    : step === 4
    ? 'Confirm &amp; Publish Your Content'
    : draft.id && draft.status === 'changes_requested'
    ? 'Revise &amp; Resubmit Educational Content'
    : 'Publish Your Educational Content';

  const subtitle = isSuccess
    ? 'Congratulations! Your educational resource submission flow is complete.'
    : step === 3
    ? 'Review pricing, interaction options, preview, and ownership confirmation before proceeding.'
    : step === 4
    ? 'Complete final verification and choose content visibility to publish.'
    : 'Share notes, PDFs, documents, videos, playlists, and courses step by step.';

  return `
    <section class="rounded-2xl bg-gradient-to-r from-[#4C1D95] via-[#6D28D9] to-[#2563EB] text-white p-5 sm:p-6 shadow-sm overflow-hidden">
      <div class="flex items-center justify-between gap-4">
        <div class="space-y-1.5 min-w-0">
          <div class="text-xs font-medium text-violet-100">ScholarPress · Learn. Create. Share. Earn.</div>
          <h1 id="sp-wizard-banner-title" class="font-display text-xl sm:text-2xl lg:text-3xl font-semibold tracking-tight text-white">
            ${heading}
          </h1>
          <p class="text-xs sm:text-sm text-violet-100/95 max-w-2xl">
            ${subtitle}
          </p>
          ${
            !isSuccess
              ? `<div class="pt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                  <span id="sp-autosave-status" class="font-medium text-violet-100 tabular-nums">${esc(draft.autosaveLabel || 'Ready to compose')}</span>
                  ${
                    draft.resumedFromActiveDraft && draft.id
                      ? `<span aria-hidden="true" class="text-violet-300">·</span>
                         <a href="#/creator/upload?new=1" class="font-semibold text-white underline underline-offset-2 hover:text-violet-100">Start New Upload</a>`
                      : ''
                  }
                </div>`
              : ''
          }
        </div>
        <div class="hidden sm:block shrink-0">${renderBannerIllustrationSvg()}</div>
      </div>
    </section>
  `;
}

export function renderWizardProgressBarHtml(draft) {
  const isSuccess = draft.currentStep === 'success';
  const cur = isSuccess ? 5 : Number(draft.currentStep || 1);
  const steps = [
    { step: 1, title: 'Basic Details' },
    { step: 2, title: 'Add Content' },
    { step: 3, title: 'Review & Publish' },
    { step: 4, title: 'Confirm & Publish' },
  ];

  return `
    <nav aria-label="4-step publishing progress" class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-2.5 sm:p-4 shadow-xs">
      <ol class="grid grid-cols-4 gap-1.5 sm:gap-3">
        ${steps
          .map((s) => {
            const isCompleted = isSuccess || s.step < cur || (s.step <= draft.maxCompletedStep && s.step !== cur);
            const isCurrent = !isSuccess && s.step === cur;
            const canClick = !isSuccess && s.step !== cur && (isCompleted || s.step <= draft.maxCompletedStep + 1 && s.step < cur);

            const stateLabel = isCompleted
              ? 'Completed'
              : isCurrent
              ? 'Current Step'
              : 'Pending';

            const circleClass = isCompleted
              ? 'bg-[#16A34A] text-white'
              : isCurrent
              ? 'bg-[#6D28D9] text-white ring-4 ring-violet-100 dark:ring-violet-950/60'
              : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400';

            const titleClass = isCompleted
              ? 'text-[#16A34A] dark:text-emerald-400'
              : isCurrent
              ? 'text-[#10145C] dark:text-white'
              : 'text-slate-600 dark:text-slate-400';

            const subClass = isCompleted
              ? 'text-[#16A34A] dark:text-emerald-400'
              : isCurrent
              ? 'text-[#6D28D9] dark:text-violet-300 font-semibold'
              : 'text-slate-400 dark:text-slate-500';

            const borderBottom = isCurrent
              ? 'border-b-2 border-[#6D28D9] bg-[#F7F6FF]/80 dark:bg-violet-950/20'
              : '';

            return `
              <li class="relative">
                <button
                  type="button"
                  data-wizard-step-nav="${s.step}"
                  ${canClick ? '' : 'disabled'}
                  aria-current="${isCurrent ? 'step' : 'false'}"
                  class="sp-wizard-step-btn w-full flex flex-col items-center text-center p-1.5 sm:p-2 rounded-xl transition-colors min-h-[56px] ${borderBottom} ${
                    canClick ? 'cursor-pointer hover:bg-violet-50/70 dark:hover:bg-slate-800/70' : 'cursor-default'
                  }"
                >
                  <span class="w-7 h-7 sm:w-8 sm:h-8 rounded-full flex items-center justify-center text-xs font-semibold tabular-nums mb-1 transition-colors ${circleClass}">
                    ${isCompleted ? '✓' : s.step}
                  </span>
                  <span class="text-[11px] sm:text-xs font-semibold leading-tight truncate max-w-full ${titleClass}">
                    ${esc(s.title)}
                  </span>
                  <span class="text-[10px] sm:text-[11px] leading-tight mt-0.5 ${subClass}">
                    ${esc(stateLabel)}
                  </span>
                </button>
              </li>
            `;
          })
          .join('')}
      </ol>
    </nav>
  `;
}

export function getCategoryNameById(categoryId) {
  if (!categoryId) return 'Not selected';
  const match = (store.categories || []).find((c) => Number(c.id) === Number(categoryId));
  return match?.name || 'Selected Category';
}

export function getSubjectNameById(subjectId) {
  if (!subjectId) return '';
  const match = (store.subjects || []).find((s) => Number(s.id) === Number(subjectId));
  return match?.name || '';
}

export function renderContentPreviewCardHtml(draft, prefix = 'sp') {
  const b = draft.basicDetails;
  const coverSrc = (b.coverImageUrl || '').trim();
  const visLabel =
    draft.visibility === 'members'
      ? 'Members Only'
      : draft.visibility === 'private'
      ? 'Private'
      : 'Public';

  return `
    <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">
            ${draft.currentStep === 4 ? 'Final Content Preview' : 'Content Preview'}
          </h3>
          <p class="text-xs text-slate-500 dark:text-slate-400">Here is how your content card will look to learners</p>
        </div>
        <button type="button" id="${prefix}-open-preview-btn" class="min-h-[40px] px-4 py-2 text-xs font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0">
          View Preview
        </button>
      </div>

      <div class="flex flex-col sm:flex-row gap-4 items-start sm:items-center justify-between p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-[#F7F6FF]/50 dark:bg-[#0B1120]">
        <div class="flex flex-col sm:flex-row gap-4 items-start sm:items-center min-w-0 flex-1 w-full">
          <div class="w-full sm:w-44 aspect-video rounded-xl overflow-hidden bg-gradient-to-br from-[#2E1065] via-[#5B21B6] to-[#2563EB] shrink-0 flex items-center justify-center text-white text-xs font-semibold border border-violet-200/60 dark:border-slate-700">
            ${
              coverSrc
                ? `<img src="${esc(coverSrc)}" alt="Cover thumbnail preview" referrerpolicy="no-referrer" class="w-full h-full object-cover" />`
                : '<span>ScholarPress</span>'
            }
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <h4 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white line-clamp-2">
              ${esc(b.title || 'Untitled Educational Content')}
            </h4>
            <p class="text-xs text-slate-600 dark:text-slate-300">
              by ${esc(b.authorName || store.user?.name || 'Creator')}
              ${b.publisherName ? `<span aria-hidden="true"> · </span><span>${esc(b.publisherName)}</span>` : ''}
            </p>
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600 dark:text-slate-400">
              <span class="font-medium text-[#6D28D9] dark:text-violet-300">${esc(b.contentType)}</span>
              <span aria-hidden="true">·</span>
              <span>${esc(b.language)}</span>
              <span aria-hidden="true">·</span>
              <span class="font-mono font-semibold tabular-nums text-[#10145C] dark:text-slate-200">
                ${draft.monetization.isFree ? 'Free' : formatInr(draft.monetization.priceInr)}
              </span>
              <span aria-hidden="true">·</span>
              <span>${esc(visLabel)}</span>
            </div>
          </div>
        </div>

        <button type="button" id="${prefix}-change-thumb-btn" class="w-full sm:w-auto min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111A2E] text-slate-800 dark:text-slate-200 hover:border-[#6D28D9] whitespace-nowrap shrink-0">
          Change Thumbnail
        </button>
      </div>
    </section>
  `;
}

export function renderContentSummaryCardHtml(draft, prefix = 'sp', includeVisibility = false) {
  const b = draft.basicDetails;
  const counts = countResourceBreakdown(draft);
  const catName = getCategoryNameById(b.categoryId);
  const subjName = getSubjectNameById(b.subjectId);
  const categoryDisplay = subjName ? `${catName} / ${subjName}` : catName;

  const filesText =
    counts.docFilesCount > 0
      ? `${counts.docFilesCount} File${counts.docFilesCount === 1 ? '' : 's'}${counts.docExtensionsLabel ? ` (${counts.docExtensionsLabel})` : ''}`
      : '0 Files';

  const videosText =
    counts.videoCount > 0
      ? counts.hasYtPlaylist
        ? `${counts.videoCount} (YouTube Playlist)`
        : counts.hasYtVideo
        ? `${counts.videoCount} (YouTube / Video)`
        : `${counts.videoCount} Video${counts.videoCount === 1 ? '' : 's'}`
      : '0 Videos';

  const imagesText = `${counts.imageCount} Image${counts.imageCount === 1 ? '' : 's'}`;
  const priceText = draft.monetization.isFree
    ? 'Free (₹0)'
    : `${formatInr(draft.monetization.priceInr)} (Paid)`;

  const rows = [
    { k: 'Title', v: b.title || 'Not set' },
    { k: 'Content Type', v: b.contentType },
    { k: 'Category', v: categoryDisplay },
    { k: 'Language', v: b.language },
    { k: 'Number of Files', v: filesText },
    { k: 'Number of Videos', v: videosText },
    { k: 'Number of Images', v: imagesText },
    { k: 'Price Status', v: priceText },
    { k: 'Creator Name', v: b.authorName || store.user?.name || 'Creator' },
  ];

  if (includeVisibility) {
    const visText =
      draft.visibility === 'members'
        ? 'Members Only (Registered users)'
        : draft.visibility === 'private'
        ? 'Private (Only you)'
        : 'Public (Everyone can view)';
    rows.push({ k: 'Visibility', v: visText });
  }

  return `
    <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
        <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">
          ${draft.currentStep === 4 ? 'Final Summary' : 'Content Summary'}
        </h3>
        <div class="flex items-center gap-2">
          <button type="button" data-jump-step="1" class="${prefix}-summary-edit-btn min-h-[38px] px-3.5 py-1.5 text-xs font-semibold rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap">
            Edit Details
          </button>
          <button type="button" data-jump-step="2" class="${prefix}-summary-edit-btn min-h-[38px] px-3.5 py-1.5 text-xs font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap">
            Edit Content
          </button>
        </div>
      </div>

      <dl class="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-2.5 text-xs sm:text-sm">
        ${rows
          .map(
            (r) => `
            <div class="flex items-center justify-between gap-3 py-2 border-b border-slate-100 dark:border-slate-800/80">
              <dt class="text-slate-500 dark:text-slate-400 shrink-0">${esc(r.k)}:</dt>
              <dd class="font-semibold text-[#10145C] dark:text-slate-100 truncate text-right tabular-nums">${esc(r.v)}</dd>
            </div>
          `
          )
          .join('')}
      </dl>
    </section>
  `;
}

export function openFullContentPreviewModal(draft) {
  const b = draft.basicDetails;
  const r = draft.contentResources;
  const ytResolved = r.externalVideoUrl ? resolveVideoEmbed(r.externalVideoUrl) : null;
  const files = getVisibleAttachedFiles(draft);
  const priceText = draft.monetization.isFree ? 'Free' : formatInr(draft.monetization.priceInr);

  const mediaPreviewsHtml = files
    .map((f) => {
      const kind = classifyFileKind(f);
      if (kind === 'Image' && f.accessUrl) {
        return `
          <div class="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
            <img src="${esc(f.accessUrl)}" alt="${esc(f.originalName)}" referrerpolicy="no-referrer" class="w-full max-h-80 object-contain" />
            <div class="px-3 py-1.5 text-xs text-slate-500 truncate">${esc(f.originalName)} (${formatBytes(f.sizeBytes)})</div>
          </div>
        `;
      }
      if (kind === 'Video' && f.accessUrl) {
        return `
          <div class="rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-black">
            <video src="${esc(f.accessUrl)}" controls preload="metadata" class="w-full max-h-80"></video>
            <div class="px-3 py-1.5 text-xs text-slate-300 bg-slate-900 truncate">${esc(f.originalName)} (${formatBytes(f.sizeBytes)})</div>
          </div>
        `;
      }
      return `
        <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120] text-xs">
          <span class="font-semibold text-[#10145C] dark:text-white truncate">${esc(kind)}: ${esc(f.originalName)}</span>
          <span class="text-slate-500 tabular-nums shrink-0">${f.fileType === 'link' ? 'External Link' : formatBytes(f.sizeBytes)}</span>
        </div>
      `;
    })
    .join('');

  openModal({
    title: `Reader Preview — ${b.title || 'Untitled Content'}`,
    widthClass: 'max-w-3xl',
    bodyHtml: `
      <div class="space-y-5 max-h-[75vh] overflow-y-auto pr-1">
        ${
          b.coverImageUrl
            ? `<img src="${esc(b.coverImageUrl)}" alt="Cover preview" referrerpolicy="no-referrer" class="w-full aspect-video object-cover rounded-xl border border-slate-200 dark:border-slate-700" />`
            : ''
        }
        <div class="space-y-2">
          <div class="text-xs text-slate-500 dark:text-slate-400">
            ${esc(b.contentType)} · ${esc(b.language)} · ${esc(getCategoryNameById(b.categoryId))} · ${esc(priceText)}
          </div>
          <h2 class="font-display text-2xl font-semibold text-[#10145C] dark:text-white">
            ${esc(b.title || 'Untitled Publication')}
          </h2>
          <div class="text-xs text-slate-600 dark:text-slate-300">
            By ${esc(b.authorName || store.user?.name || 'Creator')}
            ${b.classLevel ? ` · ${esc(b.classLevel)}` : ''}
            ${b.readingTimeMins ? ` · ${b.readingTimeMins} min study` : ''}
          </div>
          <p class="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">${esc(b.shortDescription)}</p>
        </div>

        ${
          b.detailedDescriptionHtml
            ? `<div class="p-4 rounded-xl bg-slate-50 dark:bg-[#0B1120] border border-slate-200 dark:border-slate-800 reading-prose text-sm">${b.detailedDescriptionHtml}</div>`
            : ''
        }

        ${
          ytResolved
            ? `<div class="space-y-2">
                ${r.externalVideoTitle ? `<div class="text-xs font-semibold text-[#10145C] dark:text-white">${esc(r.externalVideoTitle)}</div>` : ''}
                <div class="aspect-video w-full rounded-xl overflow-hidden bg-black border border-slate-200 dark:border-slate-700">
                  <iframe src="${esc(ytResolved.embedUrl)}" class="w-full h-full border-0" allowfullscreen></iframe>
                </div>
                ${r.ytDescription ? `<p class="text-xs text-slate-600 dark:text-slate-300 whitespace-pre-line">${esc(r.ytDescription)}</p>` : ''}
              </div>`
            : ''
        }

        ${files.length ? `<div class="space-y-2.5"><h4 class="text-xs font-semibold text-slate-500 uppercase tracking-wide">Attached Resources (${files.length})</h4>${mediaPreviewsHtml}</div>` : ''}

        ${
          r.bodyHtml
            ? `<div class="pt-4 border-t border-slate-200 dark:border-slate-800 reading-prose text-sm">${r.bodyHtml}</div>`
            : ''
        }
      </div>
    `,
  });
}
