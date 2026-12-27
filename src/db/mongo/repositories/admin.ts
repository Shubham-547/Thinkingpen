import type { Db, MongoClient } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { applyUserDeleteCascades } from '../cascades.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import {
  paiseToInrNumber,
  paiseToInrString,
  type AdminSettingDoc,
  type AuditLogDoc,
  type ContactMessageDoc,
  type ContentDoc,
  type CreatorContentHistoryDoc,
  type CreatorProfileDoc,
  type DeletedAccountLogDoc,
  type PaymentDoc,
  type UserActivitySessionDoc,
  type UserDailyVisitDoc,
  type UserDoc,
  type UserProfileDoc,
  type UserRole,
  type UserStatus,
} from '../types.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import { isMongoAuthUnavailableError } from './auth.ts';

/**
 * MongoDB Admin Settings, Governance & History Repository (STEP 4 — Sub-Phase 4A)
 *
 * Strictly owns ONLY the 5 Sub-Phase 4A collections:
 * - `admin_settings`
 * - `audit_logs`
 * - `contact_messages`
 * - `deleted_account_logs`
 * - `creator_content_history`
 *
 * Cross-module reads (`users`, `contents`) are resolved via explicit optional
 * helper functions so routes honor independent STEP 3 backend flags
 * (`DB_AUTH_BACKEND`, `DB_CONTENT_BACKEND`) with zero silent fallbacks.
 */

export interface AdminRepoDeps {
  db?: Db;
  client?: MongoClient;
}

export class AdminValidationError extends Error {
  readonly httpStatus = 400;
  constructor(message: string) {
    super(message);
    this.name = 'AdminValidationError';
  }
}

export function isMongoAdminUnavailableError(err: unknown): boolean {
  return isMongoAuthUnavailableError(err);
}

function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: number }).code;
  return code === 11000;
}

export interface AdminActorSummary {
  id: number;
  name: string;
  email: string;
}

export interface AdminHistoryUserSnapshot {
  id: number;
  name: string;
  email: string;
  publicUid: string | null;
  username: string | null;
  role: string;
  status: string;
  blockedReason: string | null;
  blockedUntil: Date | null;
}

export interface AdminHistoryContentSnapshot {
  id: number;
  title: string;
  slug: string;
  status: string;
  authorName: string | null;
  publisherName: string | null;
  priceInr: string;
  deletedAt: Date | null;
}

// ===== Admin Settings (`admin_settings`) =====

export async function listAdminSettingsMongo(
  deps: AdminRepoDeps = {}
): Promise<AdminSettingDoc[]> {
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AdminSettingDoc>(MONGO_COLLECTIONS.adminSettings, db);
  return col.find({}).sort({ key: 1 }).toArray();
}

