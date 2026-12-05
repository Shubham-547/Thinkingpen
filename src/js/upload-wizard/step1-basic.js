import {
  CONTENT_TYPES,
  esc,
  formatBytes,
  LANGUAGES,
  openModal,
  PRESET_COVERS,
  showToast,
  store,
  uploadFileResilient,
} from '../api.js';
import {
  CLASS_LEVEL_SUGGESTIONS,
  MAX_SHORT_DESC_LEN,
  MAX_TAGS,
  MAX_TITLE_LEN,
  MIN_SHORT_DESC_LEN,
  MIN_TITLE_LEN,
  validateStep1Fields,
} from './state.js';
import { renderInlineFieldError } from './shared-ui.js';

export function renderStep1BasicHtml(draft) {
  const b = draft.basicDetails;
  const errs = draft.errors || {};
  const contentTypesList = [...CONTENT_TYPES];
  if (b.contentType && !contentTypesList.includes(b.contentType)) {
    contentTypesList.unshift(b.contentType);
  }

  const currentCatId = b.categoryId || '';
  const allCats = store.categories || [];
  const filteredCats = b.categorySearch
    ? allCats.filter((c) => c.name.toLowerCase().includes(b.categorySearch.toLowerCase()))
    : allCats;

  const subjectOptions = currentCatId
    ? (store.subjects || []).filter((s) => Number(s.categoryId) === Number(currentCatId))
    : store.subjects || [];

  const titleLen = (b.title || '').length;
  const descLen = (b.shortDescription || '').length;

  return `
    <section id="sp-step-1-view" data-active-wizard-step="1" class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-6 shadow-xs">
      <!-- Step Header -->
      <div class="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-slate-800">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
          </div>
          <div>
            <h2 class="font-display text-lg sm:text-xl font-semibold text-[#10145C] dark:text-white">Step 1: Basic Details</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400">Tell us about your content — cover image, title, category, and overview</p>
          </div>
        </div>
        <button type="button" id="sp-step-save-draft-btn" class="min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0">
          Save as Draft
        </button>
      </div>

      <!-- Cover Image & Live 16:9 Preview -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <div class="lg:col-span-7 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <label class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">
              Cover Image <span class="text-[#DC2626]">*</span>
            </label>
            <span class="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">Recommended: 1280 × 720 (JPG, JPEG, PNG, WEBP · Max 15MB)</span>
          </div>

          <div id="sp-cover-dropzone" tabindex="0" role="button" aria-label="Upload cover image" class="border-2 border-dashed ${
            errs.coverImageUrl ? 'border-[#DC2626] bg-rose-50/40 dark:bg-rose-950/10' : 'border-violet-300 dark:border-violet-800 bg-[#F7F6FF]/70 dark:bg-[#0B1120]'
          } rounded-2xl p-5 sm:p-6 text-center hover:border-[#6D28D9] transition-colors cursor-pointer space-y-3">
            <div class="w-11 h-11 mx-auto rounded-full bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M12 4v12m0-12l-4 4m4-4l4 4"/></svg>
            </div>
            <div>
              <p class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">Drag &amp; drop your cover image here</p>
              <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">or select a thumbnail from your device</p>
            </div>
            <div class="flex flex-wrap items-center justify-center gap-2">
              <button type="button" id="sp-cover-choose-btn" class="min-h-[42px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] text-white hover:opacity-95 whitespace-nowrap">
                Choose File
              </button>
              <button type="button" id="sp-cover-remove-btn" class="${b.coverImageUrl ? '' : 'hidden '}min-h-[42px] px-3.5 py-2 text-xs font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap">
                Remove
              </button>
            </div>
            <input type="file" id="sp-cover-file-input" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" class="hidden" />
          </div>
          ${renderInlineFieldError(errs.coverImageUrl)}

          <!-- Preset Editorial Cover Templates -->
          <div class="space-y-1.5">
            <div class="text-[11px] font-medium text-slate-500 dark:text-slate-400">Or choose an editorial template:</div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
              ${PRESET_COVERS.map(
                (pc) => `
                <button type="button" data-preset-cover="${esc(pc.url)}" class="sp-preset-cover-btn min-h-[40px] px-2.5 py-1.5 text-[11px] font-medium rounded-lg border ${
                  b.coverImageUrl === pc.url
                    ? 'border-[#6D28D9] bg-[#F7F6FF] dark:bg-violet-950/30 text-[#6D28D9] dark:text-violet-300'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B1120] text-slate-700 dark:text-slate-300 hover:border-[#6D28D9]'
                } truncate text-left">
                  ${esc(pc.label)}
                </button>
              `
              ).join('')}
            </div>
          </div>
        </div>

        <!-- 16:9 Live Preview -->
        <div class="lg:col-span-5 space-y-2">
          <div class="flex items-center justify-between text-xs font-semibold text-[#10145C] dark:text-slate-200">
            <span>Cover Preview</span>
            <span id="sp-cover-dimensions" class="text-[11px] font-mono text-slate-500 tabular-nums">${esc(b.coverDimensions || '16:9 ratio')}</span>
          </div>
          <div id="sp-cover-preview-frame" class="aspect-video w-full rounded-2xl overflow-hidden border border-[#DDD6FE] dark:border-slate-700 bg-gradient-to-br from-[#2E1065] via-[#5B21B6] to-[#2563EB] flex items-center justify-center relative">
            ${
              b.coverImageUrl
                ? `<img src="${esc(b.coverImageUrl)}" alt="Cover preview" referrerpolicy="no-referrer" class="w-full h-full object-cover" />`
                : `<div class="p-5 text-center text-white space-y-1">
                    <div class="font-display text-lg font-semibold">ScholarPress</div>
                    <div class="text-xs text-violet-200">Learn. Create. Share. Earn.</div>
                  </div>`
            }
          </div>
          <div id="sp-cover-upload-status" class="text-[11px] text-slate-500 dark:text-slate-400">
            ${esc(b.coverStatusText || (b.coverImageUrl ? 'Cover image ready' : 'Upload a cover image or choose a template above'))}
          </div>
        </div>
      </div>

      <!-- Core Details Grid -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div class="md:col-span-2">
          <div class="flex items-center justify-between mb-1.5">
            <label for="sp-title-input" class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">
              Title <span class="text-[#DC2626]">*</span>
            </label>
            <span id="sp-title-counter" class="text-xs font-mono tabular-nums ${
              titleLen > MAX_TITLE_LEN
                ? 'text-[#DC2626]'
                : titleLen >= MIN_TITLE_LEN
                ? 'text-[#16A34A]'
                : 'text-slate-500'
            }">${titleLen}/${MAX_TITLE_LEN}</span>
          </div>
          <input
            id="sp-title-input"
            type="text"
            maxlength="${MAX_TITLE_LEN}"
            value="${esc(b.title || '')}"
            placeholder="Enter an attractive, descriptive title (4–100 characters)..."
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border ${
              errs.title ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
            } bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
          ${renderInlineFieldError(errs.title)}
        </div>

        <div>
          <label for="sp-author-input" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Author / Creator Name <span class="text-[#DC2626]">*</span>
          </label>
          <input
            id="sp-author-input"
            type="text"
            maxlength="100"
            value="${esc(b.authorName || '')}"
            placeholder="Your verified creator name"
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border ${
              errs.authorName ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
            } bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
          <p class="mt-1 text-[11px] text-slate-500 dark:text-slate-400">Defaults to your verified ScholarPress account name (${esc(draft.creatorVerifiedName || store.user?.name || '')}).</p>
          ${renderInlineFieldError(errs.authorName)}
        </div>

        <div>
          <label for="sp-publisher-input" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Publisher / Institution Name (Optional)
          </label>
          <input
            id="sp-publisher-input"
            type="text"
            maxlength="120"
            value="${esc(b.publisherName || '')}"
            placeholder="e.g. ScholarPress Academy / Independent"
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
        </div>

        <div>
          <label for="sp-type-select" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Content Type <span class="text-[#DC2626]">*</span>
          </label>
          <select id="sp-type-select" class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border ${
            errs.contentType ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
          } bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]">
            ${contentTypesList
              .map(
                (ct) =>
                  `<option value="${esc(ct)}" ${b.contentType === ct ? 'selected' : ''}>${esc(ct)}</option>`
              )
              .join('')}
          </select>
          ${renderInlineFieldError(errs.contentType)}
        </div>

        <div>
          <label for="sp-language-select" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Language <span class="text-[#DC2626]">*</span>
          </label>
          <select id="sp-language-select" class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border ${
            errs.language ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
          } bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]">
            ${LANGUAGES.map(
              (lang) =>
                `<option value="${esc(lang)}" ${b.language === lang ? 'selected' : ''}>${esc(lang)}</option>`
            ).join('')}
          </select>
          ${renderInlineFieldError(errs.language)}
        </div>

        <div>
          <div class="flex items-center justify-between gap-2 mb-1.5">
            <label for="sp-category-select" class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">
              Category <span class="text-[#DC2626]">*</span>
            </label>
            <input
              id="sp-cat-search"
              type="search"
              value="${esc(b.categorySearch || '')}"
              placeholder="Search category..."
              class="text-xs px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B1120] w-36 sm:w-44 focus:outline-none focus:border-[#6D28D9]"
            />
          </div>
          <select id="sp-category-select" class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border ${
            errs.categoryId ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
          } bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]">
            <option value="">Select category...</option>
            ${filteredCats
              .map(
                (c) =>
                  `<option value="${c.id}" ${String(currentCatId) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`
              )
              .join('')}
          </select>
          ${renderInlineFieldError(errs.categoryId)}
        </div>

        <div>
          <label for="sp-subject-select" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Subject / Specialization (Optional)
          </label>
          <select id="sp-subject-select" class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]">
            <option value="">Select subject (optional)...</option>
            ${subjectOptions
              .map(
                (s) =>
                  `<option value="${s.id}" ${String(b.subjectId || '') === String(s.id) ? 'selected' : ''}>${esc(s.name)}</option>`
              )
              .join('')}
          </select>
        </div>

        <!-- Tags & Keywords -->
        <div class="md:col-span-2">
          <div class="flex items-center justify-between mb-1.5">
            <label for="sp-tag-entry" class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">
              Tags &amp; Keywords
            </label>
            <span id="sp-tag-count" class="text-[11px] font-mono text-slate-500 tabular-nums">${b.tags.length}/${MAX_TAGS} tags</span>
          </div>
          <div id="sp-tag-box" class="flex flex-wrap items-center gap-1.5 p-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] min-h-[46px]">
            <div id="sp-tag-chips" class="flex flex-wrap items-center gap-1.5"></div>
            <input id="sp-tag-entry" type="text" placeholder="Type keyword and press Enter or comma..." class="flex-1 min-w-[180px] bg-transparent px-2 py-1 text-sm focus:outline-none" />
          </div>
        </div>

        <div>
          <label for="sp-class-input" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Class / Academic Level (Optional)
          </label>
          <input
            id="sp-class-input"
            list="sp-class-suggestions"
            type="text"
            maxlength="60"
            value="${esc(b.classLevel || '')}"
            placeholder="e.g. Class 10, Class 12, JEE, B.Sc, UPSC"
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
          <datalist id="sp-class-suggestions">
            ${CLASS_LEVEL_SUGGESTIONS.map((lvl) => `<option value="${esc(lvl)}"></option>`).join('')}
          </datalist>
        </div>

        <div>
          <label for="sp-chapter-input" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Chapter Name (Optional)
          </label>
          <input
            id="sp-chapter-input"
            type="text"
            maxlength="120"
            value="${esc(b.chapter || '')}"
            placeholder="e.g. Chapter 1: Quadratic Equations"
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
        </div>

        <div>
          <label for="sp-topic-input" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Topic Focus (Optional)
          </label>
          <input
            id="sp-topic-input"
            type="text"
            maxlength="120"
            value="${esc(b.topic || '')}"
            placeholder="e.g. Roots, Discriminant &amp; Factorisation"
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
        </div>

        <div>
          <label for="sp-reading-mins" class="block text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100 mb-1.5">
            Estimated Study Time (Minutes)
          </label>
          <input
            id="sp-reading-mins"
            type="number"
            min="1"
            max="600"
            value="${Number(b.readingTimeMins || 8)}"
            class="w-full min-h-[44px] px-3.5 py-2.5 text-sm font-mono tabular-nums rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          />
        </div>

        <!-- Short Description -->
        <div class="md:col-span-2">
          <div class="flex items-center justify-between mb-1.5">
            <label for="sp-short-desc" class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">
              Short Description <span class="text-[#DC2626]">*</span>
            </label>
            <span id="sp-short-desc-counter" class="text-xs font-mono tabular-nums ${
              descLen > MAX_SHORT_DESC_LEN
                ? 'text-[#DC2626]'
                : descLen >= MIN_SHORT_DESC_LEN
                ? 'text-[#16A34A]'
                : 'text-slate-500'
            }">${descLen}/${MAX_SHORT_DESC_LEN} (min ${MIN_SHORT_DESC_LEN})</span>
          </div>
          <textarea
            id="sp-short-desc"
            rows="3"
            maxlength="${MAX_SHORT_DESC_LEN}"
            placeholder="Write a concise summary (15–300 characters) explaining what learners will gain..."
            class="w-full px-3.5 py-2.5 text-sm rounded-xl border ${
              errs.shortDescription ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
            } bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9]"
          >${esc(b.shortDescription || '')}</textarea>
          ${renderInlineFieldError(errs.shortDescription)}
        </div>

        <!-- Detailed Description Mini Rich-Text -->
        <div class="md:col-span-2">
          <div class="flex items-center justify-between mb-1.5">
            <label class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-slate-100">
              Detailed Description (Optional)
            </label>
            <div class="flex items-center gap-1 text-xs">
              <button type="button" data-dcmd="bold" class="sp-dcmd min-w-[32px] min-h-[32px] px-2 rounded border border-slate-200 dark:border-slate-700 font-bold hover:bg-slate-100 dark:hover:bg-slate-800" title="Bold">B</button>
              <button type="button" data-dcmd="italic" class="sp-dcmd min-w-[32px] min-h-[32px] px-2 rounded border border-slate-200 dark:border-slate-700 italic hover:bg-slate-100 dark:hover:bg-slate-800" title="Italic">I</button>
              <button type="button" data-dcmd="insertUnorderedList" class="sp-dcmd min-w-[32px] min-h-[32px] px-2 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800" title="Bullet list">• List</button>
            </div>
          </div>
          <div
            id="sp-detailed-desc-editor"
            contenteditable="true"
            data-placeholder="Add learning outcomes, syllabus coverage, prerequisites, or target exam notes..."
            class="min-h-[110px] px-3.5 py-2.5 text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] focus:outline-none focus:border-[#6D28D9] reading-prose"
          >${b.detailedDescriptionHtml || ''}</div>
        </div>
      </div>

      <!-- Step 1 Bottom Action Bar -->
      <div class="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2.5">
          <button type="button" id="sp-reset-form-btn" class="min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap">
            Reset Form
          </button>
          <button type="button" id="sp-bottom-save-draft-btn" class="min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-[#DDD6FE] dark:border-violet-800 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-violet-950/30 whitespace-nowrap">
            Save as Draft
          </button>
        </div>

        <button type="button" id="sp-step1-next-btn" class="min-h-[46px] px-7 py-2.5 text-sm font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] hover:opacity-95 text-white shadow-sm whitespace-nowrap">
          Next Step →
        </button>
      </div>
    </section>
  `;
}

