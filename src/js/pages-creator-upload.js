import {
  apiFetch,
  esc,
  resolveVideoEmbed,
  showToast,
  store,
} from './api.js';
import {
  collectDraftPayload,
  createBlankContentDraft,
  createContentDraftFromPayload,
  createUuidKey,
  formatClockTime,
  validateStep1Fields,
  validateStep2Fields,
  validateStep3Fields,
} from './upload-wizard/state.js';
import {
  renderWizardBannerHtml,
  renderWizardProgressBarHtml,
} from './upload-wizard/shared-ui.js';
import { renderStep1BasicHtml, wireStep1Basic } from './upload-wizard/step1-basic.js';
import { renderStep2ContentHtml, wireStep2Content } from './upload-wizard/step2-content.js';
import { renderStep3ReviewHtml, wireStep3Review } from './upload-wizard/step3-review.js';
import {
  renderPublishSuccessHtml,
  renderStep4ConfirmHtml,
  wirePublishSuccess,
  wireStep4Confirm,
} from './upload-wizard/step4-confirm.js';

let activeWizardDraft = null;
let autosaveTimer = null;

function buildInitialDraft(editPayload, commRate = 10, activeDraftPayload = null) {
  if (editPayload?.content) {
    return createContentDraftFromPayload(editPayload, commRate, false);
  }
  if (activeDraftPayload?.content) {
    return createContentDraftFromPayload(activeDraftPayload, commRate, true);
  }
  return createBlankContentDraft(commRate);
}

function renderActiveStepHtml(draft) {
  if (draft.currentStep === 'success') {
    return renderPublishSuccessHtml(draft);
  }
  if (draft.currentStep === 2) {
    return renderStep2ContentHtml(draft);
  }
  if (draft.currentStep === 3) {
    return renderStep3ReviewHtml(draft);
  }
  if (draft.currentStep === 4) {
    return renderStep4ConfirmHtml(draft);
  }
  return renderStep1BasicHtml(draft);
}

function syncEditHashQuietly(contentId) {
  if (!contentId) return;
  const currentHash = window.location.hash || '';
  if (currentHash.includes(`/creator/edit/${contentId}`)) return;
  const queryIdx = currentHash.indexOf('?');
  let querySuffix = queryIdx >= 0 ? currentHash.slice(queryIdx) : '';
  if (querySuffix.includes('new=1')) querySuffix = '';
  try {
    window.history.replaceState(null, '', `#/creator/edit/${contentId}${querySuffix}`);
  } catch {
    // ignore history errors
  }
}