export async function getAdminSettingsMapMongo(
  deps: AdminRepoDeps = {}
): Promise<Record<string, string>> {
  const rows = await listAdminSettingsMongo(deps);
  const map: Record<string, string> = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

export async function getAdminSettingMongo(
  key: string,
  deps: AdminRepoDeps = {}
): Promise<AdminSettingDoc | null> {
  const safeKey = assertSafeString(key, 'key').trim();
  if (!safeKey) {
    throw new AdminValidationError('Setting key is required.');
  }
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AdminSettingDoc>(MONGO_COLLECTIONS.adminSettings, db);
  return col.findOne({ key: safeKey });
}

export async function upsertAdminSettingMongo(
  params: {
    key: string;
    value: string;
    description?: string | null;
    updatedBy?: number | null;
  },
  deps: AdminRepoDeps = {}
): Promise<AdminSettingDoc> {
  const safeKey = assertSafeString(params.key, 'key').trim();
  if (!safeKey) {
    throw new AdminValidationError('Setting key is required.');
  }
  const safeValue = String(params.value);
  const safeUpdatedBy =
    params.updatedBy === null || params.updatedBy === undefined
      ? null
      : assertPositiveIntId(params.updatedBy, 'updatedBy');
  const now = new Date();
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AdminSettingDoc>(MONGO_COLLECTIONS.adminSettings, db);

  const setFields: Partial<AdminSettingDoc> = {
    value: safeValue,
    updatedBy: safeUpdatedBy,
    updatedAt: now,
  };
  if (params.description !== undefined) {
    setFields.description = params.description;
  }

  const updated = await col.findOneAndUpdate(
    { key: safeKey },
    { $set: setFields },
    { returnDocument: 'after' }
  );
  if (updated) return updated;

  const id = await getNextSequenceId(MONGO_COLLECTIONS.adminSettings, { db });
  const doc: AdminSettingDoc = {
    id,
    key: safeKey,
    value: safeValue,
    description: params.description ?? null,
    updatedBy: safeUpdatedBy,
    updatedAt: now,
  };
  try {
    await col.insertOne(doc);
    return doc;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    const retry = await col.findOneAndUpdate(
      { key: safeKey },
      { $set: setFields },
      { returnDocument: 'after' }
    );
    if (!retry) throw err;
    return retry;
  }
}

export async function upsertAdminSettingsBatchMongo(
  updates: Record<string, string | number | boolean>,
  updatedBy: number | null,
  deps: AdminRepoDeps = {}
): Promise<void> {
  for (const [key, value] of Object.entries(updates)) {
    await upsertAdminSettingMongo(
      {
        key,
        value: String(value),
        updatedBy,
      },
      deps
    );
  }
}

export async function seedDefaultAdminSettingsMongo(
  defaults: ReadonlyArray<{ key: string; value: string; description?: string | null }>,
  deps: AdminRepoDeps = {}
): Promise<number> {
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AdminSettingDoc>(MONGO_COLLECTIONS.adminSettings, db);
  let inserted = 0;

  for (const item of defaults) {
    const safeKey = assertSafeString(item.key, 'key').trim();
    if (!safeKey) continue;
    const existing = await col.findOne({ key: safeKey }, { projection: { id: 1 } });
    if (existing) continue;

    const id = await getNextSequenceId(MONGO_COLLECTIONS.adminSettings, { db });
    try {
      await col.insertOne({
        id,
        key: safeKey,
        value: String(item.value),
        description: item.description ?? null,
        updatedBy: null,
        updatedAt: new Date(),
      });
      inserted += 1;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
  }
  return inserted;
}

// ===== Audit Logs (`audit_logs`) =====

export async function recordAuditLogMongo(
  params: {
    actorId: number | null;
    action: string;
    entityType: string;
    entityId: string | number | null;
    details?: Record<string, unknown> | null;
    ipAddress?: string | null;
    dedupKey?: string | null;
    createdAt?: Date;
  },
  deps: AdminRepoDeps = {}
): Promise<AuditLogDoc> {
  const action = assertSafeString(params.action, 'action').trim();
  const entityType = assertSafeString(params.entityType, 'entityType').trim();
  if (!action || !entityType) {
    throw new AdminValidationError('Audit action and entityType are required.');
  }
  const actorId =
    params.actorId === null || params.actorId === undefined
      ? null
      : assertPositiveIntId(params.actorId, 'actorId');
  const entityId =
    params.entityId === null || params.entityId === undefined ? null : String(params.entityId);
  const cleanDedupKey =
    typeof params.dedupKey === 'string' && params.dedupKey.trim().length > 0
      ? assertSafeString(params.dedupKey, 'dedupKey').trim()
      : null;

  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
  if (cleanDedupKey) {
    const existing = await col.findOne({ 'details.dedupKey': cleanDedupKey });
    if (existing) {
      return existing;
    }
  }
  const nextDetails = cleanDedupKey
    ? { ...(params.details ?? {}), dedupKey: cleanDedupKey }
    : (params.details ?? null);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.auditLogs, { db });
  const doc: AuditLogDoc = {
    id,
    actorId,
    action,
    entityType,
    entityId,
    details: nextDetails,
    ipAddress: params.ipAddress ?? null,
    createdAt: params.createdAt ?? new Date(),
  };
  await col.insertOne(doc);
  return doc;
}

export async function listAuditLogsRawMongo(
  limit = 100,
  deps: AdminRepoDeps = {}
): Promise<AuditLogDoc[]> {
  const safeLimit = Math.min(250, Math.max(1, Math.trunc(Number(limit) || 100)));
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
  return col.find({}).sort({ createdAt: -1 }).limit(safeLimit).toArray();
}

export async function getAuditLogByIdRawMongo(
  id: number,
  deps: AdminRepoDeps = {}
): Promise<AuditLogDoc | null> {
  const safeId = assertPositiveIntId(id, 'id');
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
  return col.findOne({ id: safeId });
}

export async function listEntityAuditLogsRawMongo(
  entityType: string,
  entityId: string,
  options: { limit?: number; sortOrder?: 'asc' | 'desc' } = {},
  deps: AdminRepoDeps = {}
): Promise<AuditLogDoc[]> {
  const safeEntityType = assertSafeString(entityType, 'entityType').trim();
  const safeEntityId = assertSafeString(entityId, 'entityId').trim();
  if (!safeEntityType || !safeEntityId) return [];

  const safeLimit = Math.min(200, Math.max(1, Math.trunc(Number(options.limit) || 40)));
  const dir = options.sortOrder === 'asc' ? 1 : -1;
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
  return col
    .find({ entityType: safeEntityType, entityId: safeEntityId })
    .sort({ createdAt: dir })
    .limit(safeLimit)
    .toArray();
}

export async function listContentAuditLogsByEntityIdsMongo(
  entityIds: string[],
  limit = 300,
  deps: AdminRepoDeps = {}
): Promise<AuditLogDoc[]> {
  const cleaned = Array.from(
    new Set(entityIds.map((id) => String(id || '').trim()).filter(Boolean))
  );
  if (cleaned.length === 0) return [];

  const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 300)));
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);
  return col
    .find({ entityType: 'content', entityId: { $in: cleaned } })
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();
}

