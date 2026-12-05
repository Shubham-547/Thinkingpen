import { resolveVideoEmbed, store } from '../api.js';

export const MAX_TITLE_LEN = 100;
export const MAX_SHORT_DESC_LEN = 300;
export const MIN_TITLE_LEN = 4;
export const MIN_SHORT_DESC_LEN = 15;
export const MAX_TAGS = 15;

export const ACCEPTED_FILE_EXTS =
  '.pdf,.doc,.docx,.ppt,.pptx,.jpg,.jpeg,.png,.webp,.mp4,.webm,.zip,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,image/jpeg,image/png,image/webp,video/mp4,video/webm,application/zip';

export const CLASS_LEVEL_SUGGESTIONS = [
  'Class 6',
  'Class 7',
  'Class 8',
  'Class 9',
  'Class 10',
  'Class 11',
  'Class 12',
  'JEE Main & Advanced',
  'NEET UG',
  'UPSC CSE',
  'GATE',
  'B.Sc',
  'B.Tech',
  'B.Com',
  'M.Sc',
  'Undergraduate',
  'Postgraduate',
  'Competitive Exams',
  'Skill Development',
];

export const COPYRIGHT_ITEMS = [
  {
    key: 'original_work',
    label: 'Your content is original and does not violate any copyright.',
  },
  {
    key: 'rights_to_publish',
    label: 'You have the rights to publish this content.',
  },
  {
    key: 'terms_accepted',
    label: 'You agree to ScholarPress Terms & Conditions.',
    hasTermsLink: true,
  },
  {
    key: 'educational_appropriate',
    label: 'This content is educational and appropriate for all audiences.',
  },
];

