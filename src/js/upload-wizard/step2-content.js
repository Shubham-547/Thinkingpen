import {
  apiFetch,
  esc,
  formatBytes,
  openImageLightbox,
  resolveVideoEmbed,
  showToast,
  uploadFileResilient,
} from '../api.js';
import {
  ACCEPTED_FILE_EXTS,
  classifyFileKind,
  createUuidKey,
  getVisibleAttachedFiles,
  sanitizeHttpUrlClient,
  validateStep2Fields,
} from './state.js';
import { renderInlineFieldError } from './shared-ui.js';

function sanitizeClientPreviewHtml(html) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('script, object, embed, link, meta, style, form').forEach((n) => n.remove());
  doc.querySelectorAll('*').forEach((el) => {
    Array.from(el.attributes).forEach((attr) => {
      const name = attr.name.toLowerCase();
      const val = String(attr.value || '').trim().toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      if ((name === 'href' || name === 'src') && /^(javascript|data:text\/html|vbscript):/.test(val)) {
        el.removeAttribute(attr.name);
      }
    });
    if (el.tagName === 'IFRAME') {
      const src = el.getAttribute('src') || '';
      if (!/^https:\/\/(www\.)?(youtube\.com\/embed|youtube-nocookie\.com\/embed|player\.vimeo\.com\/video|drive\.google\.com\/file)\//i.test(src)) {
        el.remove();
      }
    }
  });
  return doc.body.innerHTML;
}

function renderCodeLineNumbers(codeText) {
  const lines = Math.max(12, String(codeText || '').split('\n').length);
  return Array.from({ length: lines }, (_, i) => i + 1).join('\n');
}