// ===== Contact Messages (`contact_messages`) =====

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function createContactMessageMongo(
  params: {
    name: string;
    email: string;
    subject: string;
    message: string;
  },
  deps: AdminRepoDeps = {}
): Promise<ContactMessageDoc> {
  const name = assertSafeString(params.name, 'name').trim().slice(0, 100);
  const email = assertSafeString(params.email, 'email').trim().slice(0, 150);
  const subject = assertSafeString(params.subject, 'subject').trim().slice(0, 180);
  const message = assertSafeString(params.message, 'message').trim().slice(0, 4000);

  if (name.length < 2 || !EMAIL_RE.test(email) || subject.length < 3 || message.length < 10) {
    throw new AdminValidationError('Please complete all fields with a detailed message.');
  }

  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<ContactMessageDoc>(MONGO_COLLECTIONS.contactMessages, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.contactMessages, { db });
  const doc: ContactMessageDoc = {
    id,
    name,
    email,
    subject,
    message,
    status: 'new',
    createdAt: new Date(),
  };
  await col.insertOne(doc);
  return doc;
}

// ===== Deleted Account Logs (`deleted_account_logs`) =====

export async function recordDeletedAccountLogMongo(
  params: {
    deletedUserEmail: string;
    deletedUserName: string;
    deletedPublicUid?: string | null;
    deletedUsername?: string | null;
    deletedRole?: string | null;
    reason: string;
    deletedBy?: number | null;
    emailSent?: boolean;
    emailStatusNote?: string | null;
  },
  deps: AdminRepoDeps = {}
): Promise<DeletedAccountLogDoc> {
  const deletedUserEmail = assertSafeString(params.deletedUserEmail, 'deletedUserEmail').trim();
  const deletedUserName = assertSafeString(params.deletedUserName, 'deletedUserName').trim();
  const reason = assertSafeString(params.reason, 'reason').trim();
  if (!deletedUserEmail || !deletedUserName || !reason) {
    throw new AdminValidationError('Deleted account email, name, and reason are required.');
  }
  const deletedBy =
    params.deletedBy === null || params.deletedBy === undefined
      ? null
      : assertPositiveIntId(params.deletedBy, 'deletedBy');

  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<DeletedAccountLogDoc>(MONGO_COLLECTIONS.deletedAccountLogs, db);
  const id = await getNextSequenceId(MONGO_COLLECTIONS.deletedAccountLogs, { db });
  const doc: DeletedAccountLogDoc = {
    id,
    deletedUserEmail,
    deletedUserName,
    deletedPublicUid: params.deletedPublicUid ?? null,
    deletedUsername: params.deletedUsername ?? null,
    deletedRole: params.deletedRole ?? null,
    reason,
    deletedBy,
    emailSent: Boolean(params.emailSent),
    emailStatusNote: params.emailStatusNote ?? null,
    deletedAt: new Date(),
  };
  await col.insertOne(doc);
  return doc;
}

export async function listDeletedAccountLogsRawMongo(
  limit = 200,
  deps: AdminRepoDeps = {}
): Promise<DeletedAccountLogDoc[]> {
  const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 200)));
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<DeletedAccountLogDoc>(MONGO_COLLECTIONS.deletedAccountLogs, db);
  return col.find({}).sort({ deletedAt: -1 }).limit(safeLimit).toArray();
}

// ===== Creator Content History (`creator_content_history`) =====

export async function recordCreatorContentHistoryAdminMongo(
  params: {
    creatorId: number;
    contentId?: number | null;
    action: string;
    contentTitle: string;
    contentType: string;
    authorName?: string | null;
    details?: Record<string, unknown> | null;
    createdAt?: Date;
  },
  deps: AdminRepoDeps = {}
): Promise<CreatorContentHistoryDoc> {
  const creatorId = assertPositiveIntId(params.creatorId, 'creatorId');
  const contentId =
    params.contentId === null || params.contentId === undefined
      ? null
      : assertPositiveIntId(params.contentId, 'contentId');
  const action = assertSafeString(params.action, 'action').trim();
  const contentTitle = assertSafeString(params.contentTitle, 'contentTitle').trim();
  const contentType = assertSafeString(params.contentType, 'contentType').trim();
  if (!action || !contentTitle || !contentType) {
    throw new AdminValidationError('History action, contentTitle, and contentType are required.');
  }

  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<CreatorContentHistoryDoc>(
    MONGO_COLLECTIONS.creatorContentHistory,
    db
  );
  const id = await getNextSequenceId(MONGO_COLLECTIONS.creatorContentHistory, { db });
  const doc: CreatorContentHistoryDoc = {
    id,
    creatorId,
    contentId,
    action,
    contentTitle,
    contentType,
    authorName: params.authorName ?? null,
    details: params.details ?? {},
    createdAt: params.createdAt ?? new Date(),
  };
  await col.insertOne(doc);
  return doc;
}

export async function listCreatorContentHistoryMongo(
  creatorId: number,
  limit = 500,
  deps: AdminRepoDeps = {}
): Promise<CreatorContentHistoryDoc[]> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const safeLimit = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 500)));
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<CreatorContentHistoryDoc>(
    MONGO_COLLECTIONS.creatorContentHistory,
    db
  );
  return col
    .find({ creatorId: safeCreatorId })
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .toArray();
}

export async function listCreatorContentHistoryByContentIdMongo(
  contentId: number,
  sortOrder: 'asc' | 'desc' = 'asc',
  deps: AdminRepoDeps = {}
): Promise<CreatorContentHistoryDoc[]> {
  const safeContentId = assertPositiveIntId(contentId, 'contentId');
  const dir = sortOrder === 'asc' ? 1 : -1;
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<CreatorContentHistoryDoc>(
    MONGO_COLLECTIONS.creatorContentHistory,
    db
  );
  return col.find({ contentId: safeContentId }).sort({ createdAt: dir }).toArray();
}