export function renderSinglePageUploadHtml(editPayload, commRate = 10, activeDraftPayload = null) {
  const sourceItem = editPayload?.content || activeDraftPayload?.content || null;

  if (sourceItem && sourceItem.status === 'pending' && store.user?.role !== 'admin') {
    activeWizardDraft = null;
    return `
      <div class="space-y-5 max-w-2xl">
        <a href="#/creator/pending" class="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6D28D9] dark:text-sky-400 hover:underline min-h-[36px]">← Back to Pending &amp; Review</a>
        <div class="bg-white dark:bg-[#111A2E] border border-amber-200 dark:border-amber-900/60 rounded-2xl p-6 sm:p-8 space-y-4">
          <div class="inline-flex items-center gap-2 text-xs font-semibold text-amber-700 dark:text-amber-300">
            <span>Under Review · Editing Locked</span>
          </div>
          <h1 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white">${esc(sourceItem.title)}</h1>
          <p class="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            This submission is currently under moderation review and cannot be modified until moderators complete their review or request changes.
          </p>
          <div class="flex flex-wrap items-center gap-3 pt-2">
            <a href="#/creator/pending/${sourceItem.id}" class="min-h-[44px] inline-flex items-center px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl bg-[#6D28D9] hover:bg-[#5B21B6] text-white">View Submission Details</a>
            <a href="#/creator/pending" class="min-h-[44px] inline-flex items-center px-4 py-2 text-xs sm:text-sm font-semibold rounded-xl border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200">Back to Queue</a>
          </div>
        </div>
      </div>
    `;
  }

  activeWizardDraft = buildInitialDraft(editPayload, commRate, activeDraftPayload);
  const draft = activeWizardDraft;

  const fromPublished = window.location.hash.includes('from=published');
  const fromPending =
    window.location.hash.includes('from=pending') || sourceItem?.status === 'changes_requested';
  const fromDrafts =
    !fromPending && (window.location.hash.includes('from=drafts') || sourceItem?.status === 'draft');

  const backLinkHtml = fromPending
    ? `<a href="#/creator/pending" class="inline-flex items-center gap-1 text-xs font-semibold text-[#6D28D9] dark:text-sky-400 hover:underline">← Back to Pending &amp; Review</a>`
    : fromDrafts
    ? `<a href="#/creator/drafts" class="inline-flex items-center gap-1 text-xs font-semibold text-[#6D28D9] dark:text-sky-400 hover:underline">← Back to Draft Content</a>`
    : fromPublished
    ? `<a href="#/creator/published" class="inline-flex items-center gap-1 text-xs font-semibold text-[#6D28D9] dark:text-sky-400 hover:underline">← Back to Published Content</a>`
    : '';

  const modFeedbackBanner =
    sourceItem &&
    (sourceItem.status === 'changes_requested' || sourceItem.status === 'rejected') &&
    sourceItem.rejectionReason
      ? `<div class="p-4 sm:p-5 rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/30 space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="text-xs font-semibold text-rose-700 dark:text-rose-300">Moderator Feedback to Address</span>
            <a href="#/creator/pending/${sourceItem.id}/feedback" class="text-xs font-semibold text-rose-700 dark:text-rose-300 hover:underline">Full Feedback Details →</a>
          </div>
          <p class="text-sm text-rose-950 dark:text-rose-100 leading-relaxed whitespace-pre-line">${esc(sourceItem.rejectionReason)}</p>
        </div>`
      : '';

  return `
    <div id="sp-wizard-shell" class="space-y-4 sm:space-y-5 max-w-6xl mx-auto">
      ${backLinkHtml ? `<div class="flex items-center justify-between gap-2">${backLinkHtml}</div>` : ''}
      ${modFeedbackBanner}
      <div id="sp-wizard-banner-mount">${renderWizardBannerHtml(draft)}</div>
      <div id="sp-wizard-progress-mount">${renderWizardProgressBarHtml(draft)}</div>
      <div id="sp-wizard-step-mount">${renderActiveStepHtml(draft)}</div>
    </div>
  `;
}

