import crypto from 'node:crypto';
import type { ClientSession, Db, Document, MongoClient } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import {
  applyContentDeleteCascades,
  applyContentFileDeleteCascades,
} from '../cascades.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import {
  inrToPaise,
  paiseToInrString,
  type AuditLogDoc,
  type CategoryDoc,
  type CommissionRecordDoc,
  type ContentDoc,
  type ContentDownloadDoc,
  type ContentFileDoc,
  type ContentTagDoc,
  type ContentViewEventDoc,
  type ContentViewSessionDoc,
  type CopyrightDeclarationDoc,
  type CreatorContentHistoryDoc,
  type CreatorProfileDoc,
  type NotificationDoc,
  type PaymentDoc,
  type PurchaseDoc,
  type SubjectDoc,
  type UserDoc,
} from '../types.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import { isMongoAuthUnavailableError } from './auth.ts';
import { hundredthsToRatingString } from './catalog.ts';

/**
 * MongoDB Content Management Repository (STEP 3 — Sub-Phase D)
 *
 * Covers:
 * - Content creation, editing, draft resume, duplication, settings updates
 * - Publishing, unpublishing, submission, resubmission, admin moderation
 * - Soft-delete (15-day Recycle Bin), recovery, and transactional permanent purge
 * - Content file & cover metadata, SHA-256 / storage-key / URL deduplication
 * - Cross-content storage reference counting before object deletion
 * - Copyright declarations, creator content history, notifications, audit logs
 *
 * Boundaries:
 * - File binaries stay in S3/Tigris object storage or local disk (never in MongoDB).
 * - Smart search, comments/reviews/likes/followers, and payments/wallet/earnings
 *   remain on PostgreSQL.
 */

export interface ContentRepoDeps {
  db?: Db;
  client?: MongoClient;
}

export type ContentStatus = ContentDoc['status'];
export type ContentVisibility = ContentDoc['visibility'];

export const REQUIRED_COPYRIGHT_DECLARATION_TYPES = [
  'original_work',
  'rights_to_publish',
  'terms_accepted',
  'educational_appropriate',
] as const;

export const ALLOWED_PUBLISH_SOURCE_STATUSES: readonly ContentStatus[] = [
  'draft',
  'changes_requested',
  'rejected',
];

export const ALLOWED_ADMIN_CONTENT_STATUSES: readonly ContentStatus[] = [
  'approved',
  'rejected',
  'changes_requested',
  'removed',
  'pending',
  'draft',
];

export interface ContentRecord {
  id: number;
  creatorId: number;
  title: string;
  slug: string;
  authorName: string | null;
  publisherName: string | null;
  shortDescription: string;
  detailedDescriptionHtml: string | null;
  bodyHtml: string | null;
  previewHtml: string | null;
  coverImageUrl: string | null;
  categoryId: number | null;
  subjectId: number | null;
  language: string;
  contentType: string;
  classLevel: string | null;
  chapter: string | null;
  topic: string | null;
  chapterOrder: number | null;
  durationSeconds: number | null;
  studyLabel: string | null;
  priceInr: string;
  isFree: boolean;
  customCommissionRate: string | null;
  visibility: ContentVisibility;
  allowDownload: boolean;
  allowComments: boolean;
  allowReviews: boolean;
  wizardStep: number;
  wizardMeta: ContentDoc['wizardMeta'];
  clientPublishKey: string | null;
  status: ContentStatus;
  previousStatus: string | null;
  deletedAt: Date | null;
  deletedBy: number | null;
  purgeAfter: Date | null;
  rejectionReason: string | null;
  isFeatured: boolean;
  ownershipConfirmed: boolean;
  viewsCount: number;
  downloadsCount: number;
  likesCount: number;
  purchasesCount: number;
  avgRating: string;
  reviewsCount: number;
  readingTimeMins: number;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContentFileRecord {
  id: number;
  contentId: number;
  fileType: string;
  originalName: string;
  storagePath: string;
  storageProvider: string;
  storageKey: string | null;
  thumbPath: string | null;
  sha256Hash: string | null;
  mimeType: string;
  sizeBytes: number;
  isPreview: boolean;
  externalVideoUrl: string | null;
  scanStatus: ContentFileDoc['scanStatus'];
  scanDetails: string | null;
  createdAt: Date;
}

export interface ContentTagRecord {
  id: number;
  contentId: number;
  tag: string;
}

export interface CopyrightDeclarationRecord {
  id: number;
  contentId: number;
  creatorId: number;
  declarationType: string;
  accepted: boolean;
  acceptedAt: Date;
  policyVersion: string;
  createdAt: Date;
}

export interface ContentEditBundle {
  content: ContentRecord;
  files: ContentFileRecord[];
  tags: ContentTagRecord[];
  copyrightDeclarations: CopyrightDeclarationRecord[];
}

export function isMongoContentUnavailableError(err: unknown): boolean {
  return isMongoAuthUnavailableError(err);
}

function isDuplicateKeyError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 11000);
}

function createContentHttpError(message: string, httpStatus: number): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

function bpsToRateString(bps: number | null | undefined): string | null {
  if (bps === null || bps === undefined) return null;
  if (!Number.isFinite(bps)) return null;
  return (Math.round(bps) / 100).toFixed(2);
}

function rateToBps(rate: number | string | null | undefined): number | null {
  if (rate === null || rate === undefined || rate === '') return null;
  const num = typeof rate === 'string' ? Number(rate.trim()) : rate;
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

export function mapContentDocToRecord(doc: ContentDoc): ContentRecord {
  return {
    id: doc.id,
    creatorId: doc.creatorId,
    title: doc.title,
    slug: doc.slug,
    authorName: doc.authorName ?? null,
    publisherName: doc.publisherName ?? null,
    shortDescription: doc.shortDescription ?? '',
    detailedDescriptionHtml: doc.detailedDescriptionHtml ?? null,
    bodyHtml: doc.bodyHtml ?? null,
    previewHtml: doc.previewHtml ?? null,
    coverImageUrl: doc.coverImageUrl ?? null,
    categoryId: doc.categoryId ?? null,
    subjectId: doc.subjectId ?? null,
    language: doc.language || 'English',
    contentType: doc.contentType,
    classLevel: doc.classLevel ?? null,
    chapter: doc.chapter ?? null,
    topic: doc.topic ?? null,
    chapterOrder: doc.chapterOrder ?? null,
    durationSeconds: doc.durationSeconds ?? null,
    studyLabel: doc.studyLabel ?? null,
    priceInr: paiseToInrString(Number(doc.pricePaise ?? 0)),
    isFree: Boolean(doc.isFree),
    customCommissionRate: bpsToRateString(doc.customCommissionRateBps),
    visibility: doc.visibility || 'public',
    allowDownload: doc.allowDownload !== false,
    allowComments: doc.allowComments !== false,
    allowReviews: doc.allowReviews !== false,
    wizardStep: Number(doc.wizardStep ?? 1),
    wizardMeta: doc.wizardMeta ?? null,
    clientPublishKey: doc.clientPublishKey ?? null,
    status: doc.status,
    previousStatus: doc.previousStatus ?? null,
    deletedAt: doc.deletedAt ?? null,
    deletedBy: doc.deletedBy ?? null,
    purgeAfter: doc.purgeAfter ?? null,
    rejectionReason: doc.rejectionReason ?? null,
    isFeatured: Boolean(doc.isFeatured),
    ownershipConfirmed: Boolean(doc.ownershipConfirmed),
    viewsCount: Number(doc.viewsCount ?? 0),
    downloadsCount: Number(doc.downloadsCount ?? 0),
    likesCount: Number(doc.likesCount ?? 0),
    purchasesCount: Number(doc.purchasesCount ?? 0),
    avgRating: hundredthsToRatingString(doc.avgRatingHundredths),
    reviewsCount: Number(doc.reviewsCount ?? 0),
    readingTimeMins: Number(doc.readingTimeMins ?? 0),
    publishedAt: doc.publishedAt ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export function mapContentFileDocToRecord(doc: ContentFileDoc): ContentFileRecord {
  return {
    id: doc.id,
    contentId: doc.contentId,
    fileType: doc.fileType,
    originalName: doc.originalName,
    storagePath: doc.storagePath,
    storageProvider: doc.storageProvider,
    storageKey: doc.storageKey ?? null,
    thumbPath: doc.thumbPath ?? null,
    sha256Hash: doc.sha256Hash ?? null,
    mimeType: doc.mimeType,
    sizeBytes: Number(doc.sizeBytes ?? 0),
    isPreview: Boolean(doc.isPreview),
    externalVideoUrl: doc.externalVideoUrl ?? null,
    scanStatus: doc.scanStatus,
    scanDetails: doc.scanDetails ?? null,
    createdAt: doc.createdAt,
  };
}

export function mapContentTagDocToRecord(doc: ContentTagDoc): ContentTagRecord {
  return {
    id: doc.id,
    contentId: doc.contentId,
    tag: doc.tag,
  };
}

export function mapCopyrightDeclarationDocToRecord(
  doc: CopyrightDeclarationDoc
): CopyrightDeclarationRecord {
  return {
    id: doc.id,
    contentId: doc.contentId,
    creatorId: doc.creatorId,
    declarationType: doc.declarationType,
    accepted: Boolean(doc.accepted),
    acceptedAt: doc.acceptedAt,
    policyVersion: doc.policyVersion || 'v1',
    createdAt: doc.createdAt,
  };
}

async function notifyAdminsInSession(
  db: Db,
  session: ClientSession | undefined,
  payload: { type: string; title: string; message: string; link: string }
): Promise<void> {
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const notificationsCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
  const admins = await usersCol
    .find({ role: 'admin' }, { projection: { _id: 0, id: 1 }, session })
    .toArray();
  if (admins.length === 0) return;

  const now = new Date();
  for (const admin of admins) {
    const notifId = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
    await notificationsCol.insertOne(
      {
        id: notifId,
        userId: admin.id,
        type: payload.type,
        title: payload.title,
        message: payload.message,
        link: payload.link,
        isRead: false,
        createdAt: now,
      },
      session ? { session } : undefined
    );
  }
}

async function writeHistoryInSession(
  db: Db,
  session: ClientSession | undefined,
  params: {
    creatorId: number;
    contentId?: number | null;
    action: string;
    contentTitle: string;
    contentType: string;
    authorName?: string | null;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  const col = getMongoCollection<CreatorContentHistoryDoc>(MONGO_COLLECTIONS.creatorContentHistory, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.creatorContentHistory, { db, session });
  await col.insertOne(
    {
      id,
      creatorId: params.creatorId,
      contentId: params.contentId ?? null,
      action: params.action,
      contentTitle: params.contentTitle,
      contentType: params.contentType,
      authorName: params.authorName ?? null,
      details: params.details ?? {},
      createdAt: new Date(),
    },
    session ? { session } : undefined
  );
}

async function upsertCopyrightDeclarationsInSession(
  db: Db,
  session: ClientSession | undefined,
  contentId: number,
  creatorId: number,
  entries: Map<string, boolean>
): Promise<void> {
  if (entries.size === 0) return;
  const col = getMongoCollection<CopyrightDeclarationDoc>(MONGO_COLLECTIONS.copyrightDeclarations, db);
  const now = new Date();
  for (const [declarationType, accepted] of entries.entries()) {
    const safeType = declarationType.slice(0, 64);
    const existing = await col.findOne(
      { contentId, declarationType: safeType },
      { projection: { _id: 0, id: 1 }, session }
    );
    if (existing) {
      await col.updateOne(
        { id: existing.id },
        { $set: { accepted: Boolean(accepted), acceptedAt: now, policyVersion: 'v1' } },
        session ? { session } : undefined
      );
    } else {
      const id = await getNextSequenceId(MONGO_COLLECTIONS.copyrightDeclarations, { db, session });
      await col.insertOne(
        {
          id,
          contentId,
          creatorId,
          declarationType: safeType,
          accepted: Boolean(accepted),
          acceptedAt: now,
          policyVersion: 'v1',
          createdAt: now,
        },
        session ? { session } : undefined
      );
    }
  }
}

export function buildCopyrightDeclarationMap(
  rawDeclarations: unknown,
  ownershipConfirmed: boolean
): { map: Map<string, boolean>; allValid: boolean } {
  const inputMap = new Map<string, boolean>();
  if (Array.isArray(rawDeclarations)) {
    for (const entry of rawDeclarations) {
      if (entry && typeof entry === 'object') {
        const dt = String((entry as Record<string, unknown>).declarationType || '').trim();
        const acc = Boolean((entry as Record<string, unknown>).accepted);
        if (dt) inputMap.set(dt, acc);
      } else if (typeof entry === 'string') {
        const dt = entry.trim();
        if (dt) inputMap.set(dt, true);
      }
    }
  } else if (rawDeclarations && typeof rawDeclarations === 'object') {
    const obj = rawDeclarations as Record<string, unknown>;
    if (obj.originalWork !== undefined) inputMap.set('original_work', Boolean(obj.originalWork));
    if (obj.rightsToPublish !== undefined) inputMap.set('rights_to_publish', Boolean(obj.rightsToPublish));
    if (obj.termsAccepted !== undefined) inputMap.set('terms_accepted', Boolean(obj.termsAccepted));
    if (obj.educationalAppropriate !== undefined) {
      inputMap.set('educational_appropriate', Boolean(obj.educationalAppropriate));
    }
  }

  if (inputMap.size === 0 && ownershipConfirmed) {
    for (const dt of REQUIRED_COPYRIGHT_DECLARATION_TYPES) {
      inputMap.set(dt, true);
    }
  }

  const allValid =
    REQUIRED_COPYRIGHT_DECLARATION_TYPES.every((dt) => inputMap.get(dt) === true) ||
    ownershipConfirmed;
  return { map: inputMap, allValid };
}

export async function recordCreatorContentHistoryMongo(
  params: {
    creatorId: number;
    contentId?: number | null;
    action: string;
    contentTitle: string;
    contentType: string;
    authorName?: string | null;
    details?: Record<string, unknown>;
  },
  deps: ContentRepoDeps = {}
): Promise<void> {
  const db = deps.db ?? (await getMongoDb());
  await writeHistoryInSession(db, undefined, params);
}

export async function recordContentAuditLogMongo(
  params: {
    actorId: number | null;
    action: string;
    entityType: string;
    entityId: string | null;
    details?: Record<string, unknown>;
    ipAddress?: string | null;
  },
  deps: ContentRepoDeps = {}
): Promise<void> {
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.auditLogs, { db });
  await col.insertOne({
    id,
    actorId: params.actorId,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    details: params.details ?? null,
    ipAddress: params.ipAddress ?? null,
    createdAt: new Date(),
  });
}

export async function upsertCopyrightDeclarationsMongo(
  contentId: number,
  creatorId: number,
  rawDeclarations: unknown,
  ownershipConfirmed: boolean,
  deps: ContentRepoDeps = {}
): Promise<boolean> {
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const db = deps.db ?? (await getMongoDb());
  const { map, allValid } = buildCopyrightDeclarationMap(rawDeclarations, ownershipConfirmed);
  await upsertCopyrightDeclarationsInSession(db, undefined, safeContentId, safeCreatorId, map);
  return allValid;
}

export async function getContentByIdMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const doc = await col.findOne({ id: safeId });
  return doc ? mapContentDocToRecord(doc) : null;
}

export async function findContentByClientPublishKeyMongo(
  creatorId: number,
  clientPublishKey: string,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord | null> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const safeKey = assertSafeString(clientPublishKey, 'clientPublishKey').trim();
  if (!safeKey) return null;
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const doc = await col.findOne({
    creatorId: safeCreatorId,
    clientPublishKey: safeKey,
    deletedAt: null,
  });
  return doc ? mapContentDocToRecord(doc) : null;
}

export async function assertCategoryAndSubjectExistMongo(
  categoryId: number | null,
  subjectId: number | null,
  deps: ContentRepoDeps = {}
): Promise<void> {
  if (categoryId !== null) {
    const safeCatId = assertPositiveIntId(categoryId, 'categoryId');
    const col = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, deps.db);
    const exists = await col.findOne({ id: safeCatId }, { projection: { _id: 0, id: 1 } });
    if (!exists) {
      throw createContentHttpError('Selected category does not exist.', 400);
    }
  }
  if (subjectId !== null) {
    const safeSubjId = assertPositiveIntId(subjectId, 'subjectId');
    const col = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, deps.db);
    const exists = await col.findOne({ id: safeSubjId }, { projection: { _id: 0, id: 1 } });
    if (!exists) {
      throw createContentHttpError('Selected subject does not exist.', 400);
    }
  }
}