export function renderStep2ContentHtml(draft) {
  const r = draft.contentResources;
  const errs = draft.errors || {};
  const visibleFiles = getVisibleAttachedFiles(draft);
  const ytResolved = r.externalVideoUrl ? resolveVideoEmbed(r.externalVideoUrl) : null;

  return `
    <section id="sp-step-2-view" data-active-wizard-step="2" class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-5 shadow-xs">
      <!-- Step 2 Header -->
      <div class="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100 dark:border-slate-800">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"/></svg>
          </div>
          <div>
            <h2 class="font-display text-lg sm:text-xl font-semibold text-[#10145C] dark:text-white">Step 2: Add Content</h2>
            <p class="text-xs text-slate-500 dark:text-slate-400">Upload documents, videos, images, slides, archives, YouTube links, or compose directly</p>
          </div>
        </div>
        <div class="flex items-center gap-2.5">
          <span id="sp-files-count-badge" class="text-xs font-mono font-semibold text-[#6D28D9] dark:text-violet-300 tabular-nums">
            ${visibleFiles.length} resource${visibleFiles.length === 1 ? '' : 's'} attached
          </span>
          <button type="button" id="sp-step-save-draft-btn" class="min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0">
            Save as Draft
          </button>
        </div>
      </div>

      ${errs.contentResource ? `<div class="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900">${renderInlineFieldError(errs.contentResource)}</div>` : ''}
      ${errs.uploadQueue ? `<div class="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs font-semibold text-amber-800 dark:text-amber-300">${esc(errs.uploadQueue)}</div>` : ''}

      <!-- Drag & Drop Multi-File Dropzone -->
      <div id="sp-main-dropzone" tabindex="0" role="button" aria-label="Drag and drop files" class="border-2 border-dashed border-violet-300 dark:border-violet-800 rounded-2xl p-6 sm:p-8 text-center bg-[#F7F6FF]/70 dark:bg-[#0B1120] hover:border-[#6D28D9] transition-colors cursor-pointer space-y-3">
        <div class="w-12 h-12 mx-auto rounded-full bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center">
          <svg class="w-6 h-6" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M12 11v7m0-7l-3 3m3-3l3 3"/></svg>
        </div>
        <div>
          <p class="text-sm sm:text-base font-semibold text-[#10145C] dark:text-white">Drag &amp; drop your files here</p>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Upload single or multiple files directly to your study resource</p>
        </div>
        <div>
          <button type="button" id="sp-choose-files-btn" class="min-h-[44px] px-6 py-2.5 text-sm font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] text-white hover:opacity-95 whitespace-nowrap">
            Choose Files
          </button>
        </div>
        <p class="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400">
          Supports: PDF, DOC, DOCX, PPT, PPTX, JPG, JPEG, PNG, WEBP, MP4, ZIP (Max 100MB per file)
        </p>
        <input type="file" id="sp-unified-file-input" multiple accept="${ACCEPTED_FILE_EXTS}" class="hidden" />
      </div>

      <!-- Active Upload Queue -->
      <div id="sp-upload-queue-wrap" class="hidden space-y-2">
        <div class="text-xs font-semibold text-[#10145C] dark:text-slate-200">Active Upload Queue</div>
        <div id="sp-upload-queue-list" class="space-y-2"></div>
      </div>

      <!-- 4 Quick Sources -->
      <div class="space-y-2.5">
        <div class="text-center text-xs font-semibold text-slate-500 dark:text-slate-400">Or Add from Other Sources</div>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <button type="button" id="sp-quick-video-btn" class="min-h-[70px] p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B1120] hover:border-[#6D28D9] flex flex-col items-center justify-center gap-1 text-center transition-colors">
            <span class="text-[#6D28D9] dark:text-violet-300 font-semibold text-xs">Add Video</span>
            <span class="text-[11px] text-slate-500">MP4 / WebM File</span>
          </button>
          <button type="button" id="sp-quick-images-btn" class="min-h-[70px] p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B1120] hover:border-[#6D28D9] flex flex-col items-center justify-center gap-1 text-center transition-colors">
            <span class="text-[#2563EB] dark:text-sky-400 font-semibold text-xs">Add Images</span>
            <span class="text-[11px] text-slate-500">JPG, PNG, WEBP</span>
          </button>
          <button type="button" id="sp-quick-docs-btn" class="min-h-[70px] p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B1120] hover:border-[#6D28D9] flex flex-col items-center justify-center gap-1 text-center transition-colors">
            <span class="text-[#10145C] dark:text-indigo-300 font-semibold text-xs">Add Document</span>
            <span class="text-[11px] text-slate-500">PDF, DOC, PPT, ZIP</span>
          </button>
          <button type="button" id="sp-quick-link-btn" class="min-h-[70px] p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0B1120] hover:border-[#6D28D9] flex flex-col items-center justify-center gap-1 text-center transition-colors">
            <span class="text-[#9333EA] dark:text-fuchsia-300 font-semibold text-xs">Add Link</span>
            <span class="text-[11px] text-slate-500">Reference URL</span>
          </button>
        </div>
        <input type="file" id="sp-quick-video-input" accept="video/mp4,video/webm,.mp4,.webm" class="hidden" />
        <input type="file" id="sp-quick-images-input" multiple accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" class="hidden" />
        <input type="file" id="sp-quick-docs-input" multiple accept=".pdf,.doc,.docx,.ppt,.pptx,.zip" class="hidden" />
      </div>

      <!-- Inline External Link Form -->
      <div id="sp-link-panel" class="${r.linkPanelOpen ? '' : 'hidden '}rounded-xl border border-[#DDD6FE] dark:border-slate-700 bg-[#F7F6FF]/70 dark:bg-[#0B1120] p-4 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs font-semibold text-[#10145C] dark:text-white">Attach External Study Reference Link (HTTP / HTTPS)</span>
          <button type="button" id="sp-link-cancel-btn" class="text-xs text-slate-500 hover:underline">Close</button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <input id="sp-link-title-input" type="text" maxlength="160" value="${esc(r.linkTitleDraft || '')}" placeholder="Resource title (e.g. GitHub Repository / Dataset)" class="sm:col-span-5 min-h-[42px] px-3 py-2 text-xs sm:text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
          <input id="sp-link-url-input" type="url" maxlength="1000" value="${esc(r.linkUrlDraft || '')}" placeholder="https://example.com/resource" class="sm:col-span-5 min-h-[42px] px-3 py-2 text-xs sm:text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
          <button type="button" id="sp-link-save-btn" class="sm:col-span-2 min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl bg-[#6D28D9] text-white hover:bg-[#5B21B6] whitespace-nowrap">Add Link</button>
        </div>
      </div>

      <!-- Attached Resources with Real Thumbnails & Playable Video Previews -->
      <div id="sp-attached-files-list" class="space-y-2.5"></div>

      <!-- Expandable Add YouTube Content (Optional) -->
      <div class="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-[#0B1120] overflow-hidden">
        <button type="button" id="sp-yt-toggle-btn" class="w-full min-h-[54px] px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-slate-100/70 dark:hover:bg-slate-800/50 transition-colors">
          <div class="flex items-center gap-3 min-w-0">
            <span class="w-8 h-6 rounded bg-red-600 text-white text-[11px] font-bold flex items-center justify-center shrink-0">YT</span>
            <div class="min-w-0">
              <div class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-white">Add YouTube Content (Optional)</div>
              <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate">Add a single video or complete playlist from YouTube with title &amp; preview.</div>
            </div>
          </div>
          <span id="sp-yt-chevron" class="text-xs font-semibold text-slate-500 shrink-0">${r.ytExpanded || ytResolved ? 'Hide ▲' : 'Expand ▼'}</span>
        </button>

        <div id="sp-yt-body" class="${r.ytExpanded || ytResolved ? '' : 'hidden '}p-4 border-t border-slate-200 dark:border-slate-800 space-y-3 bg-white dark:bg-[#111A2E]">
          <div class="flex flex-col sm:flex-row gap-2">
            <input id="sp-yt-url-input" type="url" value="${esc(r.externalVideoUrl || '')}" placeholder="https://www.youtube.com/watch?v=... or https://www.youtube.com/playlist?list=..." class="flex-1 min-h-[44px] px-3.5 py-2 text-xs sm:text-sm rounded-xl border ${
              errs.externalVideoUrl ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
            } bg-slate-50 dark:bg-[#0B1120]" />
            <div class="flex items-center gap-2 shrink-0">
              <button type="button" id="sp-yt-fetch-btn" class="min-h-[44px] px-4 py-2 text-xs font-semibold rounded-xl bg-[#6D28D9] hover:bg-[#5B21B6] text-white whitespace-nowrap">Validate &amp; Preview</button>
              <button type="button" id="sp-yt-clear-btn" class="${r.externalVideoUrl ? '' : 'hidden '}min-h-[44px] px-3.5 py-2 text-xs font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 whitespace-nowrap">Remove</button>
            </div>
          </div>
          ${renderInlineFieldError(errs.externalVideoUrl)}

          <div class="grid grid-cols-1 gap-3">
            <div>
              <label for="sp-yt-title-input" class="block text-xs font-semibold text-[#10145C] dark:text-slate-200 mb-1">Video / Playlist Title (Optional)</label>
              <input id="sp-yt-title-input" type="text" maxlength="160" value="${esc(r.externalVideoTitle || '')}" placeholder="Custom lecture or playlist title..." class="w-full min-h-[40px] px-3 py-2 text-xs sm:text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
            </div>
            <div>
              <label for="sp-yt-desc-input" class="block text-xs font-semibold text-[#10145C] dark:text-slate-200 mb-1">Video Description (Optional)</label>
              <textarea id="sp-yt-desc-input" rows="2" maxlength="1000" placeholder="Add lecture outline, timestamps, or key takeaways..." class="w-full px-3 py-2 text-xs sm:text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">${esc(r.ytDescription || '')}</textarea>
            </div>
          </div>

          <div id="sp-yt-preview-box" class="hidden rounded-xl border border-slate-200 dark:border-slate-700 p-3.5 space-y-3 bg-slate-50/70 dark:bg-[#0B1120]"></div>
        </div>
      </div>

      <!-- Content Editor (Optional) — Rich Text & Code Modes -->
      <div id="sp-editor-container" class="rounded-xl border border-slate-200 dark:border-slate-700 overflow-hidden bg-white dark:bg-[#111A2E]">
        <div class="px-3.5 py-2.5 bg-slate-50/90 dark:bg-[#0B1120] border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-white">Content Editor (Optional)</div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">Write study notes directly or insert tables, images, and embedded videos</div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" id="sp-mode-richtext" class="min-h-[36px] px-3 py-1 text-xs font-semibold rounded-lg ${r.editorMode !== 'code' ? 'bg-[#6D28D9] text-white' : 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'}">Rich Text</button>
            <button type="button" id="sp-mode-code" class="min-h-[36px] px-3 py-1 text-xs font-semibold rounded-lg ${r.editorMode === 'code' ? 'bg-[#6D28D9] text-white' : 'border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'}">&lt;/&gt; Code</button>
            <button type="button" id="sp-code-preview-btn" class="${r.editorMode === 'code' ? '' : 'hidden '}min-h-[36px] px-3 py-1 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300">
              ${r.codePreviewOpen ? 'Hide Preview' : 'Preview HTML'}
            </button>
            <button type="button" id="sp-editor-fullscreen-btn" class="min-h-[36px] px-3 py-1 text-xs font-semibold rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300">Fullscreen</button>
          </div>
        </div>

        <!-- Rich-Text Formatting Toolbar -->
        <div id="sp-editor-toolbar" class="${r.editorMode === 'code' ? 'opacity-50 pointer-events-none ' : ''}px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-1 bg-white dark:bg-[#111A2E]">
          <button type="button" data-cmd="bold" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs font-bold hover:bg-slate-100 dark:hover:bg-slate-800" title="Bold">B</button>
          <button type="button" data-cmd="italic" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs italic hover:bg-slate-100 dark:hover:bg-slate-800" title="Italic">I</button>
          <button type="button" data-cmd="underline" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs underline hover:bg-slate-100 dark:hover:bg-slate-800" title="Underline">U</button>
          <button type="button" data-cmd="strikeThrough" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs line-through hover:bg-slate-100 dark:hover:bg-slate-800" title="Strikethrough">S</button>
          <span class="w-px h-5 bg-slate-200 dark:bg-slate-700 mx-0.5"></span>
          <button type="button" data-cmd="formatBlock" data-val="H2" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800" title="Heading 2">H2</button>
          <button type="button" data-cmd="formatBlock" data-val="H3" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800" title="Heading 3">H3</button>
          <button type="button" data-cmd="formatBlock" data-val="P" class="sp-ecmd min-w-[32px] min-h-[32px] px-2 rounded text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800" title="Paragraph">P</button>
          <span class="w-px h-5 bg-slate-200 dark:bg-slate-700 mx-0.5"></span>
          <button type="button" data-cmd="insertUnorderedList" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Bullet List">• List</button>
          <button type="button" data-cmd="insertOrderedList" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Numbered List">1. List</button>
          <button type="button" data-cmd="justifyLeft" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Align Left">Left</button>
          <button type="button" data-cmd="justifyCenter" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Align Center">Center</button>
          <button type="button" data-cmd="justifyRight" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Align Right">Right</button>
          <span class="w-px h-5 bg-slate-200 dark:bg-slate-700 mx-0.5"></span>
          <button type="button" id="sp-ed-insert-link" class="min-h-[32px] px-2 rounded text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800" title="Insert Hyperlink">Link</button>
          <button type="button" id="sp-ed-insert-img" class="min-h-[32px] px-2 rounded text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800" title="Insert Inline Image">Image</button>
          <button type="button" id="sp-ed-insert-video" class="min-h-[32px] px-2 rounded text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800" title="Insert Video URL">Video</button>
          <button type="button" id="sp-ed-insert-table" class="min-h-[32px] px-2 rounded text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800" title="Insert Table">Table</button>
          <button type="button" data-cmd="undo" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Undo">Undo</button>
          <button type="button" data-cmd="redo" class="sp-ecmd min-h-[32px] px-2 rounded text-xs hover:bg-slate-100 dark:hover:bg-slate-800" title="Redo">Redo</button>
          <input type="file" id="sp-ed-img-input" accept="image/jpeg,image/png,image/webp,image/gif" class="hidden" />
        </div>

        <!-- Inline Link Insert Popover -->
        <div id="sp-ed-link-popover" class="hidden px-3.5 py-2.5 bg-violet-50/80 dark:bg-[#0B1120] border-b border-violet-200 dark:border-slate-800 flex flex-wrap items-center gap-2">
          <input id="sp-ed-link-url" type="url" placeholder="https://example.com" class="flex-1 min-w-[200px] min-h-[36px] px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
          <button type="button" id="sp-ed-link-apply" class="min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#6D28D9] text-white">Insert Link</button>
          <button type="button" id="sp-ed-link-close" class="min-h-[36px] px-2.5 py-1.5 text-xs text-slate-500">Cancel</button>
        </div>

        <!-- Inline Video URL Insert Popover -->
        <div id="sp-ed-video-popover" class="hidden px-3.5 py-2.5 bg-violet-50/80 dark:bg-[#0B1120] border-b border-violet-200 dark:border-slate-800 flex flex-wrap items-center gap-2">
          <input id="sp-ed-video-url" type="url" placeholder="Paste YouTube or Vimeo link to embed in notes..." class="flex-1 min-w-[220px] min-h-[36px] px-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-[#111A2E]" />
          <button type="button" id="sp-ed-video-apply" class="min-h-[36px] px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#6D28D9] text-white">Embed Video</button>
          <button type="button" id="sp-ed-video-close" class="min-h-[36px] px-2.5 py-1.5 text-xs text-slate-500">Cancel</button>
        </div>

        <!-- Rich Text Content Area -->
        <div
          id="sp-body-rich-editor"
          contenteditable="true"
          data-placeholder="Write your educational notes, derivations, step-by-step explanations, or code examples here..."
          class="${r.editorMode === 'code' ? 'hidden ' : ''}min-h-[260px] p-4 sm:p-5 text-sm leading-relaxed focus:outline-none reading-prose"
        >${r.bodyHtml || ''}</div>

        <!-- Code Editor Mode with Line Numbers -->
        <div id="sp-code-editor-wrap" class="${r.editorMode === 'code' ? 'flex ' : 'hidden '}bg-slate-950 text-emerald-300 font-mono text-xs border-t border-slate-800">
          <pre id="sp-code-line-numbers" aria-hidden="true" class="select-none py-4 px-3 text-right text-slate-500 bg-slate-900/90 border-r border-slate-800 leading-relaxed min-w-[44px] overflow-hidden">${renderCodeLineNumbers(r.bodyHtml)}</pre>
          <textarea
            id="sp-body-code-editor"
            rows="14"
            spellcheck="false"
            class="flex-1 min-h-[260px] p-4 text-xs font-mono leading-relaxed bg-slate-950 text-emerald-300 focus:outline-none resize-y"
          >${esc(r.bodyHtml || '')}</textarea>
        </div>

        <!-- Safe Code HTML Preview Panel -->
        <div id="sp-code-preview-panel" class="${r.editorMode === 'code' && r.codePreviewOpen ? '' : 'hidden '}p-4 sm:p-5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120]">
          <div class="text-[11px] font-semibold text-slate-500 mb-2">Sanitized Rendered Preview</div>
          <div id="sp-code-preview-render" class="reading-prose text-sm">${sanitizeClientPreviewHtml(r.bodyHtml)}</div>
        </div>
      </div>

      <!-- Step 2 Navigation Bar -->
      <div class="pt-4 border-t border-slate-100 dark:border-slate-800 flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2.5">
          <button type="button" id="sp-step2-prev-btn" class="min-h-[44px] px-5 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#10145C] dark:text-slate-200 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap">
            ← Previous Step
          </button>
          <button type="button" id="sp-bottom-save-draft-btn" class="min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap">
            Save as Draft
          </button>
        </div>

        <button type="button" id="sp-step2-next-btn" class="min-h-[46px] px-7 py-2.5 text-sm font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] hover:opacity-95 text-white shadow-sm whitespace-nowrap">
          Next Step →
        </button>
      </div>
    </section>
  `;
}

