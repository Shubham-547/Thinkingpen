import { esc, formatInr, showToast } from '../api.js';
import {
  COPYRIGHT_ITEMS,
  allFinalDeclarationsAccepted,
  validateStep4Fields,
} from './state.js';
import {
  openFullContentPreviewModal,
  renderContentPreviewCardHtml,
  renderContentSummaryCardHtml,
  renderInlineFieldError,
} from './shared-ui.js';

export function renderStep4ConfirmHtml(draft) {
  const v = draft.verification;
  const errs = draft.errors || {};
  const allAccepted = allFinalDeclarationsAccepted(draft);

  const visOptions = [
    {
      key: 'public',
      title: 'Public',
      subtitle: 'Everyone can discover and view this content',
    },
    {
      key: 'members',
      title: 'Members Only',
      subtitle: 'Only registered ScholarPress users can view',
    },
    {
      key: 'private',
      title: 'Private',
      subtitle: 'Only you can view inside Creator Studio',
    },
  ];

  const isUpdateFlow = draft.status === 'approved';
  const primaryBtnLabel = isUpdateFlow
    ? 'Update & Publish Content'
    : draft.requireApproval
    ? 'Submit for Review'
    : 'Publish Content';

  return `
    <div id="sp-step-4-view" data-active-wizard-step="4" class="space-y-5">
      <!-- Step 4 Header -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center shrink-0">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/></svg>
            </div>
            <div>
              <h2 class="font-display text-lg sm:text-xl font-semibold text-[#10145C] dark:text-white">Step 4: Confirm &amp; Publish</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Complete final verification declarations, set visibility, and publish</p>
            </div>
          </div>
          <button type="button" id="sp-step-save-draft-btn" class="min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0">
            Save as Draft
          </button>
        </div>
      </section>

      <!-- Final Verification Checkboxes (NEVER preselected on new drafts) -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2.2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>
          </div>
          <div>
            <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">Final Verification</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Please confirm all four declarations before publishing on ScholarPress.</p>
          </div>
        </div>

        <div class="divide-y divide-slate-100 dark:divide-slate-800 border ${
          errs.finalVerification ? 'border-[#DC2626]' : 'border-slate-200 dark:border-slate-800'
        } rounded-xl overflow-hidden">
          ${COPYRIGHT_ITEMS.map((item) => {
            const isChecked = Boolean(v.finalDeclarations[item.key]);
            return `
              <label class="flex items-center justify-between gap-3 px-4 py-3.5 bg-white dark:bg-[#0B1120] hover:bg-[#F7F6FF]/60 dark:hover:bg-slate-800/40 cursor-pointer transition-colors">
                <span class="flex items-start gap-3 min-w-0">
                  <input
                    type="checkbox"
                    data-final-decl="${esc(item.key)}"
                    ${isChecked ? 'checked' : ''}
                    class="sp4-decl-checkbox mt-0.5 w-4.5 h-4.5 rounded accent-[#6D28D9] shrink-0"
                  />
                  <span class="text-xs sm:text-sm text-[#10145C] dark:text-slate-100">
                    ${esc(item.label)}
                    ${
                      item.hasTermsLink
                        ? ` <a href="#/terms" target="_blank" rel="noopener noreferrer" class="text-[#6D28D9] dark:text-violet-300 underline font-medium" data-sp-action="stop-prop">View Policy</a>`
                        : ''
                    }
                  </span>
                </span>
                <span class="sp4-decl-tick w-6 h-6 rounded-full flex items-center justify-center text-xs shrink-0 ${
                  isChecked
                    ? 'bg-[#16A34A] text-white'
                    : 'bg-slate-200 dark:bg-slate-800 text-slate-400'
                }">${isChecked ? '✓' : '•'}</span>
              </label>
            `;
          }).join('')}
        </div>
        ${renderInlineFieldError(errs.finalVerification)}
      </section>

      <!-- Content Visibility Settings -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4">
        <div>
          <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">Content Visibility Settings</h3>
          <p class="text-xs text-slate-500 dark:text-slate-400">Choose who can access and read your publication</p>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
          ${visOptions
            .map((opt) => {
              const selected = (draft.visibility || 'public') === opt.key;
              return `
                <button
                  type="button"
                  data-visibility-option="${opt.key}"
                  aria-pressed="${selected ? 'true' : 'false'}"
                  class="sp4-vis-card p-4 rounded-xl border-2 text-left transition-colors relative ${
                    selected
                      ? 'border-[#6D28D9] bg-[#F7F6FF] dark:bg-violet-950/30'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0B1120] hover:border-violet-300'
                  }"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="font-display text-sm sm:text-base font-semibold text-[#10145C] dark:text-white">${esc(opt.title)}</span>
                    <span class="w-5 h-5 rounded-full flex items-center justify-center text-xs shrink-0 ${
                      selected ? 'bg-[#6D28D9] text-white' : 'border border-slate-300 dark:border-slate-600'
                    }">${selected ? '✓' : ''}</span>
                  </div>
                  <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">${esc(opt.subtitle)}</p>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>

      <!-- Final Content Preview & Summary -->
      ${renderContentPreviewCardHtml(draft, 'sp4')}
      ${renderContentSummaryCardHtml(draft, 'sp4', true)}

      <!-- Ready Status Banner -->
      <section id="sp4-ready-banner" class="rounded-2xl p-4 sm:p-5 border flex items-center gap-3.5 ${
        allAccepted
          ? 'bg-emerald-50/90 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900 text-emerald-950 dark:text-emerald-100'
          : 'bg-[#F7F6FF] dark:bg-violet-950/20 border-[#DDD6FE] dark:border-violet-900 text-[#10145C] dark:text-violet-100'
      }">
        <div class="w-10 h-10 rounded-full flex items-center justify-center text-base font-bold shrink-0 ${
          allAccepted ? 'bg-[#16A34A] text-white' : 'bg-[#6D28D9] text-white'
        }">✓</div>
        <div>
          <div class="font-display text-sm sm:text-base font-semibold">
            ${allAccepted ? 'Your content is ready to publish!' : 'Complete the 4 Final Verification checkboxes above to publish'}
          </div>
          <p class="text-xs opacity-85 mt-0.5">
            ${
              allAccepted
                ? draft.requireApproval
                  ? 'Click the button below to submit your educational resource for moderation review.'
                  : 'Click the button below to publish your educational content live on ScholarPress.'
                : 'Once all four verification checkboxes are ticked, click the Publish Content button below.'
            }
          </p>
        </div>
      </section>

      <!-- Step 4 Navigation & Publish Action Bar -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-5 flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2.5">
          <button type="button" id="sp4-prev-btn" class="min-h-[44px] px-5 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#10145C] dark:text-slate-200 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap">
            ← Previous Step
          </button>
          <button type="button" id="sp-bottom-save-draft-btn" class="min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap">
            Save as Draft
          </button>
        </div>

        <button
          type="button"
          id="sp4-publish-btn"
          ${draft.publishing ? 'disabled' : ''}
          class="min-h-[48px] px-8 py-3 text-sm sm:text-base font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] hover:opacity-95 text-white shadow-sm disabled:opacity-60 whitespace-nowrap"
        >
          ${draft.publishing ? 'Publishing...' : esc(primaryBtnLabel)}
        </button>
      </section>
    </div>
  `;
}

export function renderPublishSuccessHtml(draft) {
  const result = draft.publishedResult || {};
  const savedContent = result.content || {};
  const isLive = savedContent.status === 'approved';
  const viewHref = isLive
    ? `#/content/${esc(savedContent.slug || '')}`
    : `#/creator/pending/${esc(String(savedContent.id || draft.id || ''))}`;

  return `
    <section id="sp-publish-success-view" data-active-wizard-step="success" class="bg-white dark:bg-[#111A2E] border border-emerald-200 dark:border-emerald-900 rounded-2xl p-6 sm:p-10 text-center space-y-5 shadow-xs">
      <div class="w-16 h-16 mx-auto rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-[#16A34A] dark:text-emerald-400 flex items-center justify-center text-3xl font-bold">✓</div>

      <div class="space-y-2">
        <div class="text-xs sm:text-sm font-semibold ${isLive ? 'text-[#16A34A] dark:text-emerald-400' : 'text-amber-700 dark:text-amber-300'}">
          ${isLive ? 'Published Live on ScholarPress' : 'Submitted for Moderation Review'}
        </div>
        <h2 class="font-display text-xl sm:text-2xl font-semibold text-[#10145C] dark:text-white">
          Congratulations! Your educational content has been submitted successfully.
        </h2>
        <p class="text-sm font-medium text-[#10145C] dark:text-slate-200">
          ${esc(savedContent.title || draft.basicDetails.title)}
        </p>
        <p class="text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-xl mx-auto">
          ${esc(
            result.message ||
              (isLive
                ? 'Your educational resource is now live and accessible according to your visibility setting.'
                : 'Your educational resource has been queued for editorial review before going live.')
          )}
        </p>
      </div>

      <div class="max-w-lg mx-auto grid grid-cols-3 gap-3 p-3.5 rounded-xl bg-[#F7F6FF] dark:bg-[#0B1120] border border-[#DDD6FE] dark:border-slate-800 text-xs">
        <div>
          <div class="text-slate-500">Pricing</div>
          <div class="font-mono font-semibold text-[#10145C] dark:text-white tabular-nums mt-0.5">
            ${draft.monetization.isFree ? 'Free' : formatInr(draft.monetization.priceInr)}
          </div>
        </div>
        <div>
          <div class="text-slate-500">Visibility</div>
          <div class="font-semibold text-[#10145C] dark:text-white capitalize mt-0.5">
            ${esc(draft.visibility || 'public')}
          </div>
        </div>
        <div>
          <div class="text-slate-500">Status</div>
          <div class="font-semibold ${isLive ? 'text-[#16A34A]' : 'text-amber-700'} mt-0.5">
            ${isLive ? 'Published' : 'Pending Review'}
          </div>
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-center gap-3 pt-2">
        <a href="${viewHref}" class="min-h-[44px] inline-flex items-center px-5 py-2.5 text-xs sm:text-sm font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] text-white hover:opacity-95 whitespace-nowrap">
          ${isLive ? 'View Content' : 'View Submission Status'}
        </a>
        <button type="button" id="sp-copy-published-link" class="min-h-[44px] px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap">
          Copy Content Link
        </button>
        <a href="${isLive ? '#/creator/published' : '#/creator/pending'}" class="min-h-[44px] inline-flex items-center px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap">
          Go to My Content
        </a>
        <a href="#/creator/upload?new=1" id="sp-upload-another-btn" class="min-h-[44px] inline-flex items-center px-4 py-2.5 text-xs sm:text-sm font-semibold rounded-xl border border-[#DDD6FE] dark:border-violet-800 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-violet-950/30 whitespace-nowrap">
          Upload Another Resource
        </a>
      </div>
    </section>
  `;
}