export async function getContentBundleForEditMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<ContentEditBundle | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, deps.db);
  const declsCol = getMongoCollection<CopyrightDeclarationDoc>(
    MONGO_COLLECTIONS.copyrightDeclarations,
    deps.db
  );

  const doc = await contentsCol.findOne({ id: safeId });
  if (!doc) return null;

  const [files, tags, decls] = await Promise.all([
    filesCol.find({ contentId: safeId }).sort({ id: 1 }).toArray(),
    tagsCol.find({ contentId: safeId }).sort({ id: 1 }).toArray(),
    declsCol.find({ contentId: safeId }).sort({ id: 1 }).toArray(),
  ]);

  return {
    content: mapContentDocToRecord(doc),
    files: files.map(mapContentFileDocToRecord),
    tags: tags.map(mapContentTagDocToRecord),
    copyrightDeclarations: decls.map(mapCopyrightDeclarationDocToRecord),
  };
}

export async function getActiveDraftForCreatorMongo(
  creatorId: number,
  deps: ContentRepoDeps = {}
): Promise<ContentEditBundle | null> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, deps.db);
  const declsCol = getMongoCollection<CopyrightDeclarationDoc>(
    MONGO_COLLECTIONS.copyrightDeclarations,
    deps.db
  );

  const doc = await contentsCol
    .find({ creatorId: safeCreatorId, status: 'draft', deletedAt: null })
    .sort({ updatedAt: -1, id: -1 })
    .limit(1)
    .toArray();

  const item = doc[0];
  if (!item) return null;

  const [files, tags, decls] = await Promise.all([
    filesCol.find({ contentId: item.id }).sort({ id: 1 }).toArray(),
    tagsCol.find({ contentId: item.id }).sort({ id: 1 }).toArray(),
    declsCol.find({ contentId: item.id }).sort({ id: 1 }).toArray(),
  ]);

  return {
    content: mapContentDocToRecord(item),
    files: files.map(mapContentFileDocToRecord),
    tags: tags.map(mapContentTagDocToRecord),
    copyrightDeclarations: decls.map(mapCopyrightDeclarationDocToRecord),
  };
}

export interface CreateContentMongoInput {
  creatorId: number;
  creatorName: string;
  title: string;
  slug: string;
  authorName: string | null;
  publisherName: string | null;
  shortDescription: string;
  detailedDescriptionHtml: string | null;
  bodyHtml: string | null;
  previewHtml: string | null;
  coverImageUrl: string | null;
  categoryId: number | null;
  subjectId: number | null;
  language: string;
  contentType: string;
  classLevel: string | null;
  chapter: string | null;
  topic: string | null;
  chapterOrder: number | null;
  durationSeconds: number | null;
  studyLabel: string | null;
  priceInr: string | number;
  isFree: boolean;
  visibility: ContentVisibility;
  allowDownload: boolean;
  allowComments: boolean;
  allowReviews: boolean;
  wizardStep: number;
  wizardMeta: ContentDoc['wizardMeta'];
  clientPublishKey: string | null;
  status: ContentStatus;
  ownershipConfirmed: boolean;
  readingTimeMins: number;
  publishedAt: Date | null;
  tags: string[];
  externalVideo?: { url: string; title: string } | null;
  links?: Array<{ url: string; title: string }>;
  copyrightDeclarationsRaw?: unknown;
  writeCopyrightDeclarations?: boolean;
}

export async function createContentMongo(
  input: CreateContentMongoInput,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord> {
  const safeCreatorId = assertPositiveIntId(input.creatorId, 'creatorId');
  await assertCategoryAndSubjectExistMongo(input.categoryId, input.subjectId, deps);
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, db);
      const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);
      const now = new Date();
      const contentId = await getNextSequenceId(MONGO_COLLECTIONS.contents, { db, session });

      const doc: ContentDoc = {
        id: contentId,
        creatorId: safeCreatorId,
        title: input.title,
        slug: input.slug,
        authorName: input.authorName,
        publisherName: input.publisherName,
        shortDescription: input.shortDescription,
        detailedDescriptionHtml: input.detailedDescriptionHtml,
        bodyHtml: input.bodyHtml,
        previewHtml: input.previewHtml,
        coverImageUrl: input.coverImageUrl,
        categoryId: input.categoryId,
        subjectId: input.subjectId,
        language: input.language,
        contentType: input.contentType,
        classLevel: input.classLevel,
        chapter: input.chapter,
        topic: input.topic,
        chapterOrder: input.chapterOrder,
        durationSeconds: input.durationSeconds,
        studyLabel: input.studyLabel,
        pricePaise: input.isFree ? 0 : inrToPaise(input.priceInr),
        isFree: input.isFree,
        customCommissionRateBps: null,
        visibility: input.visibility,
        allowDownload: input.allowDownload,
        allowComments: input.allowComments,
        allowReviews: input.allowReviews,
        wizardStep: input.wizardStep,
        wizardMeta: input.wizardMeta,
        clientPublishKey: input.clientPublishKey,
        status: input.status,
        previousStatus: null,
        deletedAt: null,
        deletedBy: null,
        purgeAfter: null,
        rejectionReason: null,
        isFeatured: false,
        ownershipConfirmed: input.ownershipConfirmed,
        viewsCount: 0,
        downloadsCount: 0,
        likesCount: 0,
        purchasesCount: 0,
        avgRatingHundredths: 0,
        reviewsCount: 0,
        readingTimeMins: input.readingTimeMins,
        publishedAt: input.publishedAt,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await contentsCol.insertOne(doc, { session });
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          throw createContentHttpError('A publication with this slug already exists.', 409);
        }
        throw err;
      }

      if (input.tags.length > 0) {
        const uniqueTags = Array.from(
          new Set(input.tags.map((t) => t.toLowerCase().slice(0, 40)).filter(Boolean))
        ).slice(0, 15);
        for (const tag of uniqueTags) {
          const tagId = await getNextSequenceId(MONGO_COLLECTIONS.contentTags, { db, session });
          await tagsCol.insertOne({ id: tagId, contentId, tag }, { session });
        }
      }

      if (input.externalVideo && /^https?:\/\//i.test(input.externalVideo.url)) {
        const fileId = await getNextSequenceId(MONGO_COLLECTIONS.contentFiles, { db, session });
        await filesCol.insertOne(
          {
            id: fileId,
            contentId,
            fileType: 'video',
            originalName: input.externalVideo.title,
            storagePath: 'external',
            storageProvider: 'external',
            storageKey: null,
            thumbPath: null,
            sha256Hash: null,
            mimeType: 'video/external',
            sizeBytes: 0,
            isPreview: false,
            externalVideoUrl: input.externalVideo.url,
            scanStatus: 'clean',
            scanDetails: 'Verified external video embed URL',
            createdAt: now,
          },
          { session }
        );
      }

      if (input.links && input.links.length > 0) {
        for (const l of input.links.slice(0, 15)) {
          const fileId = await getNextSequenceId(MONGO_COLLECTIONS.contentFiles, { db, session });
          await filesCol.insertOne(
            {
              id: fileId,
              contentId,
              fileType: 'link',
              originalName: l.title,
              storagePath: 'external',
              storageProvider: 'external',
              storageKey: null,
              thumbPath: null,
              sha256Hash: null,
              mimeType: 'text/uri-list',
              sizeBytes: 0,
              isPreview: false,
              externalVideoUrl: l.url,
              scanStatus: 'clean',
              scanDetails: 'Verified HTTPS URL',
              createdAt: now,
            },
            { session }
          );
        }
      }

      if (input.writeCopyrightDeclarations) {
        const { map } = buildCopyrightDeclarationMap(
          input.copyrightDeclarationsRaw,
          input.ownershipConfirmed
        );
        await upsertCopyrightDeclarationsInSession(db, session, contentId, safeCreatorId, map);
      }

      if (input.status === 'pending') {
        await notifyAdminsInSession(db, session, {
          type: 'content_submission',
          title: 'New content awaiting approval',
          message: `${input.creatorName} submitted "${input.title}" (${input.contentType}) for review.`,
          link: '#/admin/approvals',
        });
      }

      const mapped = mapContentDocToRecord(doc);
      await writeHistoryInSession(db, session, {
        creatorId: safeCreatorId,
        contentId,
        action:
          input.status === 'approved'
            ? 'published'
            : input.status === 'pending'
            ? 'submitted_for_review'
            : 'created',
        contentTitle: mapped.title,
        contentType: mapped.contentType,
        authorName: mapped.authorName,
        details: {
          slug: mapped.slug,
          status: mapped.status,
          visibility: mapped.visibility,
          publisherName: mapped.publisherName,
          isFree: mapped.isFree,
          priceInr: mapped.priceInr,
          language: mapped.language,
        },
      });

      return mapped;
    },
    { client: deps.client }
  );
}