export async function listCreatorContentHistoryByContentIdsMongo(
  creatorId: number,
  contentIds: number[],
  deps: AdminRepoDeps = {}
): Promise<CreatorContentHistoryDoc[]> {
  const safeCreatorId = assertPositiveIntId(creatorId, 'creatorId');
  const safeIds = Array.from(
    new Set(contentIds.filter((n) => Number.isSafeInteger(n) && n > 0))
  );
  if (safeIds.length === 0) return [];

  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<CreatorContentHistoryDoc>(
    MONGO_COLLECTIONS.creatorContentHistory,
    db
  );
  return col
    .find({ creatorId: safeCreatorId, contentId: { $in: safeIds } })
    .sort({ createdAt: -1 })
    .toArray();
}

// ===== Cross-Module Read Helpers (Called ONLY when owning STEP 3 flag is 'mongodb') =====

export async function lookupAdminActorSummariesMongo(
  actorIds: number[],
  deps: AdminRepoDeps = {}
): Promise<Map<number, AdminActorSummary>> {
  const uniqueIds = Array.from(
    new Set(actorIds.filter((n) => Number.isSafeInteger(n) && n > 0))
  );
  const map = new Map<number, AdminActorSummary>();
  if (uniqueIds.length === 0) return map;

  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const docs = await col
    .find({ id: { $in: uniqueIds } }, { projection: { id: 1, name: 1, email: 1 } })
    .toArray();

  for (const d of docs) {
    map.set(d.id, { id: d.id, name: d.name, email: d.email });
  }
  return map;
}

export async function getAdminHistoryUserSnapshotMongo(
  userId: number,
  deps: AdminRepoDeps = {}
): Promise<AdminHistoryUserSnapshot | null> {
  const safeId = assertPositiveIntId(userId, 'userId');
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const doc = await col.findOne(
    { id: safeId },
    {
      projection: {
        id: 1,
        name: 1,
        email: 1,
        publicUid: 1,
        username: 1,
        role: 1,
        status: 1,
        blockedReason: 1,
        blockedUntil: 1,
      },
    }
  );
  if (!doc) return null;
  return {
    id: doc.id,
    name: doc.name,
    email: doc.email,
    publicUid: doc.publicUid ?? null,
    username: doc.username ?? null,
    role: doc.role,
    status: doc.status,
    blockedReason: doc.blockedReason ?? null,
    blockedUntil: doc.blockedUntil ?? null,
  };
}

export async function getAdminHistoryContentSnapshotMongo(
  contentId: number,
  deps: AdminRepoDeps = {}
): Promise<AdminHistoryContentSnapshot | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const db = deps.db ?? (await getMongoDb());
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const doc = await col.findOne(
    { id: safeId },
    {
      projection: {
        id: 1,
        title: 1,
        slug: 1,
        status: 1,
        authorName: 1,
        publisherName: 1,
        pricePaise: 1,
        deletedAt: 1,
      },
    }
  );
  if (!doc) return null;
  return {
    id: doc.id,
    title: doc.title,
    slug: doc.slug,
    status: doc.status,
    authorName: doc.authorName ?? null,
    publisherName: doc.publisherName ?? null,
    priceInr: paiseToInrString(doc.pricePaise ?? 0),
    deletedAt: doc.deletedAt ?? null,
  };
}