export function wireStep4Confirm(ctx) {
  const { draft, markDirty, saveDraftToServer, goToStep, renderCurrentStepOnly, executePublish, showErrorToast } = ctx;
  const v = draft.verification;

  document.getElementById('sp4-open-preview-btn')?.addEventListener('click', () => {
    openFullContentPreviewModal(draft);
  });
  document.getElementById('sp4-change-thumb-btn')?.addEventListener('click', () => {
    goToStep(1, { persistStep: true, focusCover: true }).catch(() => {});
  });
  document.querySelectorAll('.sp4-summary-edit-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.jumpStep || 1);
      goToStep(target, { persistStep: true }).catch(() => {});
    });
  });

  // Final Verification Checkboxes
  document.querySelectorAll('.sp4-decl-checkbox').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.finalDecl;
      if (!key) return;
      v.finalDeclarations[key] = Boolean(cb.checked);
      if (allFinalDeclarationsAccepted(draft) && draft.errors?.finalVerification) {
        delete draft.errors.finalVerification;
      }
      markDirty();
      renderCurrentStepOnly();
    });
  });

  // Visibility Cards
  document.querySelectorAll('.sp4-vis-card').forEach((card) => {
    card.addEventListener('click', () => {
      const opt = card.dataset.visibilityOption || 'public';
      draft.visibility = opt;
      markDirty();
      renderCurrentStepOnly();
    });
  });

  // Save as Draft
  document.getElementById('sp-step-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );
  document.getElementById('sp-bottom-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );

  // Previous Step -> Step 3
  document.getElementById('sp4-prev-btn')?.addEventListener('click', () => {
    goToStep(3, { persistStep: true }).catch(() => {});
  });

  // Publish Content -> Full Validation across Steps 1–4 -> Idempotent Publish
  document.getElementById('sp4-publish-btn')?.addEventListener('click', async () => {
    if (draft.publishing) return;
    const check = validateStep4Fields(draft);
    draft.errors = check.errors;

    if (!check.valid) {
      if (check.firstInvalidStep !== 4) {
        const target = check.firstInvalidStep;
        const firstMsg = Object.values(check.errors)[0] || 'Please complete all required fields.';
        showErrorToast(firstMsg);
        await goToStep(target, { persistStep: false });
        return;
      }
      renderCurrentStepOnly();
      showErrorToast(check.errors.finalVerification || 'Please confirm all 4 Final Verification checkboxes.');
      return;
    }

    await executePublish();
  });
}

export function wirePublishSuccess(ctx) {
  const { draft } = ctx;
  const savedContent = draft.publishedResult?.content || {};
  const isLive = savedContent.status === 'approved';
  const contentLink = isLive
    ? `${window.location.origin}/#/content/${savedContent.slug || ''}`
    : `${window.location.origin}/#/creator/pending/${savedContent.id || draft.id || ''}`;

  document.getElementById('sp-copy-published-link')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(contentLink);
      showToast('Content link copied to clipboard.', 'success');
    } catch {
      showToast(contentLink, 'info');
    }
  });
}