export interface UpdateContentMongoInput {
  contentId: number;
  actorName: string;
  previousStatus: ContentStatus;
  previousRejectionReason: string | null;
  creatorId: number;
  title: string;
  authorName: string | null;
  publisherName: string | null;
  shortDescription: string;
  detailedDescriptionHtml: string | null;
  bodyHtml: string | null;
  previewHtml: string | null;
  coverImageUrl: string | null;
  categoryId: number | null;
  subjectId: number | null;
  language: string;
  contentType: string;
  classLevel: string | null;
  chapter: string | null;
  topic: string | null;
  chapterOrder: number | null;
  durationSeconds: number | null;
  studyLabel: string | null;
  isFree: boolean;
  priceInr: string | number;
  visibility: ContentVisibility;
  allowDownload: boolean;
  allowComments: boolean;
  allowReviews: boolean;
  wizardStep: number;
  wizardMeta: ContentDoc['wizardMeta'];
  clientPublishKey: string | null;
  ownershipConfirmed: boolean;
  status: ContentStatus;
  rejectionReason: string | null;
  publishedAt: Date | null;
  readingTimeMins: number;
  tags?: string[];
  externalVideoUpdate?: { provided: boolean; normalizedUrl: string | null; videoTitle: string; existingFileIds: number[] };
  copyrightDeclarationsRaw?: unknown;
  writeCopyrightDeclarations?: boolean;
  isResubmission?: boolean;
  historyAction: string;
}

export async function updateContentMongo(
  input: UpdateContentMongoInput,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord> {
  const safeId = assertPositiveIntId(input.contentId, 'contentId');
  await assertCategoryAndSubjectExistMongo(input.categoryId, input.subjectId, deps);
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, db);
      const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);
      const now = new Date();

      const updated = await contentsCol.findOneAndUpdate(
        { id: safeId, status: input.previousStatus, deletedAt: null },
        {
          $set: {
            title: input.title,
            authorName: input.authorName,
            publisherName: input.publisherName,
            shortDescription: input.shortDescription,
            detailedDescriptionHtml: input.detailedDescriptionHtml,
            bodyHtml: input.bodyHtml,
            previewHtml: input.previewHtml,
            coverImageUrl: input.coverImageUrl,
            categoryId: input.categoryId,
            subjectId: input.subjectId,
            language: input.language,
            contentType: input.contentType,
            classLevel: input.classLevel,
            chapter: input.chapter,
            topic: input.topic,
            chapterOrder: input.chapterOrder,
            durationSeconds: input.durationSeconds,
            studyLabel: input.studyLabel,
            isFree: input.isFree,
            pricePaise: input.isFree ? 0 : inrToPaise(input.priceInr),
            visibility: input.visibility,
            allowDownload: input.allowDownload,
            allowComments: input.allowComments,
            allowReviews: input.allowReviews,
            wizardStep: input.wizardStep,
            wizardMeta: input.wizardMeta,
            clientPublishKey: input.clientPublishKey,
            ownershipConfirmed: input.ownershipConfirmed,
            status: input.status,
            rejectionReason: input.rejectionReason,
            publishedAt: input.publishedAt,
            readingTimeMins: input.readingTimeMins,
            updatedAt: now,
          },
        },
        { session, returnDocument: 'after' }
      );

      if (!updated) {
        throw createContentHttpError(
          'Content was modified concurrently. Please refresh and try again.',
          409
        );
      }

      if (input.tags !== undefined) {
        await tagsCol.deleteMany({ contentId: safeId }, { session });
        const uniqueTags = Array.from(
          new Set(input.tags.map((t) => t.toLowerCase().slice(0, 40)).filter(Boolean))
        ).slice(0, 15);
        for (const tag of uniqueTags) {
          const tagId = await getNextSequenceId(MONGO_COLLECTIONS.contentTags, { db, session });
          await tagsCol.insertOne({ id: tagId, contentId: safeId, tag }, { session });
        }
      }

      if (input.externalVideoUpdate?.provided) {
        const { normalizedUrl, videoTitle, existingFileIds } = input.externalVideoUpdate;
        if (normalizedUrl) {
          if (existingFileIds.length > 0) {
            await filesCol.updateOne(
              { id: existingFileIds[0] },
              {
                $set: {
                  externalVideoUrl: normalizedUrl,
                  originalName: videoTitle,
                  scanStatus: 'clean',
                },
              },
              { session }
            );
          } else {
            const fileId = await getNextSequenceId(MONGO_COLLECTIONS.contentFiles, { db, session });
            await filesCol.insertOne(
              {
                id: fileId,
                contentId: safeId,
                fileType: 'video',
                originalName: videoTitle,
                storagePath: 'external',
                storageProvider: 'external',
                storageKey: null,
                thumbPath: null,
                sha256Hash: null,
                mimeType: 'video/external',
                sizeBytes: 0,
                isPreview: false,
                externalVideoUrl: normalizedUrl,
                scanStatus: 'clean',
                scanDetails: 'Verified external video embed URL',
                createdAt: now,
              },
              { session }
            );
          }
        } else if (existingFileIds.length > 0) {
          await filesCol.deleteMany({ id: { $in: existingFileIds } }, { session });
        }
      }

      if (input.writeCopyrightDeclarations) {
        const { map } = buildCopyrightDeclarationMap(
          input.copyrightDeclarationsRaw,
          input.ownershipConfirmed
        );
        await upsertCopyrightDeclarationsInSession(db, session, safeId, input.creatorId, map);
      }

      if (input.status === 'pending' && input.previousStatus !== 'pending') {
        await notifyAdminsInSession(db, session, {
          type: 'content_submission',
          title: input.isResubmission
            ? 'Resubmitted content awaiting approval'
            : 'Updated content awaiting approval',
          message: `${input.actorName} ${input.isResubmission ? 'resubmitted' : 'updated'} "${input.title}" (${input.contentType}) for review.`,
          link: '#/admin/approvals',
        });
      }

      const mapped = mapContentDocToRecord(updated);
      await writeHistoryInSession(db, session, {
        creatorId: input.creatorId,
        contentId: safeId,
        action: input.historyAction,
        contentTitle: mapped.title,
        contentType: mapped.contentType,
        authorName: mapped.authorName,
        details: {
          slug: mapped.slug,
          previousStatus: input.previousStatus,
          newStatus: mapped.status,
          status: mapped.status,
          visibility: mapped.visibility,
          previousFeedback: input.isResubmission ? input.previousRejectionReason || null : undefined,
          publisherName: mapped.publisherName,
          isFree: mapped.isFree,
          priceInr: mapped.priceInr,
        },
      });

      return mapped;
    },
    { client: deps.client }
  );
}

export async function publishOrSubmitContentMongo(
  params: {
    contentId: number;
    actorId: number;
    actorName: string;
    actorRole: string;
    expectedStatus: ContentStatus;
    nextStatus: 'approved' | 'pending';
    visibility: ContentVisibility;
    allowDownload: boolean;
    allowComments: boolean;
    allowReviews: boolean;
    clientPublishKey: string | null;
    copyrightDeclarationsRaw?: unknown;
    ownershipConfirmed: boolean;
    publishedAt: Date | null;
  },
  deps: ContentRepoDeps = {}
): Promise<{ content: ContentRecord; idempotentReplay: boolean }> {
  const safeId = assertPositiveIntId(params.contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const now = new Date();
      const current = await contentsCol.findOne({ id: safeId }, { session });
      if (!current) {
        throw createContentHttpError('Content not found.', 404);
      }

      const { map } = buildCopyrightDeclarationMap(
        params.copyrightDeclarationsRaw,
        params.ownershipConfirmed
      );
      await upsertCopyrightDeclarationsInSession(db, session, safeId, current.creatorId, map);

      const updated = await contentsCol.findOneAndUpdate(
        { id: safeId, status: params.expectedStatus, deletedAt: null },
        {
          $set: {
            status: params.nextStatus,
            ownershipConfirmed: true,
            visibility: params.visibility,
            allowDownload: params.allowDownload,
            allowComments: params.allowComments,
            allowReviews: params.allowReviews,
            rejectionReason:
              params.nextStatus === 'pending' && params.expectedStatus !== 'draft'
                ? null
                : current.rejectionReason,
            clientPublishKey: params.clientPublishKey || current.clientPublishKey,
            publishedAt: params.publishedAt,
            updatedAt: now,
          },
        },
        { session, returnDocument: 'after' }
      );

      if (!updated) {
        const latest = await contentsCol.findOne({ id: safeId }, { session });
        return {
          content: mapContentDocToRecord(latest || current),
          idempotentReplay: true,
        };
      }

      if (params.nextStatus === 'pending') {
        await notifyAdminsInSession(db, session, {
          type: 'content_submission',
          title: 'New content awaiting approval',
          message: `${params.actorName} submitted "${updated.title}" (${updated.contentType}) for review.`,
          link: '#/admin/approvals',
        });
      }

      const isResubmission =
        params.nextStatus === 'pending' &&
        (params.expectedStatus === 'changes_requested' || params.expectedStatus === 'rejected');

      await writeHistoryInSession(db, session, {
        creatorId: updated.creatorId,
        contentId: safeId,
        action:
          params.nextStatus === 'approved'
            ? 'published'
            : isResubmission
            ? 'resubmitted'
            : 'submitted_for_review',
        contentTitle: updated.title,
        contentType: updated.contentType,
        authorName: updated.authorName,
        details: {
          slug: updated.slug,
          previousStatus: params.expectedStatus,
          newStatus: params.nextStatus,
          visibility: params.visibility,
        },
      });

      return { content: mapContentDocToRecord(updated), idempotentReplay: false };
    },
    { client: deps.client }
  );
}