// ===== Admin User Tracking, Dossier, Moderation & Permanent Delete =====

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mapAdminUserSummary(doc: UserDoc) {
  return {
    id: doc.id,
    publicUid: doc.publicUid,
    username: doc.username,
    name: doc.name,
    email: doc.email,
    role: doc.role,
    status: doc.status,
    blockedReason: doc.blockedReason ?? null,
    blockedUntil: doc.blockedUntil ?? null,
    blockedAt: doc.blockedAt ?? null,
    blockedBy: doc.blockedBy ?? null,
    emailVerified: Boolean(doc.emailVerified),
    avatarUrl: doc.avatarUrl ?? null,
    bio: doc.bio ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export async function listAdminTrackableUsersMongo(
  params: {
    query?: string;
    isSuperAdminEmail: (email: string | null | undefined) => boolean;
  },
  deps: AdminRepoDeps = {}
): Promise<{
  protected: boolean;
  message?: string;
  results: Array<{
    id: number;
    publicUid: string | null;
    username: string | null;
    email: string;
    name: string;
    role: UserRole;
    status: UserStatus;
    createdAt: Date;
    state: string | null;
    country: string | null;
    occupationRole: string | null;
    isOnline: boolean;
    lastSeenAt: Date | null;
    currentPagePath: string | null;
    currentPageTitle: string | null;
    totalSpentInr: number;
    totalVisitDays: number;
    totalWebsiteSeconds: number;
    totalContentsViewed: number;
  }>;
}> {
  const cleanQ = String(params.query || '').trim().replace(/^@+/, '').toLowerCase();
  const db = deps.db ?? (await getMongoDb());
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);

  if (cleanQ) {
    const adminDocs = await usersCol
      .find(
        { role: 'admin' },
        { projection: { email: 1, publicUid: 1, username: 1 } }
      )
      .limit(20)
      .toArray();
    for (const adminDoc of adminDocs) {
      if (!params.isSuperAdminEmail(adminDoc.email)) continue;
      const hitsSuperAdmin =
        adminDoc.email.toLowerCase() === cleanQ ||
        (adminDoc.publicUid && adminDoc.publicUid.toLowerCase() === cleanQ) ||
        (adminDoc.username && adminDoc.username.toLowerCase() === cleanQ);
      if (hitsSuperAdmin) {
        return {
          protected: true,
          message:
            'Primary Super Admin details and activity are strictly protected and cannot be accessed by anyone.',
          results: [],
        };
      }
    }
  }

  const filter: Record<string, unknown> = {};
  if (cleanQ) {
    const rx = new RegExp(escapeRegexLiteral(cleanQ), 'i');
    const numericId = /^\d+$/.test(cleanQ) ? Number(cleanQ) : null;
    const orConds: Array<Record<string, unknown>> = [
      { publicUid: rx },
      { username: rx },
      { name: rx },
      { email: rx },
    ];
    if (numericId && Number.isSafeInteger(numericId)) {
      orConds.push({ id: numericId });
    }
    filter.$or = orConds;
  }

  const candidateDocs = await usersCol
    .find(filter)
    .sort({ createdAt: -1 })
    .limit(55)
    .toArray();

  const sliced = candidateDocs.filter((u) => !params.isSuperAdminEmail(u.email)).slice(0, 50);
  const userIds = sliced.map((u) => u.id);
  if (userIds.length === 0) {
    return { protected: false, results: [] };
  }

  const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const sessionsCol = getMongoCollection<UserActivitySessionDoc>(
    MONGO_COLLECTIONS.userActivitySessions,
    db
  );
  const dailyCol = getMongoCollection<UserDailyVisitDoc>(MONGO_COLLECTIONS.userDailyVisits, db);
  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);

  const [profiles, sessions, dailyVisits, capturedPayments] = await Promise.all([
    profilesCol.find({ userId: { $in: userIds } }).toArray(),
    sessionsCol.find({ userId: { $in: userIds } }).sort({ lastSeenAt: -1 }).toArray(),
    dailyCol.find({ userId: { $in: userIds } }).toArray(),
    paymentsCol
      .find(
        { userId: { $in: userIds }, status: 'captured' },
        { projection: { userId: 1, amountPaise: 1 } }
      )
      .toArray(),
  ]);

  const profileByUser = new Map<number, UserProfileDoc>();
  for (const p of profiles) profileByUser.set(p.userId, p);

  const latestSessionByUser = new Map<number, UserActivitySessionDoc>();
  const viewedContentsByUser = new Map<number, Set<number>>();
  for (const s of sessions) {
    const prev = latestSessionByUser.get(s.userId);
    if (!prev || new Date(s.lastSeenAt).getTime() > new Date(prev.lastSeenAt).getTime()) {
      latestSessionByUser.set(s.userId, s);
    }
    if (s.contentId !== null && s.contentId !== undefined) {
      let set = viewedContentsByUser.get(s.userId);
      if (!set) {
        set = new Set<number>();
        viewedContentsByUser.set(s.userId, set);
      }
      set.add(s.contentId);
    }
  }

  const visitsByUser = new Map<number, { totalVisitDays: number; totalSeconds: number }>();
  for (const d of dailyVisits) {
    const cur = visitsByUser.get(d.userId) || { totalVisitDays: 0, totalSeconds: 0 };
    cur.totalVisitDays += 1;
    cur.totalSeconds += Number(d.totalSeconds || 0);
    visitsByUser.set(d.userId, cur);
  }

  const spendPaiseByUser = new Map<number, number>();
  for (const p of capturedPayments) {
    spendPaiseByUser.set(
      p.userId,
      (spendPaiseByUser.get(p.userId) || 0) + Number(p.amountPaise || 0)
    );
  }

  const nowMs = Date.now();
  const results = sliced.map((u) => {
    const prof = profileByUser.get(u.id);
    const latest = latestSessionByUser.get(u.id);
    const lastSeenAt = latest?.lastSeenAt ?? null;
    const isOnline = Boolean(lastSeenAt && nowMs - new Date(lastSeenAt).getTime() <= 45_000);
    const visits = visitsByUser.get(u.id) || { totalVisitDays: 0, totalSeconds: 0 };
    const spendInr = paiseToInrNumber(spendPaiseByUser.get(u.id) || 0);
    return {
      id: u.id,
      publicUid: u.publicUid,
      username: u.username,
      email: u.email,
      name: u.name,
      role: u.role,
      status: u.status,
      createdAt: u.createdAt,
      state: prof?.state ?? null,
      country: prof?.country ?? null,
      occupationRole: prof?.occupationRole ?? null,
      isOnline,
      lastSeenAt,
      currentPagePath: latest?.pagePath ?? null,
      currentPageTitle: latest?.pageTitle ?? null,
      totalSpentInr: Number(spendInr.toFixed(2)),
      totalVisitDays: visits.totalVisitDays,
      totalWebsiteSeconds: visits.totalSeconds,
      totalContentsViewed: viewedContentsByUser.get(u.id)?.size || 0,
    };
  });

  results.sort((a, b) => {
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    const tA = a.lastSeenAt ? new Date(a.lastSeenAt).getTime() : 0;
    const tB = b.lastSeenAt ? new Date(b.lastSeenAt).getTime() : 0;
    return tB - tA;
  });

  return { protected: false, results };
}