export function createUuidKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `sp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatClockTime(date = new Date()) {
  return date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

export function sanitizeHttpUrlClient(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  if (/^(javascript|data|vbscript|file|blob):/i.test(txt)) return null;
  try {
    const parsed = new URL(txt);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function classifyFileKind(fileObj) {
  const ft = String(fileObj?.fileType || '').toLowerCase();
  const mime = String(fileObj?.mimeType || '').toLowerCase();
  const name = String(fileObj?.originalName || '').toLowerCase();
  if (ft === 'link' || mime === 'text/uri-list') return 'Link';
  if (ft === 'video' || mime.startsWith('video/') || fileObj?.externalVideoUrl) return 'Video';
  if (ft === 'pdf' || mime === 'application/pdf' || name.endsWith('.pdf')) return 'PDF';
  if (ft === 'image' || mime.startsWith('image/')) return 'Image';
  if (
    name.endsWith('.ppt') ||
    name.endsWith('.pptx') ||
    mime.includes('powerpoint') ||
    mime.includes('presentation')
  ) {
    return 'Presentation';
  }
  if (
    name.endsWith('.doc') ||
    name.endsWith('.docx') ||
    mime.includes('msword') ||
    mime.includes('wordprocessingml')
  ) {
    return 'Document';
  }
  if (name.endsWith('.zip') || mime.includes('zip')) return 'ZIP Archive';
  return 'File';
}

export function createBlankContentDraft(commRate = 10) {
  return {
    id: null,
    slug: null,
    status: 'draft',
    currentStep: 1,
    maxCompletedStep: 0,
    resumedFromActiveDraft: false,
    dirty: false,
    saving: false,
    publishing: false,
    autosaveLabel: 'Ready to compose',
    commissionRate: Number(commRate || 10),
    requireApproval: false,
    creatorVerifiedName: (store.user?.name || '').trim(),
    basicDetails: {
      coverImageUrl: '',
      coverDimensions: '16:9 ratio',
      coverStatusText: 'Upload a cover image or choose a template above',
      title: '',
      authorName: (store.user?.name || '').trim(),
      publisherName: '',
      contentType: 'Educational Notes',
      language: 'English',
      categoryId: '',
      categorySearch: '',
      subjectId: '',
      tags: [],
      classLevel: '',
      chapter: '',
      topic: '',
      readingTimeMins: 8,
      shortDescription: '',
      detailedDescriptionHtml: '',
    },
    contentResources: {
      files: [],
      uploadQueue: [],
      externalVideoUrl: '',
      externalVideoTitle: '',
      ytDescription: '',
      ytMeta: null,
      ytExpanded: false,
      linkPanelOpen: false,
      linkTitleDraft: '',
      linkUrlDraft: '',
      bodyHtml: '',
      editorMode: 'rich',
      editorFullscreen: false,
      codePreviewOpen: false,
    },
    monetization: {
      isFree: true,
      priceInr: 49,
    },
    additionalOptions: {
      allowDownload: true,
      allowComments: true,
      allowReviews: true,
    },
    visibility: 'public',
    verification: {
      step3Original: false,
      step3NoViolation: false,
      finalDeclarations: {
        original_work: false,
        rights_to_publish: false,
        terms_accepted: false,
        educational_appropriate: false,
      },
    },
    errors: {},
    publishedResult: null,
  };
}

export function createContentDraftFromPayload(payload, commRate = 10, resumed = false) {
  const draft = createBlankContentDraft(commRate);
  const item = payload?.content || null;
  if (!item) return draft;

  const files = Array.isArray(payload?.files) ? payload.files : [];
  const meta = item.wizardMeta && typeof item.wizardMeta === 'object' ? item.wizardMeta : {};
  const ytFile = files.find((f) => f.fileType === 'video' && f.externalVideoUrl);
  const nonCoverNonYtFiles = files.filter(
    (f) => f.fileType !== 'cover' && !(f.fileType === 'video' && f.externalVideoUrl)
  );

  const savedStep = Number(item.wizardStep || 1);
  const clampedStep = Number.isInteger(savedStep) && savedStep >= 1 && savedStep <= 4 ? savedStep : 1;

  draft.id = Number(item.id);
  draft.slug = item.slug || null;
  draft.status = item.status || 'draft';
  draft.currentStep = clampedStep;
  draft.maxCompletedStep = Math.max(0, clampedStep - 1);
  draft.resumedFromActiveDraft = Boolean(resumed);
  draft.autosaveLabel =
    item.status === 'draft'
      ? `Draft #${item.id} · Step ${clampedStep} of 4`
      : `Editing #${item.id}`;

  draft.basicDetails = {
    coverImageUrl: item.coverImageUrl || '',
    coverDimensions: '16:9 ratio',
    coverStatusText: item.coverImageUrl
      ? 'Cover image ready'
      : 'Upload a cover image or choose a template above',
    title: item.title || '',
    authorName: (item.authorName || store.user?.name || '').trim(),
    publisherName: item.publisherName || '',
    contentType: item.contentType || 'Educational Notes',
    language: item.language || 'English',
    categoryId: item.categoryId ? String(item.categoryId) : '',
    categorySearch: '',
    subjectId: item.subjectId ? String(item.subjectId) : '',
    tags: Array.isArray(item.tags) ? [...item.tags] : Array.isArray(payload?.tags) ? [...payload.tags] : [],
    classLevel: item.classLevel || '',
    chapter: item.chapter || '',
    topic: item.topic || '',
    readingTimeMins: Number(item.readingTimeMins || 8),
    shortDescription: item.shortDescription || '',
    detailedDescriptionHtml: item.detailedDescriptionHtml || '',
  };

  const ytUrl = ytFile?.externalVideoUrl || '';
  const resolvedYt = ytUrl ? resolveVideoEmbed(ytUrl) : null;
  draft.contentResources = {
    files: nonCoverNonYtFiles,
    uploadQueue: [],
    externalVideoUrl: ytUrl,
    externalVideoTitle: meta.externalVideoTitle || ytFile?.originalName || '',
    ytDescription: meta.ytDescription || '',
    ytMeta: resolvedYt
      ? {
          ...resolvedYt,
          title: meta.externalVideoTitle || ytFile?.originalName || '',
        }
      : null,
    ytExpanded: Boolean(ytUrl),
    linkPanelOpen: false,
    linkTitleDraft: '',
    linkUrlDraft: '',
    bodyHtml: item.bodyHtml || '',
    editorMode: 'rich',
    editorFullscreen: false,
    codePreviewOpen: false,
  };

  const isFree = item.isFree !== false;
  const priceNum = Number(item.priceInr || 0);
  draft.monetization = {
    isFree,
    priceInr: !isFree && priceNum >= 10 ? priceNum : 49,
  };

  draft.additionalOptions = {
    allowDownload: item.allowDownload !== false,
    allowComments: item.allowComments !== false,
    allowReviews: item.allowReviews !== false,
  };

  draft.visibility = item.visibility || 'public';

  // Step 3 two ownership confirmations stored cleanly in wizardMeta
  draft.verification.step3Original = Boolean(meta.step3OwnershipOriginal);
  draft.verification.step3NoViolation = Boolean(meta.step3OwnershipNoViolation);

  // Step 4 Final Verification checkboxes: NEVER preselected on a new/unverified draft;
  // only restored if explicitly accepted in copyrightDeclarations for this item
  const declarations = Array.isArray(payload?.copyrightDeclarations) ? payload.copyrightDeclarations : [];
  if (declarations.length > 0) {
    for (const d of declarations) {
      if (
        d?.declarationType &&
        Object.prototype.hasOwnProperty.call(draft.verification.finalDeclarations, d.declarationType)
      ) {
        draft.verification.finalDeclarations[d.declarationType] = d.accepted === true;
      }
    }
  } else if (item.status !== 'draft' && item.ownershipConfirmed) {
    for (const c of COPYRIGHT_ITEMS) {
      draft.verification.finalDeclarations[c.key] = true;
    }
  }

  return draft;
}