export async function moveContentToDraftMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const updated = await col.findOneAndUpdate(
        { id: safeId, status: 'approved', deletedAt: null },
        { $set: { status: 'draft', updatedAt: new Date() } },
        { session, returnDocument: 'after' }
      );
      if (!updated) {
        const existing = await col.findOne({ id: safeId }, { session });
        if (!existing) throw createContentHttpError('Content not found.', 404);
        if (existing.deletedAt) {
          throw createContentHttpError(
            'Deleted content cannot be moved to Draft directly. Recover it first.',
            400
          );
        }
        throw createContentHttpError('Only published content can be moved to Draft.', 400);
      }

      const mapped = mapContentDocToRecord(updated);
      await writeHistoryInSession(db, session, {
        creatorId: updated.creatorId,
        contentId: safeId,
        action: 'moved_to_draft',
        contentTitle: mapped.title,
        contentType: mapped.contentType,
        authorName: mapped.authorName,
        details: {
          slug: mapped.slug,
          previousStatus: 'approved',
          newStatus: 'draft',
          viewsCount: mapped.viewsCount,
          downloadsCount: mapped.downloadsCount,
          purchasesCount: mapped.purchasesCount,
        },
      });

      return mapped;
    },
    { client: deps.client }
  );
}

export async function updateContentSettingsMongo(
  contentId: number,
  patch: {
    visibility: ContentVisibility;
    allowDownload: boolean;
    allowComments: boolean;
    allowReviews: boolean;
  },
  deps: ContentRepoDeps = {}
): Promise<ContentRecord | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const updated = await col.findOneAndUpdate(
    { id: safeId },
    {
      $set: {
        visibility: patch.visibility,
        allowDownload: patch.allowDownload,
        allowComments: patch.allowComments,
        allowReviews: patch.allowReviews,
        updatedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  );
  return updated ? mapContentDocToRecord(updated) : null;
}

export async function updateContentCoverUrlMongo(
  contentId: number,
  coverImageUrl: string | null,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const updated = await col.findOneAndUpdate(
    { id: safeId },
    { $set: { coverImageUrl, updatedAt: new Date() } },
    { returnDocument: 'after' }
  );
  return updated ? mapContentDocToRecord(updated) : null;
}

export async function duplicateContentMongo(
  params: {
    sourceContentId: number;
    copyTitle: string;
    copySlug: string;
    clonedFiles: Array<{
      oldFileId: number;
      fileType: string;
      originalName: string;
      storagePath: string;
      storageProvider: string;
      storageKey: string | null;
      sha256Hash: string | null;
      mimeType: string;
      sizeBytes: number;
      isPreview: boolean;
      externalVideoUrl: string | null;
    }>;
  },
  deps: ContentRepoDeps = {}
): Promise<{
  content: ContentRecord;
  fileMappings: Array<{ oldFileId: number; newFileId: number; storagePath: string; mimeType: string; storageProvider: string }>;
}> {
  const safeSourceId = assertPositiveIntId(params.sourceContentId, 'sourceContentId');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, db);
      const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);

      const source = await contentsCol.findOne({ id: safeSourceId }, { session });
      if (!source) throw createContentHttpError('Content not found.', 404);
      if (source.deletedAt) {
        throw createContentHttpError(
          'Recover deleted content from the Recovery Bin before duplicating.',
          400
        );
      }

      const sourceTags = await tagsCol.find({ contentId: safeSourceId }, { session }).toArray();
      const now = new Date();
      const newContentId = await getNextSequenceId(MONGO_COLLECTIONS.contents, { db, session });

      const clonedDoc: ContentDoc = {
        id: newContentId,
        creatorId: source.creatorId,
        title: params.copyTitle,
        slug: params.copySlug,
        authorName: source.authorName,
        publisherName: source.publisherName,
        shortDescription: source.shortDescription,
        detailedDescriptionHtml: source.detailedDescriptionHtml ?? null,
        bodyHtml: source.bodyHtml,
        previewHtml: source.previewHtml,
        coverImageUrl: source.coverImageUrl,
        categoryId: source.categoryId,
        subjectId: source.subjectId,
        language: source.language,
        contentType: source.contentType,
        classLevel: source.classLevel,
        chapter: source.chapter,
        topic: source.topic,
        chapterOrder: source.chapterOrder,
        durationSeconds: source.durationSeconds,
        studyLabel: source.studyLabel,
        pricePaise: source.pricePaise,
        isFree: source.isFree,
        customCommissionRateBps: source.customCommissionRateBps,
        visibility: source.visibility,
        allowDownload: source.allowDownload,
        allowComments: source.allowComments,
        allowReviews: source.allowReviews,
        wizardStep: 1,
        wizardMeta: null,
        clientPublishKey: null,
        status: 'draft',
        previousStatus: null,
        deletedAt: null,
        deletedBy: null,
        purgeAfter: null,
        rejectionReason: null,
        isFeatured: false,
        ownershipConfirmed: source.ownershipConfirmed,
        viewsCount: 0,
        downloadsCount: 0,
        likesCount: 0,
        purchasesCount: 0,
        avgRatingHundredths: 0,
        reviewsCount: 0,
        readingTimeMins: source.readingTimeMins,
        publishedAt: null,
        createdAt: now,
        updatedAt: now,
      };

      await contentsCol.insertOne(clonedDoc, { session });

      for (const t of sourceTags) {
        const tagId = await getNextSequenceId(MONGO_COLLECTIONS.contentTags, { db, session });
        await tagsCol.insertOne({ id: tagId, contentId: newContentId, tag: t.tag }, { session });
      }

      const oldToNewFileId = new Map<number, number>();
      const fileMappings: Array<{
        oldFileId: number;
        newFileId: number;
        storagePath: string;
        mimeType: string;
        storageProvider: string;
      }> = [];

      for (const f of params.clonedFiles) {
        const newFileId = await getNextSequenceId(MONGO_COLLECTIONS.contentFiles, { db, session });
        await filesCol.insertOne(
          {
            id: newFileId,
            contentId: newContentId,
            fileType: f.fileType,
            originalName: f.originalName,
            storagePath: f.storagePath,
            storageProvider: f.storageProvider,
            storageKey: f.storageKey,
            thumbPath: null,
            sha256Hash: f.sha256Hash,
            mimeType: f.mimeType,
            sizeBytes: f.sizeBytes,
            isPreview: f.isPreview,
            externalVideoUrl: f.externalVideoUrl,
            scanStatus: 'clean',
            scanDetails: null,
            createdAt: now,
          },
          { session }
        );
        oldToNewFileId.set(f.oldFileId, newFileId);
        fileMappings.push({
          oldFileId: f.oldFileId,
          newFileId,
          storagePath: f.storagePath,
          mimeType: f.mimeType,
          storageProvider: f.storageProvider,
        });
      }

      const coverMatch = source.coverImageUrl?.match(/^\/api\/catalog\/files\/(\d+)/);
      if (coverMatch) {
        const oldCoverFileId = Number(coverMatch[1]);
        const newCoverFileId = oldToNewFileId.get(oldCoverFileId);
        const remappedCoverUrl = newCoverFileId ? `/api/catalog/files/${newCoverFileId}` : null;
        await contentsCol.updateOne(
          { id: newContentId },
          { $set: { coverImageUrl: remappedCoverUrl } },
          { session }
        );
        clonedDoc.coverImageUrl = remappedCoverUrl;
      }

      const mapped = mapContentDocToRecord(clonedDoc);
      await writeHistoryInSession(db, session, {
        creatorId: source.creatorId,
        contentId: newContentId,
        action: 'duplicated',
        contentTitle: mapped.title,
        contentType: mapped.contentType,
        authorName: mapped.authorName,
        details: {
          sourceContentId: source.id,
          sourceTitle: source.title,
          slug: mapped.slug,
          status: mapped.status,
        },
      });

      return { content: mapped, fileMappings };
    },
    { client: deps.client }
  );
}

export async function softDeleteContentMongo(
  params: { contentId: number; deletedBy: number; retentionMs: number; retentionDays: number },
  deps: ContentRepoDeps = {}
): Promise<{ alreadyDeleted: boolean; deletedAt: Date; purgeAfter: Date | null }> {
  const safeId = assertPositiveIntId(params.contentId, 'contentId');
  const safeDeletedBy = assertPositiveIntId(params.deletedBy, 'deletedBy');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const existing = await col.findOne({ id: safeId }, { session });
      if (!existing) throw createContentHttpError('Content not found.', 404);
      if (existing.deletedAt) {
        return {
          alreadyDeleted: true,
          deletedAt: existing.deletedAt,
          purgeAfter: existing.purgeAfter ?? null,
        };
      }

      const now = new Date();
      const purgeAfter = new Date(now.getTime() + params.retentionMs);

      await col.updateOne(
        { id: safeId },
        {
          $set: {
            previousStatus: existing.status,
            status: 'deleted',
            deletedAt: now,
            deletedBy: safeDeletedBy,
            purgeAfter,
            updatedAt: now,
          },
        },
        { session }
      );

      await writeHistoryInSession(db, session, {
        creatorId: existing.creatorId,
        contentId: safeId,
        action: 'deleted',
        contentTitle: existing.title,
        contentType: existing.contentType,
        authorName: existing.authorName,
        details: {
          slug: existing.slug,
          publisherName: existing.publisherName,
          previousStatus: existing.status,
          priceInr: paiseToInrString(Number(existing.pricePaise ?? 0)),
          isFree: existing.isFree,
          viewsCount: existing.viewsCount,
          purchasesCount: existing.purchasesCount,
          deletedAt: now.toISOString(),
          purgeAfter: purgeAfter.toISOString(),
          retentionDays: params.retentionDays,
        },
      });

      return { alreadyDeleted: false, deletedAt: now, purgeAfter };
    },
    { client: deps.client }
  );
}

export async function recoverContentMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<{ content: ContentRecord; restoredStatus: ContentStatus }> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const existing = await col.findOne({ id: safeId }, { session });
      if (!existing) {
        throw createContentHttpError('Content not found or already permanently purged.', 404);
      }
      if (!existing.deletedAt) {
        throw createContentHttpError('This content is already active.', 400);
      }
      if (existing.purgeAfter && new Date(existing.purgeAfter).getTime() <= Date.now()) {
        throw createContentHttpError(
          'The 15-day recovery period for this content has expired.',
          410
        );
      }

      const restoredStatus = (
        existing.previousStatus && existing.previousStatus !== 'deleted'
          ? existing.previousStatus
          : 'draft'
      ) as ContentStatus;

      const updated = await col.findOneAndUpdate(
        { id: safeId },
        {
          $set: {
            status: restoredStatus,
            previousStatus: null,
            deletedAt: null,
            deletedBy: null,
            purgeAfter: null,
            updatedAt: new Date(),
          },
        },
        { session, returnDocument: 'after' }
      );

      const mapped = mapContentDocToRecord(updated!);
      await writeHistoryInSession(db, session, {
        creatorId: existing.creatorId,
        contentId: safeId,
        action: 'recovered',
        contentTitle: existing.title,
        contentType: existing.contentType,
        authorName: existing.authorName,
        details: {
          slug: existing.slug,
          restoredStatus,
          originallyDeletedAt: existing.deletedAt,
          recoveredAt: new Date().toISOString(),
        },
      });

      return { content: mapped, restoredStatus };
    },
    { client: deps.client }
  );
}

/**
 * Read-only financial protection guard against MongoDB financial collections.
 * Does NOT migrate or mutate payments/purchases/commission_records (STEP 4).
 */
export async function checkContentFinancialProtectionMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<boolean> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const purchasesCol = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, deps.db);
  const commissionsCol = getMongoCollection<CommissionRecordDoc>(
    MONGO_COLLECTIONS.commissionRecords,
    deps.db
  );
  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, deps.db);

  const [pRow, cRow, payRow] = await Promise.all([
    purchasesCol.findOne({ contentId: safeId }, { projection: { _id: 0, id: 1 } }),
    commissionsCol.findOne({ contentId: safeId }, { projection: { _id: 0, id: 1 } }),
    paymentsCol.findOne({ contentId: safeId, status: 'captured' }, { projection: { _id: 0, id: 1 } }),
  ]);

  return Boolean(pRow || cRow || payRow);
}