export async function getAdminUserDossierMongo(
  params: {
    identifier: string;
    isSuperAdminEmail: (email: string | null | undefined) => boolean;
  },
  deps: AdminRepoDeps = {}
): Promise<
  | { kind: 'not_found' }
  | { kind: 'forbidden_super_admin' }
  | {
      kind: 'ok';
      targetUser: ReturnType<typeof mapAdminUserSummary>;
      profile: UserProfileDoc | null;
      sessionsRows: Array<{
        id: number;
        contentId: number | null;
        pagePath: string;
        pageTitle: string | null;
        durationSeconds: number;
        visitDate: string;
        startedAt: Date;
        lastSeenAt: Date;
        contentTitle: string | null;
        contentSlug: string | null;
        contentType: string | null;
        contentIsFree: boolean | null;
        contentPriceInr: string | null;
      }>;
      dailyRows: UserDailyVisitDoc[];
      paymentRows: Array<{
        id: number;
        receiptNumber: string | null;
        amountInr: string;
        status: string;
        mode: string;
        createdAt: Date;
        contentId: number;
        contentTitle: string;
        contentSlug: string;
      }>;
    }
> {
  const cleanId = String(params.identifier || '').trim().replace(/^@+/, '').toLowerCase();
  if (!cleanId) {
    throw new AdminValidationError('User ID, 10-digit UID, or Unique Name is required.');
  }

  const db = deps.db ?? (await getMongoDb());
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  let targetUser: UserDoc | null = null;

  if (/^\d{10}$/.test(cleanId)) {
    targetUser = await usersCol.findOne({ publicUid: cleanId });
  }
  if (!targetUser && /^\d+$/.test(cleanId)) {
    const num = Number(cleanId);
    if (Number.isSafeInteger(num) && num > 0) {
      targetUser = await usersCol.findOne({ id: num });
    }
  }
  if (!targetUser) {
    const exactRx = new RegExp(`^${escapeRegexLiteral(cleanId)}$`, 'i');
    targetUser = await usersCol.findOne({
      $or: [{ username: exactRx }, { email: exactRx }],
    });
  }

  if (!targetUser) return { kind: 'not_found' };
  if (params.isSuperAdminEmail(targetUser.email)) {
    return { kind: 'forbidden_super_admin' };
  }

  const userId = targetUser.id;
  const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const sessionsCol = getMongoCollection<UserActivitySessionDoc>(
    MONGO_COLLECTIONS.userActivitySessions,
    db
  );
  const dailyCol = getMongoCollection<UserDailyVisitDoc>(MONGO_COLLECTIONS.userDailyVisits, db);
  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);

  const [profile, rawSessions, dailyRows, rawPayments] = await Promise.all([
    profilesCol.findOne({ userId }),
    sessionsCol.find({ userId }).sort({ lastSeenAt: -1 }).limit(500).toArray(),
    dailyCol.find({ userId }).sort({ visitDate: -1 }).limit(365).toArray(),
    paymentsCol.find({ userId }).sort({ createdAt: -1 }).toArray(),
  ]);

  const contentIdSet = new Set<number>();
  for (const s of rawSessions) {
    if (s.contentId) contentIdSet.add(s.contentId);
  }
  for (const p of rawPayments) {
    if (p.contentId) contentIdSet.add(p.contentId);
  }

  const contentMap = new Map<number, ContentDoc>();
  if (contentIdSet.size > 0) {
    const contentDocs = await contentsCol
      .find(
        { id: { $in: Array.from(contentIdSet) } },
        {
          projection: {
            id: 1,
            title: 1,
            slug: 1,
            contentType: 1,
            isFree: 1,
            pricePaise: 1,
          },
        }
      )
      .toArray();
    for (const c of contentDocs) contentMap.set(c.id, c);
  }

  const sessionsRows = rawSessions.map((s) => {
    const c = s.contentId ? contentMap.get(s.contentId) : undefined;
    return {
      id: s.id,
      contentId: s.contentId ?? null,
      pagePath: s.pagePath,
      pageTitle: s.pageTitle ?? null,
      durationSeconds: Number(s.durationSeconds || 0),
      visitDate: s.visitDate,
      startedAt: s.startedAt,
      lastSeenAt: s.lastSeenAt,
      contentTitle: c?.title ?? null,
      contentSlug: c?.slug ?? null,
      contentType: c?.contentType ?? null,
      contentIsFree: c ? Boolean(c.isFree) : null,
      contentPriceInr: c ? paiseToInrString(Number(c.pricePaise || 0)) : null,
    };
  });

  const paymentRows = rawPayments.map((p) => {
    const c = contentMap.get(p.contentId);
    return {
      id: p.id,
      receiptNumber: p.receiptNumber ?? null,
      amountInr: paiseToInrString(Number(p.amountPaise || 0)),
      status: p.status,
      mode: p.mode,
      createdAt: p.createdAt,
      contentId: p.contentId,
      contentTitle: c?.title || `Content #${p.contentId}`,
      contentSlug: c?.slug || String(p.contentId),
    };
  });

  return {
    kind: 'ok',
    targetUser: mapAdminUserSummary(targetUser),
    profile: profile ?? null,
    sessionsRows,
    dailyRows,
    paymentRows,
  };
}