export function wireStep2Content(ctx) {
  const { draft, markDirty, ensureDraftCreated, saveDraftToServer, goToStep, renderCurrentStepOnly } = ctx;
  const r = draft.contentResources;
  let savedRange = null;

  const richEl = document.getElementById('sp-body-rich-editor');
  const codeEl = document.getElementById('sp-body-code-editor');
  const lineNumsEl = document.getElementById('sp-code-line-numbers');
  const codeWrapEl = document.getElementById('sp-code-editor-wrap');
  const codePreviewPanel = document.getElementById('sp-code-preview-panel');
  const codePreviewRender = document.getElementById('sp-code-preview-render');
  const ytUrlEl = document.getElementById('sp-yt-url-input');
  const ytTitleEl = document.getElementById('sp-yt-title-input');
  const ytDescEl = document.getElementById('sp-yt-desc-input');
  const ytPreviewBox = document.getElementById('sp-yt-preview-box');
  const ytClearBtn = document.getElementById('sp-yt-clear-btn');

  // Render Upload Queue
  const renderUploadQueue = () => {
    const wrap = document.getElementById('sp-upload-queue-wrap');
    const list = document.getElementById('sp-upload-queue-list');
    if (!wrap || !list) return;
    if (!r.uploadQueue.length) {
      wrap.classList.add('hidden');
      list.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    list.innerHTML = r.uploadQueue
      .map(
        (q) => `
      <div class="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120] space-y-2">
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div class="min-w-0">
            <div class="font-semibold text-[#10145C] dark:text-white truncate">${esc(q.name)}</div>
            <div class="text-[11px] text-slate-500 tabular-nums">${formatBytes(q.size)} · ${
              q.status === 'error'
                ? `<span class="text-[#DC2626] font-semibold">Failed: ${esc(q.errorMsg || 'Upload error')}</span>`
                : q.status === 'done'
                ? '<span class="text-[#16A34A] font-semibold">Verified &amp; Stored</span>'
                : `Uploading (${q.progress}%)`
            }</div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${
              q.status === 'error'
                ? `<button type="button" data-retry-qid="${esc(q.localId)}" class="sp-retry-q px-2.5 py-1 text-xs font-semibold rounded-lg bg-[#6D28D9] text-white">Retry</button>`
                : ''
            }
            <button type="button" data-dismiss-qid="${esc(q.localId)}" class="sp-dismiss-q px-2 py-1 text-xs text-slate-500 hover:text-[#DC2626]">Remove</button>
          </div>
        </div>
        <div class="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
          <div class="h-full transition-all duration-150 ${
            q.status === 'error' ? 'bg-[#DC2626]' : q.status === 'done' ? 'bg-[#16A34A]' : 'bg-[#6D28D9]'
          }" style="width:${q.progress}%"></div>
        </div>
      </div>
    `
      )
      .join('');

    list.querySelectorAll('.sp-retry-q').forEach((btn) => {
      btn.addEventListener('click', () => {
        const entry = r.uploadQueue.find((x) => x.localId === btn.dataset.retryQid);
        if (entry?.file) {
          r.uploadQueue = r.uploadQueue.filter((x) => x.localId !== entry.localId);
          startFileUpload(entry.file);
        }
      });
    });
    list.querySelectorAll('.sp-dismiss-q').forEach((btn) => {
      btn.addEventListener('click', () => {
        r.uploadQueue = r.uploadQueue.filter((x) => x.localId !== btn.dataset.dismissQid);
        renderUploadQueue();
      });
    });
  };

  // Render Attached Files w/ Real Image Thumbnails & Playable Video Preview
  const renderAttachedFiles = () => {
    const list = document.getElementById('sp-attached-files-list');
    const badge = document.getElementById('sp-files-count-badge');
    const visibleFiles = getVisibleAttachedFiles(draft);
    if (badge) {
      badge.textContent = `${visibleFiles.length} resource${visibleFiles.length === 1 ? '' : 's'} attached`;
    }
    if (!list) return;
    if (!visibleFiles.length) {
      list.innerHTML = `<div class="text-xs text-slate-500 dark:text-slate-400 py-2">No uploaded files or reference links attached yet. You can upload files above, embed a YouTube video/playlist, or write directly in the editor.</div>`;
      return;
    }

    list.innerHTML = visibleFiles
      .map((f) => {
        const kind = classifyFileKind(f);
        const isLink = f.fileType === 'link';
        const isImg = kind === 'Image' && f.accessUrl;
        const isVid = kind === 'Video' && f.accessUrl;

        return `
        <div class="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120] p-3 space-y-2.5 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0 flex-1">
              ${
                isImg
                  ? `<button type="button" data-zoom-src="${esc(f.accessUrl)}" data-zoom-title="${esc(f.originalName)}" class="sp-zoom-attached w-14 h-10 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 shrink-0 bg-slate-100">
                      <img src="${esc(f.accessUrl)}" alt="${esc(f.originalName)}" referrerpolicy="no-referrer" class="w-full h-full object-cover" />
                    </button>`
                  : `<span class="px-2 py-1 rounded-lg bg-violet-100/80 dark:bg-violet-950/60 text-[#6D28D9] dark:text-violet-300 font-semibold shrink-0">${esc(kind)}</span>`
              }
              <div class="min-w-0 flex-1">
                <div class="font-semibold text-[#10145C] dark:text-white truncate">${esc(f.originalName)}</div>
                <div class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums flex flex-wrap items-center gap-2">
                  <span>${isLink ? esc(f.externalVideoUrl || '') : formatBytes(f.sizeBytes)}</span>
                  <span aria-hidden="true">·</span>
                  <span class="text-[#16A34A] dark:text-emerald-400 font-medium">${esc(f.scanStatus === 'clean' || isLink ? 'Verified' : f.scanStatus || 'Verified')}</span>
                </div>
              </div>
            </div>

            <div class="flex items-center gap-2 shrink-0">
              ${
                isImg
                  ? `<button type="button" data-zoom-src="${esc(f.accessUrl)}" data-zoom-title="${esc(f.originalName)}" class="sp-zoom-attached min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold">Preview</button>`
                  : ''
              }
              ${
                (isLink && f.externalVideoUrl) || (kind === 'PDF' && f.accessUrl)
                  ? `<a href="${esc(isLink ? f.externalVideoUrl : f.accessUrl)}" target="_blank" rel="noopener noreferrer" class="min-h-[36px] inline-flex items-center px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 font-semibold">Open ↗</a>`
                  : ''
              }
              <button type="button" data-del-file-id="${f.id}" class="sp-del-attached-file min-h-[36px] px-3 py-1 rounded-lg border border-red-200 dark:border-red-900/60 text-[#DC2626] dark:text-rose-400 font-semibold hover:bg-red-50 dark:hover:bg-red-950/30">Remove</button>
            </div>
          </div>

          ${
            isVid
              ? `<div class="rounded-lg overflow-hidden bg-black border border-slate-200 dark:border-slate-700">
                  <video src="${esc(f.accessUrl)}" controls preload="metadata" class="w-full max-h-56"></video>
                </div>`
              : ''
          }
        </div>
      `;
      })
      .join('');

    list.querySelectorAll('.sp-zoom-attached').forEach((btn) => {
      btn.addEventListener('click', () => {
        openImageLightbox({
          src: btn.dataset.zoomSrc,
          caption: btn.dataset.zoomTitle,
        });
      });
    });

    list.querySelectorAll('.sp-del-attached-file').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fid = Number(btn.dataset.delFileId);
        btn.disabled = true;
        btn.textContent = 'Removing...';
        try {
          await apiFetch(`/api/creator/files/${fid}`, { method: 'DELETE' });
          r.files = r.files.filter((x) => Number(x.id) !== fid);
          renderAttachedFiles();
          markDirty();
          showToast('Resource removed.', 'success');
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Remove';
          showToast(err.message || 'Unable to remove resource.', 'error');
        }
      });
    });
  };
  renderAttachedFiles();
  renderUploadQueue();

  async function startFileUpload(file) {
    if (!file) return;
    if (file.size > 100 * 1024 * 1024) {
      showToast(`"${file.name}" exceeds the 100MB maximum limit.`, 'error');
      return;
    }
    const localId = createUuidKey();
    const itemEntry = {
      localId,
      file,
      name: file.name,
      size: file.size,
      progress: 4,
      status: 'uploading',
      errorMsg: '',
    };
    r.uploadQueue.push(itemEntry);
    if (draft.errors?.contentResource) delete draft.errors.contentResource;
    renderUploadQueue();

    try {
      const cid = await ensureDraftCreated();
      const res = await uploadFileResilient({
        contentId: cid,
        file,
        isPreview: false,
        setAsCover: false,
        onProgress: (pct) => {
          itemEntry.progress = pct;
          renderUploadQueue();
        },
      });
      itemEntry.progress = 100;
      itemEntry.status = 'done';
      if (res?.file && !r.files.some((x) => Number(x.id) === Number(res.file.id))) {
        r.files.push(res.file);
      }
      renderUploadQueue();
      renderAttachedFiles();
      markDirty();
      showToast(
        res?.duplicate ? `Reused verified file "${file.name}".` : `Uploaded "${file.name}".`,
        'success'
      );
      setTimeout(() => {
        r.uploadQueue = r.uploadQueue.filter((q) => q.localId !== localId);
        renderUploadQueue();
      }, 1400);
    } catch (err) {
      itemEntry.status = 'error';
      itemEntry.errorMsg = err.message || 'Upload rejected';
      renderUploadQueue();
      showToast(err.message || `Failed to upload "${file.name}".`, 'error');
    }
  }

  const handleMultiFileSelect = (fileList) => {
    const arr = Array.from(fileList || []);
    if (!arr.length) return;
    arr.forEach((f) => startFileUpload(f));
  };

  // Drag-and-drop & Quick Sources
  const mainDropzone = document.getElementById('sp-main-dropzone');
  const unifiedInput = document.getElementById('sp-unified-file-input');
  document.getElementById('sp-choose-files-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    unifiedInput?.click();
  });
  mainDropzone?.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    unifiedInput?.click();
  });
  mainDropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    mainDropzone.classList.add('border-[#6D28D9]', 'bg-violet-50');
  });
  mainDropzone?.addEventListener('dragleave', () => {
    mainDropzone.classList.remove('border-[#6D28D9]', 'bg-violet-50');
  });
  mainDropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    mainDropzone.classList.remove('border-[#6D28D9]', 'bg-violet-50');
    handleMultiFileSelect(e.dataTransfer?.files);
  });
  unifiedInput?.addEventListener('change', () => {
    handleMultiFileSelect(unifiedInput.files);
    unifiedInput.value = '';
  });

  const qVidInput = document.getElementById('sp-quick-video-input');
  const qImgInput = document.getElementById('sp-quick-images-input');
  const qDocInput = document.getElementById('sp-quick-docs-input');

  document.getElementById('sp-quick-video-btn')?.addEventListener('click', () => qVidInput?.click());
  document.getElementById('sp-quick-images-btn')?.addEventListener('click', () => qImgInput?.click());
  document.getElementById('sp-quick-docs-btn')?.addEventListener('click', () => qDocInput?.click());
  qVidInput?.addEventListener('change', () => {
    handleMultiFileSelect(qVidInput.files);
    qVidInput.value = '';
  });
  qImgInput?.addEventListener('change', () => {
    handleMultiFileSelect(qImgInput.files);
    qImgInput.value = '';
  });
  qDocInput?.addEventListener('change', () => {
    handleMultiFileSelect(qDocInput.files);
    qDocInput.value = '';
  });

  // External Link Panel with strict HTTP/HTTPS check
  const linkPanel = document.getElementById('sp-link-panel');
  const linkTitleEl = document.getElementById('sp-link-title-input');
  const linkUrlEl = document.getElementById('sp-link-url-input');
  linkTitleEl?.addEventListener('input', () => {
    r.linkTitleDraft = linkTitleEl.value;
  });
  linkUrlEl?.addEventListener('input', () => {
    r.linkUrlDraft = linkUrlEl.value;
  });
  document.getElementById('sp-quick-link-btn')?.addEventListener('click', () => {
    r.linkPanelOpen = !r.linkPanelOpen;
    linkPanel?.classList.toggle('hidden', !r.linkPanelOpen);
    if (r.linkPanelOpen) linkTitleEl?.focus();
  });
  document.getElementById('sp-link-cancel-btn')?.addEventListener('click', () => {
    r.linkPanelOpen = false;
    linkPanel?.classList.add('hidden');
  });
  document.getElementById('sp-link-save-btn')?.addEventListener('click', async () => {
    const safeUrl = sanitizeHttpUrlClient(linkUrlEl?.value || '');
    if (!safeUrl) {
      showToast('Please enter a valid HTTP or HTTPS URL (javascript: or data: links are blocked).', 'error');
      return;
    }
    const titleVal = (linkTitleEl?.value || '').trim();
    const btn = document.getElementById('sp-link-save-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Adding...';
    }
    try {
      const cid = await ensureDraftCreated();
      const res = await apiFetch(`/api/creator/contents/${cid}/links`, {
        method: 'POST',
        body: { title: titleVal || 'Study Resource Link', url: safeUrl },
      });
      if (res?.file && !r.files.some((x) => Number(x.id) === Number(res.file.id))) {
        r.files.push(res.file);
      }
      r.linkTitleDraft = '';
      r.linkUrlDraft = '';
      r.linkPanelOpen = false;
      if (linkTitleEl) linkTitleEl.value = '';
      if (linkUrlEl) linkUrlEl.value = '';
      linkPanel?.classList.add('hidden');
      renderAttachedFiles();
      markDirty();
      showToast('External reference link attached.', 'success');
    } catch (err) {
      showToast(err.message || 'Unable to attach link.', 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Add Link';
      }
    }
  });

  // Expandable YouTube Video & Playlist Panel
  const renderYtPreview = (metaOrEmbed) => {
    if (!ytPreviewBox) return;
    if (!metaOrEmbed?.embedUrl) {
      ytPreviewBox.classList.add('hidden');
      ytPreviewBox.innerHTML = '';
      if (ytClearBtn) ytClearBtn.classList.add('hidden');
      return;
    }
    ytPreviewBox.classList.remove('hidden');
    if (ytClearBtn) ytClearBtn.classList.remove('hidden');
    const isPlaylist = Boolean(metaOrEmbed.isPlaylist);
    ytPreviewBox.innerHTML = `
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-semibold text-red-700 dark:text-red-400">${isPlaylist ? 'YouTube Playlist' : 'YouTube Video'}</span>
            ${metaOrEmbed.authorName ? `<span aria-hidden="true" class="text-slate-400">·</span><span class="text-slate-600 dark:text-slate-300 truncate">${esc(metaOrEmbed.authorName)}</span>` : ''}
          </div>
          ${r.externalVideoTitle || metaOrEmbed.title ? `<div class="font-semibold text-[#10145C] dark:text-white mt-0.5 truncate">${esc(r.externalVideoTitle || metaOrEmbed.title)}</div>` : ''}
        </div>
        <a href="${esc(metaOrEmbed.watchUrl)}" target="_blank" rel="noopener noreferrer" class="font-semibold text-[#6D28D9] dark:text-sky-400 hover:underline whitespace-nowrap shrink-0">Open on YouTube ↗</a>
      </div>
      <div class="aspect-video w-full rounded-xl overflow-hidden bg-black border border-slate-200 dark:border-slate-700">
        <iframe src="${esc(metaOrEmbed.embedUrl)}" title="${esc(r.externalVideoTitle || metaOrEmbed.title || 'YouTube preview')}" class="w-full h-full border-0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>
      </div>
    `;
  };

  const validateAndFetchYt = async (silent = false) => {
    const rawUrl = (ytUrlEl?.value || '').trim();
    r.externalVideoUrl = rawUrl;
    if (!rawUrl) {
      r.ytMeta = null;
      renderYtPreview(null);
      return;
    }
    const localResolved = resolveVideoEmbed(rawUrl);
    if (!localResolved) {
      if (!silent) showToast('Enter a valid YouTube video or playlist URL.', 'error');
      return;
    }
    const fetchBtn = document.getElementById('sp-yt-fetch-btn');
    if (fetchBtn) {
      fetchBtn.disabled = true;
      fetchBtn.textContent = 'Validating...';
    }
    try {
      const meta = await apiFetch(`/api/creator/youtube-metadata?url=${encodeURIComponent(rawUrl)}`, {
        noCache: true,
      });
      r.ytMeta = meta;
      if (!r.externalVideoTitle && meta?.title && ytTitleEl) {
        r.externalVideoTitle = meta.title;
        ytTitleEl.value = meta.title;
      }
      renderYtPreview(meta);
      if (draft.errors?.contentResource) delete draft.errors.contentResource;
      if (draft.errors?.externalVideoUrl) delete draft.errors.externalVideoUrl;
      if (!silent) showToast(`${meta.isPlaylist ? 'YouTube Playlist' : 'YouTube Video'} verified.`, 'success');
    } catch {
      r.ytMeta = localResolved;
      renderYtPreview(localResolved);
    } finally {
      if (fetchBtn) {
        fetchBtn.disabled = false;
        fetchBtn.textContent = 'Validate & Preview';
      }
    }
  };

  document.getElementById('sp-yt-toggle-btn')?.addEventListener('click', () => {
    const body = document.getElementById('sp-yt-body');
    const chev = document.getElementById('sp-yt-chevron');
    if (!body) return;
    r.ytExpanded = !body.classList.toggle('hidden');
    if (chev) chev.textContent = r.ytExpanded ? 'Hide ▲' : 'Expand ▼';
  });
  document.getElementById('sp-yt-fetch-btn')?.addEventListener('click', () => validateAndFetchYt(false));
  ytUrlEl?.addEventListener('change', () => {
    validateAndFetchYt(true);
    markDirty();
  });
  ytTitleEl?.addEventListener('input', () => {
    r.externalVideoTitle = ytTitleEl.value;
    markDirty();
  });
  ytDescEl?.addEventListener('input', () => {
    r.ytDescription = ytDescEl.value;
    markDirty();
  });
  ytClearBtn?.addEventListener('click', () => {
    if (ytUrlEl) ytUrlEl.value = '';
    if (ytTitleEl) ytTitleEl.value = '';
    if (ytDescEl) ytDescEl.value = '';
    r.externalVideoUrl = '';
    r.externalVideoTitle = '';
    r.ytDescription = '';
    r.ytMeta = null;
    renderYtPreview(null);
    markDirty();
  });
  if (r.externalVideoUrl.trim()) {
    validateAndFetchYt(true);
  }

  // Rich Text & Code Editor Wiring
  const saveSelection = () => {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && richEl?.contains(sel.anchorNode)) {
      savedRange = sel.getRangeAt(0);
    }
  };
  const restoreSelection = () => {
    if (!savedRange) return;
    const sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(savedRange);
    }
  };

  const syncCodeLineNumbers = () => {
    if (lineNumsEl && codeEl) {
      lineNumsEl.textContent = renderCodeLineNumbers(codeEl.value);
    }
  };

  richEl?.addEventListener('keyup', saveSelection);
  richEl?.addEventListener('mouseup', saveSelection);
  richEl?.addEventListener('input', () => {
    r.bodyHtml = richEl.innerHTML;
    markDirty();
  });
  codeEl?.addEventListener('input', () => {
    r.bodyHtml = codeEl.value;
    syncCodeLineNumbers();
    if (r.codePreviewOpen && codePreviewRender) {
      codePreviewRender.innerHTML = sanitizeClientPreviewHtml(r.bodyHtml);
    }
    markDirty();
  });
  codeEl?.addEventListener('scroll', () => {
    if (lineNumsEl) lineNumsEl.scrollTop = codeEl.scrollTop;
  });

  const setEditorMode = (nextMode) => {
    if (nextMode === r.editorMode) return;
    if (nextMode === 'code') {
      if (richEl) r.bodyHtml = richEl.innerHTML;
      if (codeEl) codeEl.value = r.bodyHtml;
      syncCodeLineNumbers();
      richEl?.classList.add('hidden');
      codeWrapEl?.classList.remove('hidden');
      codeWrapEl?.classList.add('flex');
      document.getElementById('sp-editor-toolbar')?.classList.add('opacity-50', 'pointer-events-none');
      document.getElementById('sp-code-preview-btn')?.classList.remove('hidden');
      document.getElementById('sp-mode-code')?.classList.add('bg-[#6D28D9]', 'text-white');
      document.getElementById('sp-mode-code')?.classList.remove('border', 'border-slate-300', 'dark:border-slate-700');
      document.getElementById('sp-mode-richtext')?.classList.remove('bg-[#6D28D9]', 'text-white');
      document.getElementById('sp-mode-richtext')?.classList.add('border', 'border-slate-300', 'dark:border-slate-700');
    } else {
      if (codeEl) r.bodyHtml = codeEl.value;
      if (richEl) richEl.innerHTML = r.bodyHtml;
      codeWrapEl?.classList.add('hidden');
      codeWrapEl?.classList.remove('flex');
      codePreviewPanel?.classList.add('hidden');
      r.codePreviewOpen = false;
      document.getElementById('sp-code-preview-btn')?.classList.add('hidden');
      richEl?.classList.remove('hidden');
      document.getElementById('sp-editor-toolbar')?.classList.remove('opacity-50', 'pointer-events-none');
      document.getElementById('sp-mode-richtext')?.classList.add('bg-[#6D28D9]', 'text-white');
      document.getElementById('sp-mode-richtext')?.classList.remove('border', 'border-slate-300', 'dark:border-slate-700');
      document.getElementById('sp-mode-code')?.classList.remove('bg-[#6D28D9]', 'text-white');
      document.getElementById('sp-mode-code')?.classList.add('border', 'border-slate-300', 'dark:border-slate-700');
    }
    r.editorMode = nextMode;
  };

  document.getElementById('sp-mode-richtext')?.addEventListener('click', () => setEditorMode('rich'));
  document.getElementById('sp-mode-code')?.addEventListener('click', () => setEditorMode('code'));
  document.getElementById('sp-code-preview-btn')?.addEventListener('click', (e) => {
    r.codePreviewOpen = !r.codePreviewOpen;
    if (r.codePreviewOpen && codePreviewRender) {
      codePreviewRender.innerHTML = sanitizeClientPreviewHtml(codeEl?.value || '');
    }
    codePreviewPanel?.classList.toggle('hidden', !r.codePreviewOpen);
    e.currentTarget.textContent = r.codePreviewOpen ? 'Hide Preview' : 'Preview HTML';
  });

  document.querySelectorAll('.sp-ecmd').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (r.editorMode !== 'rich') return;
      richEl?.focus();
      restoreSelection();
      document.execCommand(btn.dataset.cmd, false, btn.dataset.val || null);
      r.bodyHtml = richEl?.innerHTML || '';
      markDirty();
    });
  });

  // Inline Editor Link Popover
  const edLinkPop = document.getElementById('sp-ed-link-popover');
  const edLinkUrlEl = document.getElementById('sp-ed-link-url');
  const edVidPop = document.getElementById('sp-ed-video-popover');
  const edVidUrlEl = document.getElementById('sp-ed-video-url');

  document.getElementById('sp-ed-insert-link')?.addEventListener('click', () => {
    saveSelection();
    edVidPop?.classList.add('hidden');
    edLinkPop?.classList.toggle('hidden');
    edLinkUrlEl?.focus();
  });
  document.getElementById('sp-ed-link-close')?.addEventListener('click', () => {
    edLinkPop?.classList.add('hidden');
  });
  document.getElementById('sp-ed-link-apply')?.addEventListener('click', () => {
    const safeUrl = sanitizeHttpUrlClient(edLinkUrlEl?.value || '');
    if (!safeUrl) {
      showToast('Enter a valid URL starting with https:// or http://', 'error');
      return;
    }
    richEl?.focus();
    restoreSelection();
    document.execCommand('createLink', false, safeUrl);
    if (edLinkUrlEl) edLinkUrlEl.value = '';
    edLinkPop?.classList.add('hidden');
    r.bodyHtml = richEl?.innerHTML || '';
    markDirty();
  });

  // Inline Editor Video URL Popover
  document.getElementById('sp-ed-insert-video')?.addEventListener('click', () => {
    saveSelection();
    edLinkPop?.classList.add('hidden');
    edVidPop?.classList.toggle('hidden');
    edVidUrlEl?.focus();
  });
  document.getElementById('sp-ed-video-close')?.addEventListener('click', () => {
    edVidPop?.classList.add('hidden');
  });
  document.getElementById('sp-ed-video-apply')?.addEventListener('click', () => {
    const resolved = resolveVideoEmbed(edVidUrlEl?.value || '');
    if (!resolved?.embedUrl) {
      showToast('Enter a valid YouTube or Vimeo link to embed.', 'error');
      return;
    }
    richEl?.focus();
    restoreSelection();
    document.execCommand(
      'insertHTML',
      false,
      `<p><iframe src="${esc(resolved.embedUrl)}" width="560" height="315" allowfullscreen></iframe></p><p></p>`
    );
    if (edVidUrlEl) edVidUrlEl.value = '';
    edVidPop?.classList.add('hidden');
    r.bodyHtml = richEl?.innerHTML || '';
    markDirty();
    showToast('Video embed inserted into notes.', 'success');
  });

  // Inline Image Upload
  const edImgInput = document.getElementById('sp-ed-img-input');
  document.getElementById('sp-ed-insert-img')?.addEventListener('click', () => {
    saveSelection();
    edImgInput?.click();
  });
  edImgInput?.addEventListener('change', async () => {
    const file = edImgInput.files?.[0];
    edImgInput.value = '';
    if (!file) return;
    try {
      const fd = new FormData();
      fd.append('image', file);
      const res = await apiFetch('/api/creator/editor-image', { method: 'POST', body: fd });
      if (res?.url) {
        richEl?.focus();
        restoreSelection();
        document.execCommand(
          'insertHTML',
          false,
          `<p><img src="${esc(res.url)}" alt="${esc(res.alt || 'Illustration')}" /></p>`
        );
        r.bodyHtml = richEl?.innerHTML || '';
        markDirty();
        showToast('Inline image inserted.', 'success');
      }
    } catch (err) {
      showToast(err.message || 'Image insertion failed.', 'error');
    }
  });

  // Insert Table
  document.getElementById('sp-ed-insert-table')?.addEventListener('click', () => {
    if (r.editorMode !== 'rich') return;
    richEl?.focus();
    restoreSelection();
    document.execCommand(
      'insertHTML',
      false,
      `<table><thead><tr><th>Concept</th><th>Formula / Definition</th><th>Example</th></tr></thead><tbody><tr><td>Item 1</td><td>—</td><td>—</td></tr><tr><td>Item 2</td><td>—</td><td>—</td></tr></tbody></table><p></p>`
    );
    r.bodyHtml = richEl?.innerHTML || '';
    markDirty();
  });

  // Fullscreen Editor
  const edContainer = document.getElementById('sp-editor-container');
  const fsBtn = document.getElementById('sp-editor-fullscreen-btn');
  fsBtn?.addEventListener('click', () => {
    if (!edContainer) return;
    const active = edContainer.classList.toggle('fixed');
    edContainer.classList.toggle('inset-0', active);
    edContainer.classList.toggle('z-50', active);
    edContainer.classList.toggle('p-4', active);
    edContainer.classList.toggle('overflow-y-auto', active);
    r.editorFullscreen = active;
    if (fsBtn) fsBtn.textContent = active ? 'Exit Fullscreen' : 'Fullscreen';
  });

  // Save as Draft
  document.getElementById('sp-step-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );
  document.getElementById('sp-bottom-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );

  // Previous Step -> Return cleanly to Step 1 with all content preserved
  document.getElementById('sp-step2-prev-btn')?.addEventListener('click', () => {
    goToStep(1, { persistStep: true }).catch(() => {});
  });

  // Next Step -> Validate uploads complete & resource exists -> Persist Step 3 & advance
  document.getElementById('sp-step2-next-btn')?.addEventListener('click', async (e) => {
    if (r.editorMode === 'code' && codeEl) r.bodyHtml = codeEl.value;
    else if (richEl) r.bodyHtml = richEl.innerHTML;

    const check = validateStep2Fields(draft);
    draft.errors = check.errors;
    if (!check.valid) {
      renderCurrentStepOnly();
      showToast(check.errors.uploadQueue || check.errors.contentResource || check.errors.externalVideoUrl, 'error');
      return;
    }

    const btn = e.currentTarget;
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      draft.maxCompletedStep = Math.max(draft.maxCompletedStep, 2);
      await goToStep(3, { persistStep: true });
    } catch (err) {
      btn.disabled = false;
      btn.textContent = origText;
      showToast(err.message || 'Unable to save Step 2 resources.', 'error');
    }
  });
}