export function wireStep1Basic(ctx) {
  const { draft, markDirty, ensureDraftCreated, saveDraftToServer, goToStep, renderCurrentStepOnly } = ctx;
  const b = draft.basicDetails;

  const titleEl = document.getElementById('sp-title-input');
  const authorEl = document.getElementById('sp-author-input');
  const pubEl = document.getElementById('sp-publisher-input');
  const typeEl = document.getElementById('sp-type-select');
  const langEl = document.getElementById('sp-language-select');
  const catSearchEl = document.getElementById('sp-cat-search');
  const catEl = document.getElementById('sp-category-select');
  const subjEl = document.getElementById('sp-subject-select');
  const classEl = document.getElementById('sp-class-input');
  const chapterEl = document.getElementById('sp-chapter-input');
  const topicEl = document.getElementById('sp-topic-input');
  const minsEl = document.getElementById('sp-reading-mins');
  const shortDescEl = document.getElementById('sp-short-desc');
  const detailedDescEl = document.getElementById('sp-detailed-desc-editor');
  const coverInput = document.getElementById('sp-cover-file-input');
  const coverDropzone = document.getElementById('sp-cover-dropzone');
  const coverPreviewEl = document.getElementById('sp-cover-preview-frame');
  const coverDimsEl = document.getElementById('sp-cover-dimensions');
  const coverStatusEl = document.getElementById('sp-cover-upload-status');
  const coverRemoveBtn = document.getElementById('sp-cover-remove-btn');

  const updateCoverPreviewDom = (url, dimsLabel = '16:9 ratio') => {
    b.coverImageUrl = url || '';
    if (b.errors) delete b.errors;
    if (draft.errors?.coverImageUrl && b.coverImageUrl) {
      delete draft.errors.coverImageUrl;
    }
    if (coverRemoveBtn) {
      coverRemoveBtn.classList.toggle('hidden', !b.coverImageUrl);
    }
    if (!coverPreviewEl) return;
    if (!b.coverImageUrl) {
      coverPreviewEl.innerHTML = `
        <div class="p-5 text-center text-white space-y-1">
          <div class="font-display text-lg font-semibold">ScholarPress</div>
          <div class="text-xs text-violet-200">Learn. Create. Share. Earn.</div>
        </div>
      `;
      if (coverDimsEl) {
        b.coverDimensions = '16:9 ratio';
        coverDimsEl.textContent = '16:9 ratio';
      }
      return;
    }
    coverPreviewEl.innerHTML = `<img src="${esc(b.coverImageUrl)}" alt="Cover preview" referrerpolicy="no-referrer" class="w-full h-full object-cover" />`;
    const img = coverPreviewEl.querySelector('img');
    if (img && coverDimsEl) {
      img.onload = () => {
        if (img.naturalWidth && img.naturalHeight) {
          b.coverDimensions = `${img.naturalWidth} × ${img.naturalHeight} px`;
          coverDimsEl.textContent = b.coverDimensions;
        }
      };
      if (dimsLabel) {
        b.coverDimensions = dimsLabel;
        coverDimsEl.textContent = dimsLabel;
      }
    }
  };

  const handleCoverFile = async (file) => {
    if (!file) return;
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type || '') && !/\.(jpe?g|png|webp)$/i.test(file.name)) {
      showToast('Cover image must be JPG, JPEG, PNG, or WEBP.', 'error');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      showToast('Cover image must be 15MB or smaller.', 'error');
      return;
    }
    const localUrl = URL.createObjectURL(file);
    updateCoverPreviewDom(localUrl);
    b.coverStatusText = 'Uploading cover image (0%)...';
    if (coverStatusEl) coverStatusEl.textContent = b.coverStatusText;

    try {
      const cid = await ensureDraftCreated();
      const uploaded = await uploadFileResilient({
        contentId: cid,
        file,
        isPreview: true,
        setAsCover: true,
        onProgress: (pct) => {
          b.coverStatusText = `Uploading cover image (${pct}%)...`;
          if (coverStatusEl) coverStatusEl.textContent = b.coverStatusText;
        },
      });
      const finalUrl = uploaded?.file?.accessUrl || `/api/catalog/files/${uploaded?.file?.id}`;
      updateCoverPreviewDom(finalUrl);
      b.coverStatusText = `Verified & saved (${formatBytes(file.size)})`;
      if (coverStatusEl) coverStatusEl.textContent = b.coverStatusText;
      showToast('Cover image uploaded and verified.', 'success');
      markDirty();
    } catch (err) {
      b.coverStatusText = `Upload failed: ${err.message}`;
      if (coverStatusEl) coverStatusEl.textContent = b.coverStatusText;
      showToast(err.message || 'Cover image upload failed.', 'error');
    }
  };

  document.getElementById('sp-cover-choose-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    coverInput?.click();
  });
  coverDropzone?.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    coverInput?.click();
  });
  coverDropzone?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      coverInput?.click();
    }
  });
  coverDropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    coverDropzone.classList.add('border-[#6D28D9]', 'bg-violet-50');
  });
  coverDropzone?.addEventListener('dragleave', () => {
    coverDropzone.classList.remove('border-[#6D28D9]', 'bg-violet-50');
  });
  coverDropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    coverDropzone.classList.remove('border-[#6D28D9]', 'bg-violet-50');
    const file = e.dataTransfer?.files?.[0];
    if (file) handleCoverFile(file);
  });
  coverInput?.addEventListener('change', () => {
    if (coverInput.files?.[0]) handleCoverFile(coverInput.files[0]);
    coverInput.value = '';
  });

  coverRemoveBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    updateCoverPreviewDom('');
    b.coverStatusText = 'Cover removed — upload or select an editorial template';
    if (coverStatusEl) coverStatusEl.textContent = b.coverStatusText;
    markDirty();
  });

  document.querySelectorAll('.sp-preset-cover-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const url = btn.dataset.presetCover || '';
      updateCoverPreviewDom(url, '16:9 Editorial');
      b.coverStatusText = 'Editorial cover template applied';
      if (coverStatusEl) coverStatusEl.textContent = b.coverStatusText;
      document.querySelectorAll('.sp-preset-cover-btn').forEach((other) => {
        const isSel = other.dataset.presetCover === url;
        other.classList.toggle('border-[#6D28D9]', isSel);
        other.classList.toggle('bg-[#F7F6FF]', isSel);
      });
      markDirty();
    });
  });

  // Live counters & bindings
  titleEl?.addEventListener('input', () => {
    b.title = titleEl.value;
    const len = b.title.length;
    const counter = document.getElementById('sp-title-counter');
    if (counter) {
      counter.textContent = `${len}/${MAX_TITLE_LEN}`;
      counter.className = `text-xs font-mono tabular-nums ${
        len > MAX_TITLE_LEN
          ? 'text-[#DC2626]'
          : len >= MIN_TITLE_LEN
          ? 'text-[#16A34A]'
          : 'text-slate-500'
      }`;
    }
    if (draft.errors?.title && b.title.trim().length >= MIN_TITLE_LEN) {
      delete draft.errors.title;
      titleEl.classList.remove('border-[#DC2626]');
    }
    markDirty();
  });

  shortDescEl?.addEventListener('input', () => {
    b.shortDescription = shortDescEl.value;
    const len = b.shortDescription.trim().length;
    const counter = document.getElementById('sp-short-desc-counter');
    if (counter) {
      counter.textContent = `${b.shortDescription.length}/${MAX_SHORT_DESC_LEN} (min ${MIN_SHORT_DESC_LEN})`;
      counter.className = `text-xs font-mono tabular-nums ${
        len > MAX_SHORT_DESC_LEN
          ? 'text-[#DC2626]'
          : len >= MIN_SHORT_DESC_LEN
          ? 'text-[#16A34A]'
          : 'text-slate-500'
      }`;
    }
    if (draft.errors?.shortDescription && len >= MIN_SHORT_DESC_LEN && len <= MAX_SHORT_DESC_LEN) {
      delete draft.errors.shortDescription;
      shortDescEl.classList.remove('border-[#DC2626]');
    }
    markDirty();
  });

  authorEl?.addEventListener('input', () => {
    b.authorName = authorEl.value;
    markDirty();
  });
  pubEl?.addEventListener('input', () => {
    b.publisherName = pubEl.value;
    markDirty();
  });
  typeEl?.addEventListener('change', () => {
    b.contentType = typeEl.value;
    markDirty();
  });
  langEl?.addEventListener('change', () => {
    b.language = langEl.value;
    markDirty();
  });

  // Searchable Category + Dependent Subject
  const populateCategories = () => {
    if (!catEl) return;
    const q = (b.categorySearch || '').trim().toLowerCase();
    const list = (store.categories || []).filter((c) => !q || c.name.toLowerCase().includes(q));
    catEl.innerHTML = `<option value="">Select category...</option>${list
      .map(
        (c) =>
          `<option value="${c.id}" ${String(b.categoryId) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`
      )
      .join('')}`;
  };

  const populateSubjects = () => {
    if (!subjEl) return;
    const cid = b.categoryId;
    const list = cid
      ? (store.subjects || []).filter((s) => Number(s.categoryId) === Number(cid))
      : store.subjects || [];
    subjEl.innerHTML = `<option value="">Select subject (optional)...</option>${list
      .map(
        (s) =>
          `<option value="${s.id}" ${String(b.subjectId) === String(s.id) ? 'selected' : ''}>${esc(s.name)}</option>`
      )
      .join('')}`;
  };

  catSearchEl?.addEventListener('input', () => {
    b.categorySearch = catSearchEl.value;
    populateCategories();
  });
  catEl?.addEventListener('change', () => {
    b.categoryId = catEl.value;
    b.subjectId = '';
    if (draft.errors?.categoryId && b.categoryId) {
      delete draft.errors.categoryId;
      catEl.classList.remove('border-[#DC2626]');
    }
    populateSubjects();
    markDirty();
  });
  subjEl?.addEventListener('change', () => {
    b.subjectId = subjEl.value;
    markDirty();
  });

  // Tag Chip Input
  const renderTagChips = () => {
    const wrap = document.getElementById('sp-tag-chips');
    const countEl = document.getElementById('sp-tag-count');
    if (countEl) countEl.textContent = `${b.tags.length}/${MAX_TAGS} tags`;
    if (!wrap) return;
    wrap.innerHTML = b.tags
      .map(
        (tag, idx) => `
      <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#F7F6FF] dark:bg-violet-950/60 border border-[#DDD6FE] dark:border-violet-800 text-xs font-medium text-[#10145C] dark:text-violet-200">
        <span>${esc(tag)}</span>
        <button type="button" data-remove-tag-idx="${idx}" aria-label="Remove tag ${esc(tag)}" class="sp-rm-tag ml-0.5 text-slate-500 hover:text-[#DC2626] font-bold px-0.5">×</button>
      </span>
    `
      )
      .join('');
    wrap.querySelectorAll('.sp-rm-tag').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.removeTagIdx);
        b.tags.splice(i, 1);
        renderTagChips();
        markDirty();
      });
    });
  };
  renderTagChips();

  const tagEntryEl = document.getElementById('sp-tag-entry');
  const addTagFromInput = () => {
    const raw = (tagEntryEl?.value || '').trim();
    if (!raw) return;
    const pieces = raw
      .split(',')
      .map((x) => x.trim().toLowerCase().slice(0, 40))
      .filter(Boolean);
    let added = false;
    for (const p of pieces) {
      if (b.tags.length >= MAX_TAGS) break;
      if (!b.tags.includes(p)) {
        b.tags.push(p);
        added = true;
      }
    }
    if (tagEntryEl) tagEntryEl.value = '';
    if (added) {
      renderTagChips();
      markDirty();
    }
  };
  tagEntryEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTagFromInput();
    } else if (e.key === 'Backspace' && !tagEntryEl.value && b.tags.length > 0) {
      b.tags.pop();
      renderTagChips();
      markDirty();
    }
  });
  tagEntryEl?.addEventListener('blur', addTagFromInput);

  classEl?.addEventListener('input', () => {
    b.classLevel = classEl.value;
    markDirty();
  });
  chapterEl?.addEventListener('input', () => {
    b.chapter = chapterEl.value;
    markDirty();
  });
  topicEl?.addEventListener('input', () => {
    b.topic = topicEl.value;
    markDirty();
  });
  minsEl?.addEventListener('input', () => {
    b.readingTimeMins = Math.max(1, Number(minsEl.value || 8));
    markDirty();
  });

  // Mini Rich-Text toolbar for Detailed Description
  document.querySelectorAll('.sp-dcmd').forEach((btn) => {
    btn.addEventListener('click', () => {
      detailedDescEl?.focus();
      document.execCommand(btn.dataset.dcmd, false, null);
      b.detailedDescriptionHtml = detailedDescEl?.innerHTML || '';
      markDirty();
    });
  });
  detailedDescEl?.addEventListener('input', () => {
    b.detailedDescriptionHtml = detailedDescEl.innerHTML;
    markDirty();
  });

  // Save as Draft buttons
  document.getElementById('sp-step-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );
  document.getElementById('sp-bottom-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );

  // Reset Form Modal (never window.confirm)
  document.getElementById('sp-reset-form-btn')?.addEventListener('click', () => {
    openModal({
      title: 'Reset Upload Form?',
      bodyHtml: `
        <div class="space-y-4">
          <p class="text-sm text-slate-600 dark:text-slate-300">
            This will clear the fields on this wizard and reset your current draft session. Already-saved drafts remain in Draft Content.
          </p>
          <div class="flex items-center justify-end gap-2">
            <button type="button" id="sp-reset-cancel" class="min-h-[40px] px-4 py-2 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700">Cancel</button>
            <button type="button" id="sp-reset-confirm" class="min-h-[40px] px-4 py-2 text-xs font-semibold rounded-lg bg-[#DC2626] hover:bg-red-700 text-white">Reset Form</button>
          </div>
        </div>
      `,
      onMount: (close) => {
        document.getElementById('sp-reset-cancel')?.addEventListener('click', close);
        document.getElementById('sp-reset-confirm')?.addEventListener('click', () => {
          close();
          ctx.resetDraftState();
        });
      },
    });
  });

  // Next Step -> Validate Step 1, Persist Draft at step 2, Render ONLY Step 2
  document.getElementById('sp-step1-next-btn')?.addEventListener('click', async (e) => {
    addTagFromInput();
    const check = validateStep1Fields(draft);
    draft.errors = check.errors;
    if (!check.valid) {
      renderCurrentStepOnly();
      showToast('Please complete all required Basic Details highlighted in red.', 'error');
      const firstErrEl = document.querySelector('#sp-step-1-view .border-\\[\\#DC2626\\]');
      firstErrEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }

    const btn = e.currentTarget;
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      draft.maxCompletedStep = Math.max(draft.maxCompletedStep, 1);
      await goToStep(2, { persistStep: true });
    } catch (err) {
      btn.disabled = false;
      btn.textContent = origText;
      showToast(err.message || 'Unable to save Step 1 details.', 'error');
    }
  });
}