export async function getAdminUserByIdMongo(
  userId: number,
  deps: AdminRepoDeps = {}
): Promise<(ReturnType<typeof mapAdminUserSummary> & { uid: string }) | null> {
  const safeId = assertPositiveIntId(userId, 'userId');
  const db = deps.db ?? (await getMongoDb());
  const doc = await getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db).findOne({
    id: safeId,
  });
  if (!doc) return null;
  return {
    ...mapAdminUserSummary(doc),
    uid: doc.uid,
  };
}

export async function applyAdminUserUpdateMongo(
  params: {
    targetId: number;
    updates: Partial<{
      status: UserStatus;
      role: UserRole;
      blockedReason: string | null;
      blockedUntil: Date | null;
      blockedAt: Date | null;
      blockedBy: number | null;
    }>;
    ensureCreatorProfile?: boolean;
    customCommissionRateBps?: number | null;
    updateCustomCommission?: boolean;
    verified?: boolean;
    updateVerified?: boolean;
  },
  deps: AdminRepoDeps = {}
): Promise<ReturnType<typeof mapAdminUserSummary> | null> {
  const safeId = assertPositiveIntId(params.targetId, 'targetId');
  const db = deps.db ?? (await getMongoDb());
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const now = new Date();

  const updated = await usersCol.findOneAndUpdate(
    { id: safeId },
    { $set: { ...params.updates, updatedAt: now } },
    { returnDocument: 'after' }
  );
  if (!updated) return null;

  const creatorCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
  if (params.ensureCreatorProfile) {
    const existingProfile = await creatorCol.findOne({ userId: safeId });
    if (!existingProfile) {
      const profileId = await getNextSequenceId(MONGO_COLLECTIONS.creatorProfiles, { db });
      try {
        await creatorCol.insertOne({
          id: profileId,
          userId: safeId,
          displayName: updated.name,
          tagline: null,
          expertise: null,
          payoutMethod: 'upi',
          payoutDetails: null,
          customCommissionRateBps: null,
          verified: false,
          acceptedCreatorAgreement: true,
          agreementAcceptedAt: now,
          totalSales: 0,
          followerCount: 0,
          createdAt: now,
          updatedAt: now,
        });
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
      }
    }
  }

  if (params.updateCustomCommission || params.updateVerified) {
    const cpUpdates: Partial<CreatorProfileDoc> = { updatedAt: now };
    if (params.updateCustomCommission) {
      cpUpdates.customCommissionRateBps = params.customCommissionRateBps ?? null;
    }
    if (params.updateVerified) {
      cpUpdates.verified = Boolean(params.verified);
    }
    await creatorCol.updateOne({ userId: safeId }, { $set: cpUpdates });
  }

  return mapAdminUserSummary(updated);
}

export async function deleteAdminUserWithCascadesMongo(
  params: {
    targetId: number;
    reason: string;
    deletedBy: number;
    emailSent: boolean;
    emailStatusNote: string | null;
    deletedAt: Date;
  },
  deps: AdminRepoDeps = {}
): Promise<boolean> {
  const safeId = assertPositiveIntId(params.targetId, 'targetId');
  const safeActorId = assertPositiveIntId(params.deletedBy, 'deletedBy');
  const db = deps.db ?? (await getMongoDb());

  return withMongoTransaction(
    async (session) => {
      const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
      const logsCol = getMongoCollection<DeletedAccountLogDoc>(
        MONGO_COLLECTIONS.deletedAccountLogs,
        db
      );
      const targetUser = await usersCol.findOne({ id: safeId }, { session });
      if (!targetUser) return false;

      const logId = await getNextSequenceId(MONGO_COLLECTIONS.deletedAccountLogs, { db, session });
      await logsCol.insertOne(
        {
          id: logId,
          deletedUserEmail: targetUser.email,
          deletedUserName: targetUser.name,
          deletedPublicUid: targetUser.publicUid ?? null,
          deletedUsername: targetUser.username ?? null,
          deletedRole: targetUser.role ?? null,
          reason: params.reason,
          deletedBy: safeActorId,
          emailSent: params.emailSent,
          emailStatusNote: params.emailStatusNote,
          deletedAt: params.deletedAt,
        },
        { session }
      );

      await usersCol.deleteOne({ id: safeId }, { session });
      await applyUserDeleteCascades(safeId, { db, session });
      return true;
    },
    { client: deps.client }
  );
}

export interface AdminUsersDirectoryOptions {
  q?: string;
  role?: string;
  status?: string;
  sort?: string;
  page?: number;
  limit?: number;
  now?: Date;
}

export interface AdminUsersDirectoryRow {
  id: number;
  publicUid: string | null;
  username: string | null;
  email: string;
  name: string;
  role: UserRole;
  status: UserStatus;
  blockedReason: string | null;
  blockedUntil: Date | null;
  blockedAt: Date | null;
  emailVerified: boolean;
  createdAt: Date;
  state: string | null;
  country: string | null;
  occupationRole: string | null;
  displayName: string | null;
  verified: boolean | null;
  customCommissionRate: string | null;
  totalSales: number | null;
  totalEarningsInr: string | null;
  availableBalanceInr: string | null;
  withdrawnAmountInr: string | null;
}

