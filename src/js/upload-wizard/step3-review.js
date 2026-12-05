import { esc, formatInr } from '../api.js';
import { validateStep3Fields } from './state.js';
import {
  openFullContentPreviewModal,
  renderContentPreviewCardHtml,
  renderContentSummaryCardHtml,
  renderInlineFieldError,
} from './shared-ui.js';

function computeCommissionBreakdown(priceInr, commRate) {
  const gross = Math.max(0, Number(priceInr || 0));
  const rate = Math.min(100, Math.max(0, Number(commRate || 10)));
  const fee = Math.round(((gross * rate) / 100) * 100) / 100;
  const net = Math.max(0, Math.round((gross - fee) * 100) / 100);
  return { gross, rate, fee, net };
}

function renderToggleSwitchHtml(id, checked, label, description) {
  return `
    <div class="flex items-center justify-between gap-4 p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]">
      <div class="min-w-0">
        <div class="text-xs sm:text-sm font-semibold text-[#10145C] dark:text-white">${esc(label)}</div>
        <div class="text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 mt-0.5">${esc(description)}</div>
      </div>
      <button
        type="button"
        id="${esc(id)}"
        role="switch"
        aria-checked="${checked ? 'true' : 'false'}"
        aria-label="${esc(label)}"
        class="relative inline-flex h-7 w-12 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-150 focus:outline-none focus:ring-2 focus:ring-[#6D28D9] ${
          checked ? 'bg-[#6D28D9]' : 'bg-slate-300 dark:bg-slate-700'
        }"
      >
        <span
          class="pointer-events-none inline-block h-6 w-6 transform rounded-full bg-white shadow-xs transition duration-150 ${
            checked ? 'translate-x-5' : 'translate-x-0'
          }"
        ></span>
      </button>
    </div>
  `;
}