export async function wireSinglePageUpload(
  _container,
  editPayload,
  commRate = 10,
  activeDraftPayload = null
) {
  const stepMount = document.getElementById('sp-wizard-step-mount');
  if (!stepMount) return;

  const draft =
    activeWizardDraft || buildInitialDraft(editPayload, commRate, activeDraftPayload);
  activeWizardDraft = draft;

  if (draft.id) {
    syncEditHashQuietly(draft.id);
  }

  let createDraftPromise = null;

  const updateAutosaveUi = (label) => {
    draft.autosaveLabel = label;
    const el = document.getElementById('sp-autosave-status');
    if (el) el.textContent = label;
  };

  const ensureDraftCreated = async () => {
    if (draft.id) return draft.id;
    if (createDraftPromise) return createDraftPromise;

    createDraftPromise = (async () => {
      const payload = collectDraftPayload(draft, 'draft');
      if (!payload.title || payload.title.length < 3) {
        payload.title = 'Untitled Educational Resource';
      }
      if (!payload.shortDescription || payload.shortDescription.length < 10) {
        payload.shortDescription = 'Educational resource draft saved on ScholarPress.';
      }
      const created = await apiFetch('/api/creator/contents', {
        method: 'POST',
        body: payload,
      });
      draft.id = Number(created.content.id);
      draft.slug = created.content.slug || null;
      draft.status = created.content.status || 'draft';
      syncEditHashQuietly(draft.id);
      return draft.id;
    })();

    try {
      return await createDraftPromise;
    } finally {
      createDraftPromise = null;
    }
  };

  const saveDraftToServer = async (
    triggerBtn = null,
    { showFeedback = false, silent = false } = {}
  ) => {
    if (draft.saving || draft.publishing || draft.currentStep === 'success') return;
    draft.saving = true;
    const origLabel = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = 'Saving...';
    }
    updateAutosaveUi('Saving draft...');

    try {
      const preserveStatus =
        draft.status === 'approved' || draft.status === 'changes_requested'
          ? draft.status
          : 'draft';

      if (!draft.id) {
        const cid = await ensureDraftCreated();
        const freshTitle = (draft.basicDetails.title || '').trim();
        const freshDesc = (draft.basicDetails.shortDescription || '').trim();
        if (freshTitle.length >= 3 || freshDesc.length >= 10) {
          await apiFetch(`/api/creator/contents/${cid}`, {
            method: 'PUT',
            body: collectDraftPayload(draft, preserveStatus),
          });
        }
      } else {
        const res = await apiFetch(`/api/creator/contents/${draft.id}`, {
          method: 'PUT',
          body: collectDraftPayload(draft, preserveStatus),
        });
        if (res?.content?.slug) draft.slug = res.content.slug;
      }

      draft.dirty = false;
      updateAutosaveUi(`Draft saved at ${formatClockTime()}`);
      if (showFeedback) {
        showToast('Draft saved to ScholarPress.', 'success');
      }
    } catch (err) {
      updateAutosaveUi('Draft save failed');
      if (!silent) {
        showToast(err.message || 'Unable to save draft right now.', 'error');
      }
      throw err;
    } finally {
      draft.saving = false;
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = origLabel;
      }
    }
  };

  const markDirty = () => {
    draft.dirty = true;
    updateAutosaveUi('Unsaved changes...');
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      if (draft.currentStep === 'success' || draft.publishing) return;
      const hasEnoughForAutoCreate =
        (draft.basicDetails.title || '').trim().length >= 4 &&
        (draft.basicDetails.shortDescription || '').trim().length >= 15;
      if (draft.id || hasEnoughForAutoCreate) {
        saveDraftToServer(null, { silent: true }).catch(() => {});
      }
    }, 3000);
  };

  const wireProgressBarClicks = () => {
    document.querySelectorAll('[data-wizard-step-nav]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (btn.disabled) return;
        const target = Number(btn.dataset.wizardStepNav || 1);
        if (target === draft.currentStep) return;

        // If moving forward via top stepper, validate current step first
        if (target > draft.currentStep) {
          const check =
            draft.currentStep === 1
              ? validateStep1Fields(draft)
              : draft.currentStep === 2
              ? validateStep2Fields(draft)
              : validateStep3Fields(draft);
          if (!check.valid) {
            draft.errors = check.errors;
            renderCurrentStepOnly();
            showToast(Object.values(check.errors)[0] || 'Complete required fields first.', 'error');
            return;
          }
        }
        await goToStep(target, { persistStep: true });
      });
    });
  };

  const wireActiveStepView = () => {
    const ctx = {
      draft,
      markDirty,
      ensureDraftCreated,
      saveDraftToServer,
      goToStep,
      renderCurrentStepOnly,
      resetDraftState,
      executePublish,
      showErrorToast: (msg) => showToast(msg, 'error'),
    };

    if (draft.currentStep === 'success') {
      wirePublishSuccess(ctx);
      return;
    }
    if (draft.currentStep === 2) {
      wireStep2Content(ctx);
      return;
    }
    if (draft.currentStep === 3) {
      wireStep3Review(ctx);
      return;
    }
    if (draft.currentStep === 4) {
      wireStep4Confirm(ctx);
      return;
    }
    wireStep1Basic(ctx);
  };

  function renderCurrentStepOnly() {
    const bannerMount = document.getElementById('sp-wizard-banner-mount');
    const progressMount = document.getElementById('sp-wizard-progress-mount');
    const activeMount = document.getElementById('sp-wizard-step-mount');
    if (!activeMount) return;

    if (bannerMount) bannerMount.innerHTML = renderWizardBannerHtml(draft);
    if (progressMount) progressMount.innerHTML = renderWizardProgressBarHtml(draft);
    activeMount.innerHTML = renderActiveStepHtml(draft);

    wireProgressBarClicks();
    wireActiveStepView();
  }

  async function goToStep(targetStep, options = {}) {
    clearTimeout(autosaveTimer);
    const prevStep = draft.currentStep;
    draft.currentStep = targetStep;
    if (typeof targetStep === 'number' && !options.keepErrors) {
      draft.errors = {};
    }

    if (options.persistStep && typeof targetStep === 'number') {
      try {
        await saveDraftToServer(null, { silent: Boolean(options.silent) });
      } catch (err) {
        draft.currentStep = prevStep;
        throw err;
      }
    }

    renderCurrentStepOnly();

    if (options.focusCover) {
      document.getElementById('sp-cover-dropzone')?.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    } else {
      document.getElementById('sp-wizard-shell')?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    }
  }

  function resetDraftState() {
    clearTimeout(autosaveTimer);
    const fresh = createBlankContentDraft(draft.commissionRate);
    fresh.requireApproval = draft.requireApproval;
    fresh.creatorVerifiedName = draft.creatorVerifiedName;
    if (fresh.creatorVerifiedName) {
      fresh.basicDetails.authorName = fresh.creatorVerifiedName;
    }
    Object.assign(draft, fresh);
    activeWizardDraft = draft;
    try {
      window.history.replaceState(null, '', '#/creator/upload?new=1');
    } catch {
      // ignore history errors
    }
    renderCurrentStepOnly();
    showToast('Upload wizard reset to Step 1.', 'info');
  }

  async function executePublish() {
    if (draft.publishing) return;
    draft.publishing = true;
    clearTimeout(autosaveTimer);
    const pubBtn = document.getElementById('sp4-publish-btn');
    const origText = pubBtn ? pubBtn.textContent : 'Publish Content';
    if (pubBtn) {
      pubBtn.disabled = true;
      pubBtn.textContent = draft.requireApproval ? 'Submitting...' : 'Publishing...';
    }

    const clientPublishKey = createUuidKey();
    try {
      const cid = await ensureDraftCreated();
      const preserveStatus =
        draft.status === 'approved' || draft.status === 'changes_requested'
          ? draft.status
          : 'draft';

      const payload = collectDraftPayload(draft, preserveStatus, {
        wizardStep: 4,
        clientPublishKey,
      });

      const ytUrl = (draft.contentResources.externalVideoUrl || '').trim();
      const ytResolved = ytUrl ? resolveVideoEmbed(ytUrl) : null;
      if (ytResolved) {
        payload.externalVideoUrl = ytUrl;
        payload.externalVideoTitle =
          (draft.contentResources.externalVideoTitle || '').trim() ||
          draft.contentResources.ytMeta?.title ||
          'YouTube Study Lecture';
      }

      await apiFetch(`/api/creator/contents/${cid}`, {
        method: 'PUT',
        body: payload,
      });

      const action =
        draft.status === 'changes_requested'
          ? 'resubmit'
          : draft.status === 'approved'
          ? 'update'
          : 'submit';

      const result = await apiFetch(`/api/creator/contents/${cid}/publish`, {
        method: 'POST',
        body: {
          ownershipConfirmed: true,
          clientPublishKey,
          copyrightDeclarations: payload.copyrightDeclarations,
          action,
        },
      });

      draft.dirty = false;
      draft.publishing = false;
      draft.publishedResult = result;
      draft.status = result?.content?.status || 'approved';
      draft.slug = result?.content?.slug || draft.slug;
      draft.maxCompletedStep = 4;
      draft.currentStep = 'success';

      try {
        window.history.replaceState(null, '', '#/creator/upload');
      } catch {
        // ignore history errors
      }

      renderCurrentStepOnly();
      showToast(result?.message || 'Published successfully on ScholarPress!', 'success');
    } catch (err) {
      draft.publishing = false;
      if (pubBtn) {
        pubBtn.disabled = false;
        pubBtn.textContent = origText;
      }
      showToast(err.message || 'Unable to publish content.', 'error');
    }
  }

  // Initial event binding for active step & progress bar
  wireProgressBarClicks();
  wireActiveStepView();

  // Hydrate upload-config quietly (commission rate, moderation mode, verified creator name)
  try {
    const cfg = await apiFetch('/api/creator/upload-config', { noCache: true });
    if (cfg) {
      draft.commissionRate = Number(cfg.commissionRate ?? draft.commissionRate ?? 10);
      draft.requireApproval = Boolean(cfg.requireApproval);
      if (cfg.creatorVerifiedName) {
        draft.creatorVerifiedName = cfg.creatorVerifiedName;
        if (!draft.basicDetails.authorName.trim()) {
          draft.basicDetails.authorName = cfg.creatorVerifiedName;
          const authorInput = document.getElementById('sp-author-input');
          if (authorInput && !authorInput.value.trim()) {
            authorInput.value = cfg.creatorVerifiedName;
          }
        }
      }
      if (draft.currentStep === 3 || draft.currentStep === 4) {
        renderCurrentStepOnly();
      }
    }
  } catch {
    // Non-fatal fallback to dashboard commissionRate
  }
}