export async function listAdminUsersDirectoryMongo(
  options: AdminUsersDirectoryOptions = {},
  deps: AdminRepoDeps = {}
): Promise<{ rows: AdminUsersDirectoryRow[]; total: number }> {
  const db = deps.db ?? (await getMongoDb());
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const profilesCol = getMongoCollection<UserProfileDoc>(MONGO_COLLECTIONS.userProfiles, db);
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(
    MONGO_COLLECTIONS.creatorProfiles,
    db
  );
  const now = options.now ?? new Date();

  // Mirror PG auto-unblock of timed blocks/suspensions whose expiry has passed
  await usersCol.updateMany(
    {
      status: { $in: ['blocked', 'suspended'] },
      blockedUntil: { $lte: now },
    },
    {
      $set: {
        status: 'active',
        blockedReason: null,
        blockedUntil: null,
        blockedAt: null,
        blockedBy: null,
        updatedAt: now,
      },
    }
  );

  const filter: Record<string, unknown> = {};
  const roleFilter = String(options.role || '').trim().toLowerCase();
  if (roleFilter === 'user' || roleFilter === 'creator' || roleFilter === 'admin') {
    filter.role = roleFilter;
  }
  const statusFilter = String(options.status || '').trim().toLowerCase();
  if (statusFilter === 'active' || statusFilter === 'suspended' || statusFilter === 'blocked') {
    filter.status = statusFilter;
  }
  const cleanQ = String(options.q || '').trim().replace(/^@+/, '');
  if (cleanQ) {
    const safeQ = assertSafeString(cleanQ, 'q');
    const rx = new RegExp(escapeRegexLiteral(safeQ), 'i');
    const orConds: Array<Record<string, unknown>> = [
      { name: rx },
      { email: rx },
      { username: rx },
      { publicUid: rx },
    ];
    if (/^\d+$/.test(safeQ)) {
      const numericId = Number(safeQ);
      if (Number.isSafeInteger(numericId) && numericId > 0) {
        orConds.push({ id: numericId });
      }
    }
    filter.$or = orConds;
  }

  const sortMode = String(options.sort || 'newest').trim().toLowerCase();
  const sortSpec: Record<string, 1 | -1> =
    sortMode === 'oldest'
      ? { createdAt: 1, id: 1 }
      : sortMode === 'name_asc'
        ? { name: 1, id: 1 }
        : sortMode === 'name_desc'
          ? { name: -1, id: -1 }
          : { createdAt: -1, id: -1 };

  const allMatched = await usersCol.find(filter).sort(sortSpec).toArray();
  const total = allMatched.length;

  let pagedUsers = allMatched;
  if (options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0) {
    const safeLimit = Math.min(500, Math.max(1, Math.trunc(options.limit)));
    const safePage =
      options.page !== undefined && Number.isFinite(options.page) && options.page > 0
        ? Math.trunc(options.page)
        : 1;
    const start = (safePage - 1) * safeLimit;
    pagedUsers = allMatched.slice(start, start + safeLimit);
  }

  if (pagedUsers.length === 0) {
    return { rows: [], total };
  }

  const userIds = pagedUsers.map((u) => u.id);
  const [profileDocs, creatorDocs] = await Promise.all([
    profilesCol.find({ userId: { $in: userIds } }).toArray(),
    creatorProfilesCol.find({ userId: { $in: userIds } }).toArray(),
  ]);

  const profileMap = new Map<number, UserProfileDoc>();
  for (const p of profileDocs) {
    profileMap.set(p.userId, p);
  }
  const creatorMap = new Map<number, CreatorProfileDoc>();
  for (const cp of creatorDocs) {
    creatorMap.set(cp.userId, cp);
  }

  const rows: AdminUsersDirectoryRow[] = pagedUsers.map((u) => {
    const p = profileMap.get(u.id);
    const cp = creatorMap.get(u.id);
    return {
      id: u.id,
      publicUid: u.publicUid ?? null,
      username: u.username ?? null,
      email: u.email,
      name: u.name,
      role: u.role,
      status: u.status,
      blockedReason: u.blockedReason ?? null,
      blockedUntil: u.blockedUntil ?? null,
      blockedAt: u.blockedAt ?? null,
      emailVerified: Boolean(u.emailVerified),
      createdAt: u.createdAt,
      state: p?.state ?? null,
      country: p?.country ?? null,
      occupationRole: p?.occupationRole ?? null,
      displayName: cp?.displayName ?? null,
      verified: cp ? Boolean(cp.verified) : null,
      customCommissionRate:
        cp && cp.customCommissionRateBps !== null && cp.customCommissionRateBps !== undefined
          ? (cp.customCommissionRateBps / 100).toFixed(2)
          : null,
      totalSales: cp ? Number(cp.totalSales ?? 0) : null,
      totalEarningsInr: null,
      availableBalanceInr: null,
      withdrawnAmountInr: null,
    };
  });

  return { rows, total };
}