export function allFinalDeclarationsAccepted(draft) {
  return COPYRIGHT_ITEMS.every((c) => Boolean(draft.verification.finalDeclarations[c.key]));
}

export function getVisibleAttachedFiles(draft) {
  return (draft.contentResources.files || []).filter(
    (f) => f.fileType !== 'cover' && !(f.fileType === 'video' && f.externalVideoUrl)
  );
}

export function countResourceBreakdown(draft) {
  const list = getVisibleAttachedFiles(draft);
  const imageFiles = list.filter((f) => classifyFileKind(f) === 'Image');
  const uploadedVideos = list.filter((f) => classifyFileKind(f) === 'Video');
  const docAndLinkFiles = list.filter((f) => {
    const k = classifyFileKind(f);
    return k !== 'Image' && k !== 'Video';
  });
  const ytResolved = draft.contentResources.externalVideoUrl
    ? resolveVideoEmbed(draft.contentResources.externalVideoUrl)
    : null;
  const videoCount = uploadedVideos.length + (ytResolved ? 1 : 0);
  const docExtensions = Array.from(
    new Set(
      docAndLinkFiles.map((f) => {
        const k = classifyFileKind(f);
        return k === 'Presentation' ? 'PPT' : k === 'Document' ? 'DOC' : k;
      })
    )
  );

  return {
    totalAttached: list.length + (ytResolved ? 1 : 0),
    docFilesCount: docAndLinkFiles.length,
    docExtensionsLabel: docExtensions.length ? docExtensions.join(', ') : '',
    videoCount,
    hasYtPlaylist: Boolean(ytResolved?.isPlaylist),
    hasYtVideo: Boolean(ytResolved),
    imageCount: imageFiles.length,
    hasBodyText: stripHtmlTags(draft.contentResources.bodyHtml).length >= 20,
    hasDetailedText: stripHtmlTags(draft.basicDetails.detailedDescriptionHtml).length >= 20,
  };
}

export function hasValidStudyMaterial(draft) {
  const b = countResourceBreakdown(draft);
  return b.totalAttached > 0 || b.hasBodyText || b.hasDetailedText;
}

export function validateStep1Fields(draft) {
  const errs = {};
  const b = draft.basicDetails;
  const title = (b.title || '').trim();
  const author = (b.authorName || '').trim();
  const shortDesc = (b.shortDescription || '').trim();

  if (!(b.coverImageUrl || '').trim()) {
    errs.coverImageUrl = 'Please upload a cover image or select an editorial template.';
  }
  if (title.length < MIN_TITLE_LEN || title.length > MAX_TITLE_LEN) {
    errs.title = `Title must be between ${MIN_TITLE_LEN} and ${MAX_TITLE_LEN} characters.`;
  }
  if (author.length < 2) {
    errs.authorName = 'Author / Creator Name must be at least 2 characters.';
  }
  if (!b.contentType) {
    errs.contentType = 'Please select a Content Type.';
  }
  if (!b.language) {
    errs.language = 'Please select a Language.';
  }
  if (!b.categoryId) {
    errs.categoryId = 'Please select a Category.';
  }
  if (shortDesc.length < MIN_SHORT_DESC_LEN || shortDesc.length > MAX_SHORT_DESC_LEN) {
    errs.shortDescription = `Short description must be between ${MIN_SHORT_DESC_LEN} and ${MAX_SHORT_DESC_LEN} characters.`;
  }

  return { valid: Object.keys(errs).length === 0, errors: errs };
}