export async function findExpiredDeletedContentsMongo(
  now: Date,
  deps: ContentRepoDeps = {}
): Promise<ContentRecord[]> {
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const docs = await col
    .find({
      deletedAt: { $ne: null },
      purgeAfter: { $lte: now },
    })
    .toArray();
  return docs.map(mapContentDocToRecord);
}

export async function permanentlyDeleteContentMongo(
  params: {
    contentId: number;
    historyAction: 'permanently_deleted' | 'auto_purged';
    historyDetails: Record<string, unknown>;
  },
  deps: ContentRepoDeps = {}
): Promise<void> {
  const safeId = assertPositiveIntId(params.contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());

  const hasFinancialRecords = await checkContentFinancialProtectionMongo(safeId, { db });
  if (hasFinancialRecords) {
    throw createContentHttpError(
      'This publication has verified student purchases or financial earnings records and cannot be permanently erased.',
      409
    );
  }

  await withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const existing = await col.findOne({ id: safeId }, { session });
      if (!existing) throw createContentHttpError('Content not found.', 404);

      await writeHistoryInSession(db, session, {
        creatorId: existing.creatorId,
        contentId: null,
        action: params.historyAction,
        contentTitle: existing.title,
        contentType: existing.contentType,
        authorName: existing.authorName,
        details: params.historyDetails,
      });

      await applyContentDeleteCascades(safeId, { db, session });
      await col.deleteOne({ id: safeId }, { session });
    },
    { client: deps.client }
  );
}

// ===== Content Files & Links =====

export async function getContentFileByIdMongo(
  fileId: number,
  deps: ContentRepoDeps = {}
): Promise<ContentFileRecord | null> {
  const safeId = assertPositiveIntId(fileId, 'fileId');
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const doc = await col.findOne({ id: safeId });
  return doc ? mapContentFileDocToRecord(doc) : null;
}

export async function listContentFilesMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<ContentFileRecord[]> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const docs = await col.find({ contentId: safeId }).sort({ id: 1 }).toArray();
  return docs.map(mapContentFileDocToRecord);
}

export async function findContentFileBySha256Mongo(
  contentId: number,
  sha256Hash: string,
  deps: ContentRepoDeps = {}
): Promise<ContentFileRecord | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const safeHash = assertSafeString(sha256Hash, 'sha256Hash').trim().toLowerCase();
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const doc = await col.findOne({ contentId: safeId, sha256Hash: safeHash });
  return doc ? mapContentFileDocToRecord(doc) : null;
}

export async function findContentFileByStorageKeyMongo(
  contentId: number,
  storageKey: string,
  deps: ContentRepoDeps = {}
): Promise<ContentFileRecord | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const safeKey = assertSafeString(storageKey, 'storageKey').trim();
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const doc = await col.findOne({ contentId: safeId, storageKey: safeKey });
  return doc ? mapContentFileDocToRecord(doc) : null;
}

export async function findContentFileByExternalUrlMongo(
  contentId: number,
  externalVideoUrl: string,
  deps: ContentRepoDeps = {}
): Promise<ContentFileRecord | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const safeUrl = assertSafeString(externalVideoUrl, 'externalVideoUrl').trim();
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const doc = await col.findOne({ contentId: safeId, externalVideoUrl: safeUrl });
  return doc ? mapContentFileDocToRecord(doc) : null;
}

export async function insertContentFileMongo(
  input: {
    contentId: number;
    fileType: string;
    originalName: string;
    storagePath: string;
    storageProvider: string;
    storageKey?: string | null;
    sha256Hash?: string | null;
    mimeType: string;
    sizeBytes: number;
    isPreview: boolean;
    externalVideoUrl?: string | null;
    scanStatus?: ContentFileDoc['scanStatus'];
    scanDetails?: string | null;
  },
  deps: ContentRepoDeps = {}
): Promise<ContentFileRecord> {
  const safeContentId = assertPositiveIntId(input.contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.contentFiles, { db });

  const doc: ContentFileDoc = {
    id,
    contentId: safeContentId,
    fileType: input.fileType,
    originalName: input.originalName,
    storagePath: input.storagePath,
    storageProvider: input.storageProvider,
    storageKey: input.storageKey ?? null,
    thumbPath: null,
    sha256Hash: input.sha256Hash ?? null,
    mimeType: input.mimeType,
    sizeBytes: Math.max(0, Math.round(input.sizeBytes)),
    isPreview: Boolean(input.isPreview),
    externalVideoUrl: input.externalVideoUrl ?? null,
    scanStatus: input.scanStatus ?? 'clean',
    scanDetails: input.scanDetails ?? null,
    createdAt: new Date(),
  };

  await col.insertOne(doc);
  return mapContentFileDocToRecord(doc);
}

export async function countOtherContentFileS3RefsMongo(
  storageKey: string,
  exclude: { excludeFileId?: number; excludeContentId?: number },
  deps: ContentRepoDeps = {}
): Promise<number> {
  const safeKey = assertSafeString(storageKey, 'storageKey').trim();
  const filter: Document = { storageProvider: 's3', storageKey: safeKey };
  if (exclude.excludeFileId !== undefined) {
    filter.id = { $ne: assertPositiveIntId(exclude.excludeFileId, 'excludeFileId') };
  }
  if (exclude.excludeContentId !== undefined) {
    filter.contentId = { $ne: assertPositiveIntId(exclude.excludeContentId, 'excludeContentId') };
  }
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  return col.countDocuments(filter);
}

export async function countOtherContentFileLocalRefsMongo(
  storagePath: string,
  exclude: { excludeFileId?: number; excludeContentId?: number },
  deps: ContentRepoDeps = {}
): Promise<number> {
  const safePath = assertSafeString(storagePath, 'storagePath').trim();
  const filter: Document = { storageProvider: 'local', storagePath: safePath };
  if (exclude.excludeFileId !== undefined) {
    filter.id = { $ne: assertPositiveIntId(exclude.excludeFileId, 'excludeFileId') };
  }
  if (exclude.excludeContentId !== undefined) {
    filter.contentId = { $ne: assertPositiveIntId(exclude.excludeContentId, 'excludeContentId') };
  }
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  return col.countDocuments(filter);
}

export async function deleteContentFileRecordMongo(
  fileId: number,
  deps: ContentRepoDeps = {}
): Promise<boolean> {
  const safeId = assertPositiveIntId(fileId, 'fileId');
  const db = deps.db ?? (await getMongoDb());
  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, db);
      await applyContentFileDeleteCascades(safeId, { db, session });
      const res = await col.deleteOne({ id: safeId }, { session });
      return (res.deletedCount ?? 0) > 0;
    },
    { client: deps.client }
  );
}

/**
 * Updates only the generated thumbnail path metadata for a content_files document.
 * Preserves storageProvider, storageKey, sha256Hash, and underlying binary storage.
 */
export async function updateContentFileThumbPathMongo(
  fileId: number,
  thumbPath: string,
  deps: ContentRepoDeps = {}
): Promise<boolean> {
  const safeId = assertPositiveIntId(fileId, 'fileId');
  const safeThumb = assertSafeString(thumbPath, 'thumbPath').trim();
  const col = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);
  const res = await col.updateOne({ id: safeId }, { $set: { thumbPath: safeThumb } });
  return (res.matchedCount ?? 0) > 0;
}

// ===== Public Content Detail & Cover Meta (for catalog.ts) =====

export async function getContentCoverMetaMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<{
  id: number;
  creatorId: number;
  status: ContentStatus;
  visibility: ContentVisibility;
  deletedAt: Date | null;
  coverImageUrl: string | null;
} | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const doc = await col.findOne(
    { id: safeId },
    {
      projection: {
        _id: 0,
        id: 1,
        creatorId: 1,
        status: 1,
        visibility: 1,
        deletedAt: 1,
        coverImageUrl: 1,
      },
    }
  );
  if (!doc) return null;
  return {
    id: doc.id,
    creatorId: doc.creatorId,
    status: doc.status,
    visibility: doc.visibility,
    deletedAt: doc.deletedAt ?? null,
    coverImageUrl: doc.coverImageUrl ?? null,
  };
}

export async function getPublicContentDetailMetaMongo(
  slugOrId: string | number,
  deps: ContentRepoDeps = {}
): Promise<{
  content: Omit<ContentRecord, 'bodyHtml' | 'detailedDescriptionHtml' | 'previewHtml'> & {
    bodyHtml: string | null;
    detailedDescriptionHtml: string | null;
  };
  categoryName: string | null;
  categorySlug: string | null;
  subjectName: string | null;
  creatorName: string;
  creatorBio: string | null;
  creatorAvatar: string | null;
  creatorProfile: {
    displayName: string | null;
    tagline: string | null;
    expertise: string | null;
    verified: boolean;
    followerCount: number;
    totalSales: number;
  };
  tags: Array<{ tag: string }>;
  fileRows: Array<{
    id: number;
    fileType: string;
    originalName: string;
    mimeType: string;
    sizeBytes: number;
    isPreview: boolean;
    externalVideoUrl: string | null;
  }>;
  related: Array<{
    id: number;
    title: string;
    slug: string;
    authorName: string | null;
    publisherName: string | null;
    coverImageUrl: string | null;
    contentType: string;
    priceInr: string;
    isFree: boolean;
    viewsCount: number;
    likesCount: number;
    avgRating: string;
    publishedAt: Date | null;
    createdAt: Date;
    creatorName: string;
  }>;
} | null> {
  const isNumeric = typeof slugOrId === 'number' || /^\d+$/.test(assertSafeString(slugOrId, 'slugOrId').trim());
  const filter: Document = isNumeric
    ? { id: assertPositiveIntId(slugOrId, 'id') }
    : { slug: assertSafeString(slugOrId, 'slug').trim() };

  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, deps.db);
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, deps.db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, deps.db);
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, deps.db);
  const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, deps.db);
  const filesCol = getMongoCollection<ContentFileDoc>(MONGO_COLLECTIONS.contentFiles, deps.db);

  const doc = await contentsCol.findOne(filter);
  if (!doc) return null;

  const relatedFilter: Document = {
    status: 'approved',
    deletedAt: null,
    visibility: 'public',
    id: { $ne: doc.id },
  };
  if (doc.categoryId) relatedFilter.categoryId = doc.categoryId;

  const [creatorUser, categoryDoc, subjectDoc, creatorProfileDoc, tagDocs, fileDocs, relatedDocs] =
    await Promise.all([
      usersCol.findOne(
        { id: doc.creatorId },
        { projection: { _id: 0, id: 1, name: 1, bio: 1, avatarUrl: 1 } }
      ),
      doc.categoryId
        ? categoriesCol.findOne(
            { id: doc.categoryId },
            { projection: { _id: 0, name: 1, slug: 1 } }
          )
        : Promise.resolve(null),
      doc.subjectId
        ? subjectsCol.findOne({ id: doc.subjectId }, { projection: { _id: 0, name: 1 } })
        : Promise.resolve(null),
      creatorProfilesCol.findOne(
        { userId: doc.creatorId },
        {
          projection: {
            _id: 0,
            displayName: 1,
            tagline: 1,
            expertise: 1,
            verified: 1,
            followerCount: 1,
            totalSales: 1,
          },
        }
      ),
      tagsCol.find({ contentId: doc.id }, { projection: { _id: 0, tag: 1 } }).toArray(),
      filesCol
        .find(
          { contentId: doc.id },
          {
            projection: {
              _id: 0,
              id: 1,
              fileType: 1,
              originalName: 1,
              mimeType: 1,
              sizeBytes: 1,
              isPreview: 1,
              externalVideoUrl: 1,
            },
          }
        )
        .sort({ id: 1 })
        .toArray(),
      contentsCol
        .find(relatedFilter, {
          projection: {
            _id: 0,
            id: 1,
            creatorId: 1,
            title: 1,
            slug: 1,
            authorName: 1,
            publisherName: 1,
            coverImageUrl: 1,
            contentType: 1,
            pricePaise: 1,
            isFree: 1,
            viewsCount: 1,
            likesCount: 1,
            avgRatingHundredths: 1,
            publishedAt: 1,
            createdAt: 1,
          },
        })
        .sort({ viewsCount: -1, id: -1 })
        .limit(4)
        .toArray(),
    ]);

  if (!creatorUser) return null;

  const relatedCreatorIds = Array.from(new Set(relatedDocs.map((r) => r.creatorId)));
  const relatedUsers =
    relatedCreatorIds.length > 0
      ? await usersCol
          .find(
            { id: { $in: relatedCreatorIds } },
            { projection: { _id: 0, id: 1, name: 1 } }
          )
          .toArray()
      : [];
  const relatedUserNameById = new Map(relatedUsers.map((u) => [u.id, u.name]));

  const mapped = mapContentDocToRecord(doc);

  return {
    content: mapped,
    categoryName: categoryDoc?.name ?? null,
    categorySlug: categoryDoc?.slug ?? null,
    subjectName: subjectDoc?.name ?? null,
    creatorName: creatorUser.name,
    creatorBio: creatorUser.bio ?? null,
    creatorAvatar: creatorUser.avatarUrl ?? null,
    creatorProfile: {
      displayName: creatorProfileDoc?.displayName ?? null,
      tagline: creatorProfileDoc?.tagline ?? null,
      expertise: creatorProfileDoc?.expertise ?? null,
      verified: Boolean(creatorProfileDoc?.verified),
      followerCount: Number(creatorProfileDoc?.followerCount ?? 0),
      totalSales: Number(creatorProfileDoc?.totalSales ?? 0),
    },
    tags: tagDocs.map((t) => ({ tag: t.tag })),
    fileRows: fileDocs.map((f) => ({
      id: f.id,
      fileType: f.fileType,
      originalName: f.originalName,
      mimeType: f.mimeType,
      sizeBytes: Number(f.sizeBytes ?? 0),
      isPreview: Boolean(f.isPreview),
      externalVideoUrl: f.externalVideoUrl ?? null,
    })),
    related: relatedDocs.map((r) => ({
      id: r.id,
      title: r.title,
      slug: r.slug,
      authorName: r.authorName ?? null,
      publisherName: r.publisherName ?? null,
      coverImageUrl: r.coverImageUrl ?? null,
      contentType: r.contentType,
      priceInr: paiseToInrString(Number(r.pricePaise ?? 0)),
      isFree: Boolean(r.isFree),
      viewsCount: Number(r.viewsCount ?? 0),
      likesCount: Number(r.likesCount ?? 0),
      avgRating: hundredthsToRatingString(r.avgRatingHundredths),
      publishedAt: r.publishedAt ?? null,
      createdAt: r.createdAt,
      creatorName: (r.authorName || '').trim() || relatedUserNameById.get(r.creatorId) || '',
    })),
  };
}