export function renderStep3ReviewHtml(draft) {
  const m = draft.monetization;
  const o = draft.additionalOptions;
  const v = draft.verification;
  const errs = draft.errors || {};
  const breakdown = computeCommissionBreakdown(m.isFree ? 0 : m.priceInr, draft.commissionRate);

  return `
    <div id="sp-step-3-view" data-active-wizard-step="3" class="space-y-5">
      <!-- Step 3 Header -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6D28D9] to-[#9333EA] text-white flex items-center justify-center shrink-0">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
            </div>
            <div>
              <h2 class="font-display text-lg sm:text-xl font-semibold text-[#10145C] dark:text-white">Step 3: Review &amp; Publish</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Configure monetization pricing, interaction permissions, and review your summary</p>
            </div>
          </div>
          <button type="button" id="sp-step-save-draft-btn" class="min-h-[42px] px-4 py-2 text-xs font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#6D28D9] dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0">
            Save as Draft
          </button>
        </div>
      </section>

      <!-- Content Preview Card -->
      ${renderContentPreviewCardHtml(draft, 'sp3')}

      <!-- Content Summary Card -->
      ${renderContentSummaryCardHtml(draft, 'sp3', false)}

      <!-- Monetization Settings -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-4">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl bg-[#F7F6FF] dark:bg-violet-950/60 text-[#6D28D9] dark:text-violet-300 flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"/></svg>
          </div>
          <div>
            <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">Monetization Settings</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400">Choose whether to offer this resource for free or set an INR price</p>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <button
            type="button"
            id="sp3-free-card"
            data-pricing-mode="free"
            aria-pressed="${m.isFree ? 'true' : 'false'}"
            class="p-4 rounded-xl border-2 text-left transition-colors ${
              m.isFree
                ? 'border-[#6D28D9] bg-[#F7F6FF] dark:bg-violet-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0B1120] hover:border-violet-300'
            }"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-display text-sm sm:text-base font-semibold text-[#10145C] dark:text-white">Free Content</span>
              <span class="w-5 h-5 rounded-full flex items-center justify-center text-xs ${
                m.isFree ? 'bg-[#6D28D9] text-white' : 'border border-slate-300 dark:border-slate-600'
              }">${m.isFree ? '✓' : ''}</span>
            </div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Let everyone access and learn from this content for free.</p>
          </button>

          <button
            type="button"
            id="sp3-paid-card"
            data-pricing-mode="paid"
            aria-pressed="${!m.isFree ? 'true' : 'false'}"
            class="p-4 rounded-xl border-2 text-left transition-colors ${
              !m.isFree
                ? 'border-[#6D28D9] bg-[#F7F6FF] dark:bg-violet-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0B1120] hover:border-violet-300'
            }"
          >
            <div class="flex items-center justify-between gap-2">
              <span class="font-display text-sm sm:text-base font-semibold text-[#10145C] dark:text-white">Paid Content</span>
              <span class="w-5 h-5 rounded-full flex items-center justify-center text-xs ${
                !m.isFree ? 'bg-[#6D28D9] text-white' : 'border border-slate-300 dark:border-slate-600'
              }">${!m.isFree ? '✓' : ''}</span>
            </div>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-1">Set a price in INR and earn creator revenue on each sale.</p>
          </button>
        </div>

        <div id="sp3-paid-price-box" class="${m.isFree ? 'hidden ' : ''}p-4 rounded-xl border border-[#DDD6FE] dark:border-slate-700 bg-[#F7F6FF]/70 dark:bg-[#0B1120] space-y-3">
          <div class="grid grid-cols-1 sm:grid-cols-12 gap-3 items-center">
            <div class="sm:col-span-6">
              <label for="sp3-price-input" class="block text-xs font-semibold text-[#10145C] dark:text-slate-200 mb-1">
                Set Price (INR) <span class="text-[#DC2626]">*</span>
              </label>
              <div class="flex items-center rounded-xl border ${
                errs.priceInr ? 'border-[#DC2626]' : 'border-slate-300 dark:border-slate-700'
              } bg-white dark:bg-[#111A2E] overflow-hidden">
                <span class="px-3 py-2.5 text-sm font-mono font-semibold text-[#6D28D9] bg-violet-50/70 dark:bg-violet-950/40 border-r border-slate-200 dark:border-slate-700">₹</span>
                <input
                  id="sp3-price-input"
                  type="number"
                  min="10"
                  max="50000"
                  step="1"
                  value="${esc(String(m.priceInr || 49))}"
                  placeholder="Enter price in INR (10 - 50000)"
                  class="flex-1 min-h-[44px] px-3 py-2 text-sm font-mono tabular-nums bg-transparent focus:outline-none"
                />
                <span class="px-3 py-2.5 text-xs font-semibold text-slate-500 border-l border-slate-200 dark:border-slate-700">INR</span>
              </div>
              ${renderInlineFieldError(errs.priceInr)}
            </div>

            <div class="sm:col-span-6 grid grid-cols-2 gap-3 p-3 rounded-xl bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 text-xs">
              <div>
                <div class="text-slate-500 dark:text-slate-400">Platform Commission (${breakdown.rate}%)</div>
                <div id="sp3-fee-display" class="font-mono text-sm font-semibold text-slate-800 dark:text-slate-200 tabular-nums mt-0.5">${formatInr(breakdown.fee)}</div>
              </div>
              <div>
                <div class="text-slate-500 dark:text-slate-400">Creator Net Earnings</div>
                <div id="sp3-net-display" class="font-mono text-sm font-bold text-[#16A34A] dark:text-emerald-400 tabular-nums mt-0.5">${formatInr(breakdown.net)}</div>
              </div>
            </div>
          </div>

          <p class="text-xs text-[#6D28D9] dark:text-violet-300 font-medium">
            Recommended Price: ₹29 – ₹99 (For educational content · Allowed range: ₹10 – ₹50,000)
          </p>
        </div>
      </section>

      <!-- Additional Options -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-3.5">
        <div>
          <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">Additional Options</h3>
          <p class="text-xs text-slate-500 dark:text-slate-400">Control learner downloads, discussions, and reviews</p>
        </div>
        <div class="space-y-2.5">
          ${renderToggleSwitchHtml(
            'sp3-toggle-download',
            o.allowDownload,
            'Allow Downloads',
            'Allow authorized learners to download attached PDFs, notes, and files'
          )}
          ${renderToggleSwitchHtml(
            'sp3-toggle-comments',
            o.allowComments,
            'Allow Comments',
            'Enable Q&A and academic discussion comments on your content page'
          )}
          ${renderToggleSwitchHtml(
            'sp3-toggle-reviews',
            o.allowReviews,
            'Enable Reviews',
            'Allow learners to submit star ratings and helpful reviews'
          )}
        </div>
      </section>

      <!-- Copyright & Ownership Confirmation -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-6 space-y-3.5">
        <div>
          <h3 class="font-display text-base sm:text-lg font-semibold text-[#10145C] dark:text-white">Copyright &amp; Ownership</h3>
          <p class="text-xs text-slate-500 dark:text-slate-400">Confirm authorship before moving to final publication</p>
        </div>

        <div class="space-y-2.5">
          <label class="flex items-start gap-3 p-3.5 rounded-xl border ${
            errs.step3Ownership && !v.step3Original ? 'border-[#DC2626]' : 'border-slate-200 dark:border-slate-800'
          } bg-slate-50/70 dark:bg-[#0B1120] cursor-pointer">
            <input id="sp3-own-original" type="checkbox" ${v.step3Original ? 'checked' : ''} class="mt-0.5 w-4.5 h-4.5 rounded accent-[#6D28D9]" />
            <span class="text-xs sm:text-sm text-[#10145C] dark:text-slate-100">
              I confirm that this content is original and I have the rights to publish it.
            </span>
          </label>

          <label class="flex items-start gap-3 p-3.5 rounded-xl border ${
            errs.step3Ownership && !v.step3NoViolation ? 'border-[#DC2626]' : 'border-slate-200 dark:border-slate-800'
          } bg-slate-50/70 dark:bg-[#0B1120] cursor-pointer">
            <input id="sp3-own-noviolation" type="checkbox" ${v.step3NoViolation ? 'checked' : ''} class="mt-0.5 w-4.5 h-4.5 rounded accent-[#6D28D9]" />
            <span class="text-xs sm:text-sm text-[#10145C] dark:text-slate-100">
              This content does not violate any copyright or third-party rights.
              <a href="#/terms" target="_blank" rel="noopener noreferrer" class="text-[#6D28D9] dark:text-violet-300 underline ml-1">Review Terms</a>
            </span>
          </label>
        </div>
        ${renderInlineFieldError(errs.step3Ownership)}
      </section>

      <!-- Step 3 Bottom Navigation Bar -->
      <section class="bg-white dark:bg-[#111A2E] border border-[#DDD6FE] dark:border-slate-800 rounded-2xl p-4 sm:p-5 flex flex-col-reverse sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2.5">
          <button type="button" id="sp3-prev-btn" class="min-h-[44px] px-5 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-[#DDD6FE] dark:border-slate-700 text-[#10145C] dark:text-slate-200 hover:bg-violet-50 dark:hover:bg-slate-800 whitespace-nowrap">
            ← Previous Step
          </button>
          <button type="button" id="sp-bottom-save-draft-btn" class="min-h-[44px] px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap">
            Save as Draft
          </button>
        </div>

        <button type="button" id="sp3-next-btn" class="min-h-[46px] px-7 py-2.5 text-sm font-semibold rounded-xl bg-gradient-to-r from-[#6D28D9] to-[#9333EA] hover:opacity-95 text-white shadow-sm whitespace-nowrap">
          Next Step →
        </button>
      </section>
    </div>
  `;
}