export function validateStep2Fields(draft) {
  const errs = {};
  const queue = draft.contentResources.uploadQueue || [];
  if (queue.some((q) => q.status === 'uploading')) {
    errs.uploadQueue = 'Please wait for active file uploads to complete before continuing.';
  }
  const ytRaw = (draft.contentResources.externalVideoUrl || '').trim();
  if (ytRaw && !resolveVideoEmbed(ytRaw)) {
    errs.externalVideoUrl = 'Please enter a valid YouTube video or playlist URL (or remove it).';
  }
  if (!hasValidStudyMaterial(draft)) {
    errs.contentResource =
      'Add at least one educational resource: upload files, attach an HTTP/HTTPS link, embed a YouTube video/playlist, or write study notes (20+ chars) in the editor.';
  }
  return { valid: Object.keys(errs).length === 0, errors: errs };
}

export function validateStep3Fields(draft) {
  const errs = {};
  const { isFree, priceInr } = draft.monetization;
  const priceNum = Number(priceInr);
  if (!isFree && (!Number.isFinite(priceNum) || priceNum < 10 || priceNum > 50000)) {
    errs.priceInr = 'Paid content price must be between ₹10 and ₹50,000.';
  }
  if (!draft.verification.step3Original || !draft.verification.step3NoViolation) {
    errs.step3Ownership = 'Please confirm both Copyright & Ownership checkboxes before proceeding.';
  }
  return { valid: Object.keys(errs).length === 0, errors: errs };
}

export function validateStep4Fields(draft) {
  const step1 = validateStep1Fields(draft);
  const step2 = validateStep2Fields(draft);
  const step3 = validateStep3Fields(draft);
  const errs = { ...step1.errors, ...step2.errors, ...step3.errors };
  if (!allFinalDeclarationsAccepted(draft)) {
    errs.finalVerification = 'Please confirm all 4 Final Verification declarations before publishing.';
  }
  return {
    valid: step1.valid && step2.valid && step3.valid && allFinalDeclarationsAccepted(draft),
    errors: errs,
    firstInvalidStep: !step1.valid ? 1 : !step2.valid ? 2 : !step3.valid ? 3 : 4,
  };
}

export function collectDraftPayload(draft, statusOverride, extras = {}) {
  const b = draft.basicDetails;
  const r = draft.contentResources;
  const m = draft.monetization;
  const o = draft.additionalOptions;
  const v = draft.verification;

  const firstCatId = b.categoryId ? Number(b.categoryId) : Number(store.categories?.[0]?.id || 1);
  const finalVerified = allFinalDeclarationsAccepted(draft);
  const ytUrl = (r.externalVideoUrl || '').trim();
  const isFree = Boolean(m.isFree);
  const priceInr = isFree ? 0 : Math.max(0, Math.round(Number(m.priceInr || 0) * 100) / 100);
  const wizardStep =
    typeof draft.currentStep === 'number'
      ? Math.min(4, Math.max(1, draft.currentStep))
      : 4;

  return {
    title: (b.title || '').trim(),
    authorName: (b.authorName || store.user?.name || '').trim(),
    publisherName: (b.publisherName || '').trim(),
    contentType: b.contentType || 'Educational Notes',
    categoryId: firstCatId,
    subjectId: b.subjectId ? Number(b.subjectId) : null,
    language: b.language || 'English',
    tags: Array.isArray(b.tags) ? b.tags : [],
    classLevel: (b.classLevel || '').trim(),
    chapter: (b.chapter || '').trim(),
    topic: (b.topic || '').trim(),
    readingTimeMins: Math.max(1, Number(b.readingTimeMins || 8)),
    shortDescription: (b.shortDescription || '').trim(),
    detailedDescriptionHtml: b.detailedDescriptionHtml || '',
    bodyHtml: r.bodyHtml || '',
    coverImageUrl: (b.coverImageUrl || '').trim(),
    externalVideoUrl: ytUrl,
    externalVideoTitle:
      (r.externalVideoTitle || '').trim() ||
      r.ytMeta?.title ||
      'YouTube Study Lecture',
    isFree,
    priceInr,
    visibility: draft.visibility || 'public',
    allowDownload: Boolean(o.allowDownload),
    allowComments: Boolean(o.allowComments),
    allowReviews: Boolean(o.allowReviews),
    wizardStep,
    wizardMeta: {
      ytDescription: (r.ytDescription || '').trim(),
      externalVideoTitle: (r.externalVideoTitle || '').trim(),
      step3OwnershipOriginal: Boolean(v.step3Original),
      step3OwnershipNoViolation: Boolean(v.step3NoViolation),
    },
    ownershipConfirmed: finalVerified,
    copyrightDeclarations: COPYRIGHT_ITEMS.map((c) => ({
      declarationType: c.key,
      accepted: Boolean(v.finalDeclarations[c.key]),
    })),
    ...(statusOverride ? { status: statusOverride } : {}),
    ...extras,
  };
}