// ===== Admin Content Moderation (for admin.ts) =====

export async function listAdminContentsMongo(
  statusFilter: string,
  deps: ContentRepoDeps = {}
): Promise<Document[]> {
  const safeFilter = assertSafeString(statusFilter || '', 'status').trim();
  const match: Document = safeFilter ? { status: safeFilter } : { deletedAt: null };
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const rows = await contentsCol
    .aggregate<Document>([
      { $match: match },
      { $sort: { createdAt: -1, id: -1 } },
      {
        $lookup: {
          from: MONGO_COLLECTIONS.users,
          localField: 'creatorId',
          foreignField: 'id',
          as: '_creator',
        },
      },
      { $unwind: '$_creator' },
      {
        $lookup: {
          from: MONGO_COLLECTIONS.categories,
          localField: 'categoryId',
          foreignField: 'id',
          as: '_category',
        },
      },
      {
        $project: {
          _id: 0,
          id: 1,
          title: 1,
          slug: 1,
          shortDescription: 1,
          contentType: 1,
          language: 1,
          pricePaise: 1,
          isFree: 1,
          visibility: 1,
          allowDownload: 1,
          allowComments: 1,
          allowReviews: 1,
          ownershipConfirmed: 1,
          status: 1,
          rejectionReason: 1,
          isFeatured: 1,
          customCommissionRateBps: 1,
          viewsCount: 1,
          purchasesCount: 1,
          authorName: 1,
          publisherName: 1,
          deletedAt: 1,
          purgeAfter: 1,
          createdAt: 1,
          publishedAt: 1,
          categoryName: { $arrayElemAt: ['$_category.name', 0] },
          creatorId: '$_creator.id',
          accountName: '$_creator.name',
          creatorEmail: '$_creator.email',
        },
      },
    ])
    .toArray();

  return rows.map((r) => ({
    id: Number(r.id),
    title: r.title,
    slug: r.slug,
    shortDescription: r.shortDescription,
    contentType: r.contentType,
    language: r.language,
    priceInr: paiseToInrString(Number(r.pricePaise ?? 0)),
    isFree: Boolean(r.isFree),
    visibility: r.visibility,
    allowDownload: r.allowDownload !== false,
    allowComments: r.allowComments !== false,
    allowReviews: r.allowReviews !== false,
    ownershipConfirmed: Boolean(r.ownershipConfirmed),
    status: r.status,
    rejectionReason: r.rejectionReason ?? null,
    isFeatured: Boolean(r.isFeatured),
    customCommissionRate: bpsToRateString(r.customCommissionRateBps),
    viewsCount: Number(r.viewsCount ?? 0),
    purchasesCount: Number(r.purchasesCount ?? 0),
    authorName: r.authorName ?? null,
    publisherName: r.publisherName ?? null,
    deletedAt: r.deletedAt ?? null,
    purgeAfter: r.purgeAfter ?? null,
    createdAt: r.createdAt,
    publishedAt: r.publishedAt ?? null,
    categoryName: r.categoryName ?? null,
    creatorId: Number(r.creatorId),
    creatorName: (String(r.authorName || '')).trim() || String(r.accountName || ''),
    accountName: r.accountName,
    creatorEmail: r.creatorEmail,
  }));
}

export async function getAdminContentDetailsMongo(
  contentId: number,
  deps: ContentRepoDeps = {}
): Promise<{
  content: ContentRecord;
  files: ContentFileRecord[];
  declarations: CopyrightDeclarationRecord[];
} | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const bundle = await getContentBundleForEditMongo(safeId, deps);
  if (!bundle) return null;
  return {
    content: bundle.content,
    files: bundle.files,
    declarations: bundle.copyrightDeclarations,
  };
}

export async function moderateContentAdminMongo(
  params: {
    contentId: number;
    reviewerId: number;
    status?: ContentStatus;
    feedback?: string;
    correctionInstructions?: string | null;
    isFeatured?: boolean;
    customCommissionRate?: number | null;
    ipAddress?: string | null;
  },
  deps: ContentRepoDeps = {}
): Promise<ContentRecord> {
  const safeId = assertPositiveIntId(params.contentId, 'contentId');
  const safeReviewerId = assertPositiveIntId(params.reviewerId, 'reviewerId');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const existing = await col.findOne({ id: safeId }, { session });
      if (!existing) throw createContentHttpError('Content item not found.', 404);

      const updates: Document = { updatedAt: new Date() };
      const statusAction = params.status;

      if (statusAction) {
        if (!ALLOWED_ADMIN_CONTENT_STATUSES.includes(statusAction)) {
          throw createContentHttpError('Invalid moderation status.', 400);
        }
        updates.status = statusAction;
        if (statusAction === 'approved') {
          updates.publishedAt = existing.publishedAt || new Date();
          updates.rejectionReason = null;
        } else if (statusAction === 'changes_requested') {
          const fb = assertSafeString(params.feedback || '', 'feedback').trim();
          if (fb.length < 5) {
            throw createContentHttpError(
              'Please provide clear feedback/correction instructions (at least 5 characters).',
              400
            );
          }
          updates.rejectionReason = fb;
        } else if (statusAction === 'rejected' || statusAction === 'removed') {
          updates.rejectionReason = (params.feedback || 'Removed by moderator').trim();
        } else if (statusAction === 'pending') {
          updates.rejectionReason = existing.rejectionReason || null;
        }
      }

      if (params.isFeatured !== undefined) {
        updates.isFeatured = Boolean(params.isFeatured);
      }

      if (params.customCommissionRate !== undefined) {
        if (params.customCommissionRate === null) {
          updates.customCommissionRateBps = null;
        } else {
          if (
            Number.isNaN(params.customCommissionRate) ||
            params.customCommissionRate < 5 ||
            params.customCommissionRate > 20
          ) {
            throw createContentHttpError(
              'Content commission rate must be between 5% and 20%.',
              400
            );
          }
          updates.customCommissionRateBps = rateToBps(
            Math.min(20, Math.max(5, params.customCommissionRate))
          );
        }
      }

      const updated = await col.findOneAndUpdate(
        { id: safeId },
        { $set: updates },
        { session, returnDocument: 'after' }
      );
      const mapped = mapContentDocToRecord(updated!);

      const notificationsCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
      const now = new Date();
      if (statusAction === 'approved' && existing.status !== 'approved') {
        const nid = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
        await notificationsCol.insertOne(
          {
            id: nid,
            userId: existing.creatorId,
            type: 'content_approved',
            title: 'Publication approved and live',
            message: `Your work "${existing.title}" has been approved and is now live on ScholarPress.`,
            link: `#/content/${existing.slug}`,
            isRead: false,
            createdAt: now,
          },
          { session }
        );
      } else if (statusAction === 'changes_requested') {
        const nid = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
        await notificationsCol.insertOne(
          {
            id: nid,
            userId: existing.creatorId,
            type: 'content_changes_requested',
            title: 'Changes requested for your submission',
            message: `Moderator feedback on "${existing.title}": ${updates.rejectionReason}`,
            link: `#/creator/pending/${existing.id}`,
            isRead: false,
            createdAt: now,
          },
          { session }
        );
      } else if (statusAction === 'rejected' || statusAction === 'removed') {
        const nid = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
        await notificationsCol.insertOne(
          {
            id: nid,
            userId: existing.creatorId,
            type: 'content_rejected',
            title:
              statusAction === 'rejected'
                ? 'Publication submission declined'
                : 'Publication removed',
            message: `"${existing.title}" was ${statusAction}. Reason: ${updates.rejectionReason}`,
            link: `#/creator/pending/${existing.id}`,
            isRead: false,
            createdAt: now,
          },
          { session }
        );
      }

      if (statusAction) {
        const historyActionMap: Record<string, string> = {
          approved: 'approved',
          rejected: 'rejected',
          changes_requested: 'changes_requested',
          removed: 'removed',
          pending: 'under_review',
          draft: 'moved_to_draft',
        };
        await writeHistoryInSession(db, session, {
          creatorId: existing.creatorId,
          contentId: existing.id,
          action: historyActionMap[statusAction] || statusAction,
          contentTitle: existing.title,
          contentType: existing.contentType,
          authorName: existing.authorName,
          details: {
            slug: existing.slug,
            previousStatus: existing.status,
            newStatus: mapped.status,
            feedback: mapped.rejectionReason || null,
            correctionInstructions: params.correctionInstructions || null,
            reviewerId: safeReviewerId,
            reviewedAt: now.toISOString(),
          },
        });
      }

      const auditCol = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
      const auditId = await getNextSequenceId(MONGO_COLLECTIONS.auditLogs, { db, session });
      await auditCol.insertOne(
        {
          id: auditId,
          actorId: safeReviewerId,
          action: 'moderate_content',
          entityType: 'content',
          entityId: String(safeId),
          details: {
            contentTitle: existing.title,
            contentSlug: existing.slug,
            previousStatus: existing.status,
            status: mapped.status,
            rejectionReason: mapped.rejectionReason,
            isFeatured: mapped.isFeatured,
            customCommissionRate: mapped.customCommissionRate,
          },
          ipAddress: params.ipAddress ?? null,
          createdAt: now,
        },
        { session }
      );

      return mapped;
    },
    { client: deps.client }
  );
}