export function wireStep3Review(ctx) {
  const { draft, markDirty, saveDraftToServer, goToStep, renderCurrentStepOnly, showErrorToast } = ctx;
  const m = draft.monetization;
  const o = draft.additionalOptions;
  const v = draft.verification;

  document.getElementById('sp3-open-preview-btn')?.addEventListener('click', () => {
    openFullContentPreviewModal(draft);
  });
  document.getElementById('sp3-change-thumb-btn')?.addEventListener('click', () => {
    goToStep(1, { persistStep: true, focusCover: true }).catch(() => {});
  });
  document.querySelectorAll('.sp3-summary-edit-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.jumpStep || 1);
      goToStep(target, { persistStep: true }).catch(() => {});
    });
  });

  // Pricing Mode Cards
  const setPricingMode = (mode) => {
    m.isFree = mode === 'free';
    if (draft.errors?.priceInr && m.isFree) delete draft.errors.priceInr;
    markDirty();
    renderCurrentStepOnly();
  };
  document.getElementById('sp3-free-card')?.addEventListener('click', () => setPricingMode('free'));
  document.getElementById('sp3-paid-card')?.addEventListener('click', () => setPricingMode('paid'));

  const priceInput = document.getElementById('sp3-price-input');
  priceInput?.addEventListener('input', () => {
    m.priceInr = Number(priceInput.value || 0);
    const { fee, net } = computeCommissionBreakdown(m.priceInr, draft.commissionRate);
    const feeEl = document.getElementById('sp3-fee-display');
    const netEl = document.getElementById('sp3-net-display');
    if (feeEl) feeEl.textContent = formatInr(fee);
    if (netEl) netEl.textContent = formatInr(net);
    if (draft.errors?.priceInr && m.priceInr >= 10 && m.priceInr <= 50000) {
      delete draft.errors.priceInr;
      priceInput.parentElement?.classList.remove('border-[#DC2626]');
    }
    markDirty();
  });

  // Toggle Switches
  const bindToggle = (id, key) => {
    document.getElementById(id)?.addEventListener('click', () => {
      o[key] = !o[key];
      markDirty();
      renderCurrentStepOnly();
    });
  };
  bindToggle('sp3-toggle-download', 'allowDownload');
  bindToggle('sp3-toggle-comments', 'allowComments');
  bindToggle('sp3-toggle-reviews', 'allowReviews');

  // Step 3 Ownership Checkboxes
  document.getElementById('sp3-own-original')?.addEventListener('change', (e) => {
    v.step3Original = Boolean(e.target.checked);
    if (v.step3Original && v.step3NoViolation && draft.errors?.step3Ownership) {
      delete draft.errors.step3Ownership;
    }
    markDirty();
  });
  document.getElementById('sp3-own-noviolation')?.addEventListener('change', (e) => {
    v.step3NoViolation = Boolean(e.target.checked);
    if (v.step3Original && v.step3NoViolation && draft.errors?.step3Ownership) {
      delete draft.errors.step3Ownership;
    }
    markDirty();
  });

  // Save as Draft
  document.getElementById('sp-step-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );
  document.getElementById('sp-bottom-save-draft-btn')?.addEventListener('click', (e) =>
    saveDraftToServer(e.currentTarget, { showFeedback: true })
  );

  // Previous Step -> Step 2
  document.getElementById('sp3-prev-btn')?.addEventListener('click', () => {
    goToStep(2, { persistStep: true }).catch(() => {});
  });

  // Next Step -> Validate Step 3 -> Advance to Step 4
  document.getElementById('sp3-next-btn')?.addEventListener('click', async (e) => {
    const check = validateStep3Fields(draft);
    draft.errors = check.errors;
    if (!check.valid) {
      renderCurrentStepOnly();
      showErrorToast(check.errors.priceInr || check.errors.step3Ownership);
      return;
    }

    const btn = e.currentTarget;
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      draft.maxCompletedStep = Math.max(draft.maxCompletedStep, 3);
      await goToStep(4, { persistStep: true });
    } catch (err) {
      btn.disabled = false;
      btn.textContent = origText;
      showErrorToast(err.message || 'Unable to save Step 3 settings.');
    }
  });
}