// ===== Creator Dashboard & Published Listing Helpers =====

export async function listCreatorDashboardContentsMongo(
  creatorId: number,
  deps: ContentRepoDeps = {}
): Promise<{
  items: Array<{
    id: number;
    title: string;
    slug: string;
    authorName: string | null;
    publisherName: string | null;
    shortDescription: string;
    coverImageUrl: string | null;
    contentType: string;
    language: string;
    priceInr: string;
    isFree: boolean;
    visibility: string;
    allowDownload: boolean;
    allowComments: boolean;
    allowReviews: boolean;
    status: string;
    rejectionReason: string | null;
    customCommissionRate: string | null;
    viewsCount: number;
    downloadsCount: number;
    likesCount: number;
    purchasesCount: number;
    avgRating: string;
    reviewsCount: number;
    categoryId: number | null;
    subjectId: number | null;
    categoryName: string | null;
    subjectName: string | null;
    classLevel: string | null;
    chapter: string | null;
    topic: string | null;
    chapterOrder: number | null;
    durationSeconds: number | null;
    studyLabel: string | null;
    publishedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
  }>;
  deletedCount: number;
}> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const db = deps.db ?? (await getMongoDb());
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);

  const [activeDocs, deletedCount] = await Promise.all([
    contentsCol
      .find({ creatorId: safeCreatorId, deletedAt: null })
      .sort({ updatedAt: -1 })
      .toArray(),
    contentsCol.countDocuments({
      creatorId: safeCreatorId,
      deletedAt: { $ne: null },
    }),
  ]);

  const catIds = [...new Set(activeDocs.map((d) => d.categoryId).filter((v): v is number => typeof v === 'number'))];
  const subIds = [...new Set(activeDocs.map((d) => d.subjectId).filter((v): v is number => typeof v === 'number'))];
  const [cats, subs] = await Promise.all([
    catIds.length > 0 ? categoriesCol.find({ id: { $in: catIds } }).toArray() : Promise.resolve([]),
    subIds.length > 0 ? subjectsCol.find({ id: { $in: subIds } }).toArray() : Promise.resolve([]),
  ]);
  const catMap = new Map(cats.map((c) => [c.id, c.name]));
  const subMap = new Map(subs.map((s) => [s.id, s.name]));

  return {
    items: activeDocs.map((doc) => ({
      id: doc.id,
      title: doc.title,
      slug: doc.slug,
      authorName: doc.authorName ?? null,
      publisherName: doc.publisherName ?? null,
      shortDescription: doc.shortDescription ?? '',
      coverImageUrl: doc.coverImageUrl ?? null,
      contentType: doc.contentType,
      language: doc.language || 'English',
      priceInr: paiseToInrString(Number(doc.pricePaise ?? 0)),
      isFree: Boolean(doc.isFree),
      visibility: doc.visibility || 'public',
      allowDownload: doc.allowDownload !== false,
      allowComments: doc.allowComments !== false,
      allowReviews: doc.allowReviews !== false,
      status: doc.status,
      rejectionReason: doc.rejectionReason ?? null,
      customCommissionRate: bpsToRateString(doc.customCommissionRateBps),
      viewsCount: Number(doc.viewsCount ?? 0),
      downloadsCount: Number(doc.downloadsCount ?? 0),
      likesCount: Number(doc.likesCount ?? 0),
      purchasesCount: Number(doc.purchasesCount ?? 0),
      avgRating: hundredthsToRatingString(doc.avgRatingHundredths),
      reviewsCount: Number(doc.reviewsCount ?? 0),
      categoryId: doc.categoryId ?? null,
      subjectId: doc.subjectId ?? null,
      categoryName: doc.categoryId ? catMap.get(doc.categoryId) ?? null : null,
      subjectName: doc.subjectId ? subMap.get(doc.subjectId) ?? null : null,
      classLevel: doc.classLevel ?? null,
      chapter: doc.chapter ?? null,
      topic: doc.topic ?? null,
      chapterOrder: doc.chapterOrder ?? null,
      durationSeconds: doc.durationSeconds ?? null,
      studyLabel: doc.studyLabel ?? null,
      publishedAt: doc.publishedAt ?? null,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    })),
    deletedCount,
  };
}

export async function listCreatorPublishedMongo(
  params: {
    creatorId: number;
    query?: string;
    tier?: 'all' | 'free' | 'paid';
    contentType?: string;
    categoryId?: number | null;
    subjectId?: number | null;
    startUtc?: Date | null;
    sort?: 'latest' | 'oldest' | 'views' | 'downloads' | 'sales' | 'title';
    page: number;
    limit: number;
  },
  deps: ContentRepoDeps = {}
): Promise<{
  items: Array<{
    id: number;
    title: string;
    slug: string;
    shortDescription: string;
    coverImageUrl: string | null;
    contentType: string;
    language: string;
    classLevel: string | null;
    chapter: string | null;
    topic: string | null;
    studyLabel: string | null;
    isFree: boolean;
    priceInr: number;
    status: string;
    viewsCount: number;
    downloadsCount: number;
    likesCount: number;
    purchasesCount: number;
    avgRating: number;
    reviewsCount: number;
    categoryId: number | null;
    subjectId: number | null;
    categoryName: string | null;
    subjectName: string | null;
    publishedAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    tags: string[];
  }>;
  counts: { all: number; free: number; paid: number };
  total: number;
  filtersMeta: {
    contentTypes: string[];
    categories: Array<{ id: number; name: string }>;
    subjects: Array<{ id: number; name: string }>;
  };
}> {
  const safeCreatorId = assertPositiveIntId(params.creatorId, 'creatorId');
  const db = deps.db ?? (await getMongoDb());
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);
  const tagsCol = getMongoCollection<ContentTagDoc>(MONGO_COLLECTIONS.contentTags, db);

  const allApproved = await contentsCol
    .find({ creatorId: safeCreatorId, status: 'approved', deletedAt: null })
    .toArray();

  const allCount = allApproved.length;
  const freeCount = allApproved.filter((d) => Boolean(d.isFree)).length;
  const paidCount = allCount - freeCount;

  const catIds = [...new Set(allApproved.map((d) => d.categoryId).filter((v): v is number => typeof v === 'number'))];
  const subIds = [...new Set(allApproved.map((d) => d.subjectId).filter((v): v is number => typeof v === 'number'))];
  const approvedIds = allApproved.map((d) => d.id);

  const [cats, subs, allTags] = await Promise.all([
    catIds.length > 0 ? categoriesCol.find({ id: { $in: catIds } }).toArray() : Promise.resolve([]),
    subIds.length > 0 ? subjectsCol.find({ id: { $in: subIds } }).toArray() : Promise.resolve([]),
    approvedIds.length > 0 ? tagsCol.find({ contentId: { $in: approvedIds } }).toArray() : Promise.resolve([]),
  ]);

  const catMap = new Map(cats.map((c) => [c.id, c.name]));
  const subMap = new Map(subs.map((s) => [s.id, s.name]));
  const tagsByContent = new Map<number, string[]>();
  for (const t of allTags) {
    const arr = tagsByContent.get(t.contentId) || [];
    arr.push(t.tag);
    tagsByContent.set(t.contentId, arr);
  }

  const qLower = String(params.query || '').trim().toLowerCase();
  const filtered = allApproved.filter((doc) => {
    if (params.tier === 'free' && !doc.isFree) return false;
    if (params.tier === 'paid' && doc.isFree) return false;
    if (params.contentType && params.contentType !== 'all' && doc.contentType !== params.contentType) {
      return false;
    }
    if (params.categoryId && doc.categoryId !== params.categoryId) return false;
    if (params.subjectId && doc.subjectId !== params.subjectId) return false;
    if (params.startUtc) {
      const ts = new Date(doc.publishedAt || doc.createdAt).getTime();
      if (ts < params.startUtc.getTime()) return false;
    }
    if (qLower) {
      const catName = doc.categoryId ? catMap.get(doc.categoryId) || '' : '';
      const subName = doc.subjectId ? subMap.get(doc.subjectId) || '' : '';
      const docTags = tagsByContent.get(doc.id) || [];
      const hit =
        doc.title.toLowerCase().includes(qLower) ||
        (doc.shortDescription || '').toLowerCase().includes(qLower) ||
        catName.toLowerCase().includes(qLower) ||
        subName.toLowerCase().includes(qLower) ||
        (doc.classLevel || '').toLowerCase().includes(qLower) ||
        (doc.topic || '').toLowerCase().includes(qLower) ||
        docTags.some((tag) => tag.toLowerCase().includes(qLower));
      if (!hit) return false;
    }
    return true;
  });

  const sort = params.sort || 'latest';
  filtered.sort((a, b) => {
    if (sort === 'oldest') {
      const diff =
        new Date(a.publishedAt || a.createdAt).getTime() -
        new Date(b.publishedAt || b.createdAt).getTime();
      return diff !== 0 ? diff : a.id - b.id;
    }
    if (sort === 'views') {
      const diff = Number(b.viewsCount || 0) - Number(a.viewsCount || 0);
      return diff !== 0 ? diff : b.id - a.id;
    }
    if (sort === 'downloads') {
      const diff = Number(b.downloadsCount || 0) - Number(a.downloadsCount || 0);
      return diff !== 0 ? diff : b.id - a.id;
    }
    if (sort === 'sales') {
      const pDiff = Number(b.purchasesCount || 0) - Number(a.purchasesCount || 0);
      if (pDiff !== 0) return pDiff;
      const vDiff = Number(b.viewsCount || 0) - Number(a.viewsCount || 0);
      return vDiff !== 0 ? vDiff : b.id - a.id;
    }
    if (sort === 'title') {
      const tDiff = a.title.localeCompare(b.title);
      return tDiff !== 0 ? tDiff : b.id - a.id;
    }
    const diff =
      new Date(b.publishedAt || b.createdAt).getTime() -
      new Date(a.publishedAt || a.createdAt).getTime();
    return diff !== 0 ? diff : b.id - a.id;
  });

  const offset = (params.page - 1) * params.limit;
  const pageDocs = filtered.slice(offset, offset + params.limit);

  return {
    items: pageDocs.map((doc) => ({
      id: doc.id,
      title: doc.title,
      slug: doc.slug,
      shortDescription: doc.shortDescription ?? '',
      coverImageUrl: doc.coverImageUrl ?? null,
      contentType: doc.contentType,
      language: doc.language || 'English',
      classLevel: doc.classLevel ?? null,
      chapter: doc.chapter ?? null,
      topic: doc.topic ?? null,
      studyLabel: doc.studyLabel ?? null,
      isFree: Boolean(doc.isFree),
      priceInr: Number(paiseToInrString(Number(doc.pricePaise ?? 0))),
      status: doc.status,
      viewsCount: Number(doc.viewsCount ?? 0),
      downloadsCount: Number(doc.downloadsCount ?? 0),
      likesCount: Number(doc.likesCount ?? 0),
      purchasesCount: Number(doc.purchasesCount ?? 0),
      avgRating: Number(hundredthsToRatingString(doc.avgRatingHundredths)),
      reviewsCount: Number(doc.reviewsCount ?? 0),
      categoryId: doc.categoryId ?? null,
      subjectId: doc.subjectId ?? null,
      categoryName: doc.categoryId ? catMap.get(doc.categoryId) ?? null : null,
      subjectName: doc.subjectId ? subMap.get(doc.subjectId) ?? null : null,
      publishedAt: doc.publishedAt ?? null,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      tags: tagsByContent.get(doc.id) || [],
    })),
    counts: { all: allCount, free: freeCount, paid: paidCount },
    total: filtered.length,
    filtersMeta: {
      contentTypes: [...new Set(allApproved.map((d) => d.contentType).filter(Boolean))].sort(),
      categories: cats.map((c) => ({ id: c.id, name: c.name })).sort((a, b) => a.name.localeCompare(b.name)),
      subjects: subs.map((s) => ({ id: s.id, name: s.name })).sort((a, b) => a.name.localeCompare(b.name)),
    },
  };
}

// ===== Anti-Spoof Content View Sessions (`content_view_sessions` & `content_view_events`) =====

export async function startContentViewSessionMongo(
  params: {
    contentId: number;
    visitKey: string;
    sessionTokenHash: string;
    userId: number | null;
    visitorHash: string;
    referrerSource: string | null;
    referrerLabel: string | null;
    actorUserId: number | null;
    actorRole: string | null;
  },
  deps: ContentRepoDeps = {}
): Promise<
  | { kind: 'not_found' }
  | { kind: 'auth_required' }
  | { kind: 'already_counted'; activeSeconds: number; viewsCount: number }
  | { kind: 'created'; sessionId: number; viewsCount: number }
> {
  const safeContentId = assertPositiveIntId(params.contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const sessionsCol = getMongoCollection<ContentViewSessionDoc>(
    MONGO_COLLECTIONS.contentViewSessions,
    db
  );

  const contentDoc = await contentsCol.findOne(
    { id: safeContentId },
    {
      projection: {
        id: 1,
        creatorId: 1,
        status: 1,
        deletedAt: 1,
        visibility: 1,
        viewsCount: 1,
      },
    }
  );
  if (!contentDoc || contentDoc.status !== 'approved' || contentDoc.deletedAt) {
    return { kind: 'not_found' };
  }

  const isOwner = params.actorUserId !== null && params.actorUserId === contentDoc.creatorId;
  const isAdmin = params.actorRole === 'admin';
  if (contentDoc.visibility === 'private' && !isOwner && !isAdmin) {
    return { kind: 'not_found' };
  }
  if (contentDoc.visibility === 'members' && params.actorUserId === null && !isOwner && !isAdmin) {
    return { kind: 'auth_required' };
  }

  const existingCounted = await sessionsCol.findOne(
    {
      visitKey: params.visitKey,
      contentId: safeContentId,
      counted: true,
    },
    { projection: { id: 1, activeSeconds: 1 } }
  );
  if (existingCounted) {
    return {
      kind: 'already_counted',
      activeSeconds: Number(existingCounted.activeSeconds || 0),
      viewsCount: Number(contentDoc.viewsCount || 0),
    };
  }

  const now = new Date();
  const id = await getNextSequenceId(MONGO_COLLECTIONS.contentViewSessions, { db });
  await sessionsCol.insertOne({
    id,
    sessionTokenHash: params.sessionTokenHash,
    contentId: safeContentId,
    visitKey: params.visitKey,
    userId: params.userId,
    visitorHash: params.visitorHash,
    referrerSource: params.referrerSource,
    referrerLabel: params.referrerLabel,
    activeSeconds: 0,
    startedAt: now,
    lastPingAt: now,
    counted: false,
    countedAt: null,
  });

  return {
    kind: 'created',
    sessionId: id,
    viewsCount: Number(contentDoc.viewsCount || 0),
  };
}

export async function pingContentViewSessionMongo(
  params: {
    sessionId: number;
    providedTokenHash: string;
    actorUserId: number | null;
    isVisible: boolean;
    isActive: boolean;
    rawDelta: number;
    thresholdSeconds: number;
    now?: Date;
  },
  deps: ContentRepoDeps = {}
): Promise<
  | { kind: 'not_found' }
  | { kind: 'invalid_token' }
  | { kind: 'user_mismatch' }
  | {
      kind: 'ok';
      activeSeconds: number;
      counted: boolean;
      justCounted: boolean;
      alreadyCountedInVisit: boolean;
      viewsCount?: number;
    }
> {
  const safeSessionId = assertPositiveIntId(params.sessionId, 'sessionId');
  const db = deps.db ?? (await getMongoDb());
  const sessionsCol = getMongoCollection<ContentViewSessionDoc>(
    MONGO_COLLECTIONS.contentViewSessions,
    db
  );
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const eventsCol = getMongoCollection<ContentViewEventDoc>(
    MONGO_COLLECTIONS.contentViewEvents,
    db
  );

  const sessionDoc = await sessionsCol.findOne({ id: safeSessionId });
  if (!sessionDoc) return { kind: 'not_found' };

  const expectedHashBuf = Buffer.from(sessionDoc.sessionTokenHash, 'hex');
  const providedHashBuf = Buffer.from(params.providedTokenHash, 'hex');
  if (
    expectedHashBuf.length !== providedHashBuf.length ||
    !crypto.timingSafeEqual(expectedHashBuf, providedHashBuf)
  ) {
    return { kind: 'invalid_token' };
  }

  if (
    sessionDoc.userId !== null &&
    params.actorUserId !== null &&
    sessionDoc.userId !== params.actorUserId
  ) {
    return { kind: 'user_mismatch' };
  }

  if (sessionDoc.counted) {
    const cDoc = await contentsCol.findOne(
      { id: sessionDoc.contentId },
      { projection: { viewsCount: 1 } }
    );
    return {
      kind: 'ok',
      activeSeconds: Number(sessionDoc.activeSeconds || 0),
      counted: true,
      justCounted: false,
      alreadyCountedInVisit: true,
      viewsCount: Number(cDoc?.viewsCount || 0),
    };
  }

  const now = params.now ?? new Date();
  const lastPingMs = new Date(sessionDoc.lastPingAt).getTime();
  const startedMs = new Date(sessionDoc.startedAt).getTime();
  const wallSinceLastSec = Math.max(0, (now.getTime() - lastPingMs) / 1000);
  const totalWallSinceStartSec = Math.max(0, (now.getTime() - startedMs) / 1000);

  let acceptedDelta = 0;
  if (params.isVisible && params.isActive && params.rawDelta > 0) {
    const serverAllowedSinceLast = Math.min(35, Math.floor(wallSinceLastSec) + 1);
    acceptedDelta = Math.min(params.rawDelta, serverAllowedSinceLast);
  }

  const maxPossibleActive = Math.floor(totalWallSinceStartSec);
  const newActiveSeconds = Math.max(
    Number(sessionDoc.activeSeconds || 0),
    Math.min(maxPossibleActive, Number(sessionDoc.activeSeconds || 0) + acceptedDelta)
  );

  const wallToleranceSec = params.thresholdSeconds <= 10 ? 0 : 2;
  const qualifiesForView =
    newActiveSeconds >= params.thresholdSeconds &&
    totalWallSinceStartSec >= Math.max(0, params.thresholdSeconds - wallToleranceSec);

  if (!qualifiesForView) {
    await sessionsCol.updateOne(
      { id: safeSessionId, counted: false },
      { $set: { activeSeconds: newActiveSeconds, lastPingAt: now } }
    );
    return {
      kind: 'ok',
      activeSeconds: newActiveSeconds,
      counted: false,
      justCounted: false,
      alreadyCountedInVisit: false,
    };
  }

  let txOutcome: {
    counted: boolean;
    justCounted: boolean;
    alreadyCountedInVisit: boolean;
    viewsCount: number;
  };
  try {
    txOutcome = await withMongoTransaction(
      async (session) => {
        const alreadyInVisit = await sessionsCol.findOne(
          {
            visitKey: sessionDoc.visitKey,
            contentId: sessionDoc.contentId,
            counted: true,
          },
          { session, projection: { id: 1 } }
        );
        if (alreadyInVisit) {
          await sessionsCol.updateOne(
            { id: safeSessionId },
            { $set: { activeSeconds: newActiveSeconds, lastPingAt: now } },
            { session }
          );
          const cDoc = await contentsCol.findOne(
            { id: sessionDoc.contentId },
            { session, projection: { viewsCount: 1 } }
          );
          return {
            counted: true,
            justCounted: false,
            alreadyCountedInVisit: true,
            viewsCount: Number(cDoc?.viewsCount || 0),
          };
        }

        const marked = await sessionsCol.findOneAndUpdate(
          { id: safeSessionId, counted: false },
          {
            $set: {
              activeSeconds: newActiveSeconds,
              lastPingAt: now,
              counted: true,
              countedAt: now,
            },
          },
          { returnDocument: 'after', session }
        );
        if (!marked) {
          const cDoc = await contentsCol.findOne(
            { id: sessionDoc.contentId },
            { session, projection: { viewsCount: 1 } }
          );
          return {
            counted: true,
            justCounted: false,
            alreadyCountedInVisit: true,
            viewsCount: Number(cDoc?.viewsCount || 0),
          };
        }

        const updatedContent = await contentsCol.findOneAndUpdate(
          { id: sessionDoc.contentId },
          { $inc: { viewsCount: 1 } },
          { returnDocument: 'after', session, projection: { viewsCount: 1 } }
        );

        const eventId = await getNextSequenceId(MONGO_COLLECTIONS.contentViewEvents, { db, session });
        await eventsCol.insertOne(
          {
            id: eventId,
            contentId: sessionDoc.contentId,
            userId: sessionDoc.userId,
            visitorHash: sessionDoc.visitorHash,
            referrerSource: sessionDoc.referrerSource,
            referrerLabel: sessionDoc.referrerLabel,
            createdAt: now,
          },
          { session }
        );

        return {
          counted: true,
          justCounted: true,
          alreadyCountedInVisit: false,
          viewsCount: Number(updatedContent?.viewsCount || 0),
        };
      },
      { client: deps.client }
    );
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const category = (err as { category?: unknown })?.category;
    if (code === 11000 || code === 11001 || category === 'DUPLICATE_KEY') {
      const cDoc = await contentsCol.findOne(
        { id: sessionDoc.contentId },
        { projection: { viewsCount: 1 } }
      );
      return {
        kind: 'ok',
        activeSeconds: newActiveSeconds,
        counted: true,
        justCounted: false,
        alreadyCountedInVisit: true,
        viewsCount: Number(cDoc?.viewsCount || 0),
      };
    }
    throw err;
  }

  return {
    kind: 'ok',
    activeSeconds: newActiveSeconds,
    ...txOutcome,
  };
}

export async function getContentFileWithContentMongo(
  fileId: number,
  deps: ContentRepoDeps = {}
): Promise<{ file: ContentFileRecord; content: ContentRecord } | null> {
  const file = await getContentFileByIdMongo(fileId, deps);
  if (!file) return null;
  const content = await getContentByIdMongo(file.contentId, deps);
  if (!content) return null;
  return { file, content };
}

export async function recordContentDownloadMongo(
  input: {
    contentId: number;
    fileId: number | null;
    userId: number | null;
  },
  deps: ContentRepoDeps = {}
): Promise<void> {
  const safeContentId = assertPositiveIntId(input.contentId, 'contentId');
  const safeFileId =
    input.fileId === null ? null : assertPositiveIntId(input.fileId, 'fileId');
  const safeUserId =
    input.userId === null ? null : assertPositiveIntId(input.userId, 'userId');
  const downloadsCol = getMongoCollection<ContentDownloadDoc>(
    MONGO_COLLECTIONS.contentDownloads,
    deps.db
  );
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, deps.db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.contentDownloads, { db: deps.db });
  await Promise.all([
    downloadsCol.insertOne({
      id,
      contentId: safeContentId,
      fileId: safeFileId,
      userId: safeUserId,
      createdAt: new Date(),
    }),
    contentsCol.updateOne(
      { id: safeContentId },
      { $inc: { downloadsCount: 1 } }
    ),
  ]);
}
