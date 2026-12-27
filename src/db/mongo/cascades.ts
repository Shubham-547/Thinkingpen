import type { ClientSession, Db } from 'mongodb';
import { getMongoCollection } from './client.ts';
import { MONGO_COLLECTIONS, type MongoCollectionName } from './collections.ts';

/**
 * MongoDB Referential Integrity & Cascade Helper Registry
 *
 * Mirrors all 44 `ON DELETE CASCADE` and 26 `ON DELETE SET NULL` foreign-key
 * policies verified from src/db/schema.ts during STEP 1.
 *
 * Note: Defining this module does NOT execute any database operations.
 * Actual route wiring happens in STEP 3 and STEP 4.
 */

export interface MongoRelationshipRule {
  childCollection: MongoCollectionName;
  foreignField: string;
  parentCollection: MongoCollectionName;
  onDelete: 'cascade' | 'set_null';
}

export const MONGO_USER_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // CASCADE
  { childCollection: MONGO_COLLECTIONS.userProfiles, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.creatorProfiles, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.contents, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.payments, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.purchases, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.commissionRecords, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.creatorWallets, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.withdrawals, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.bookmarks, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.likes, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.comments, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.reviews, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.followers, foreignField: 'followerId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.followers, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.notifications, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.reports, foreignField: 'reporterId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.authTokens, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.userActivitySessions, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.userDailyVisits, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.creatorContentHistory, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.passwordResetTokens, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.userSearchHistory, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.videoWatchProgress, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.copyrightDeclarations, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.monitoringUserDailyUsage, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'cascade' },

  // SET NULL
  { childCollection: MONGO_COLLECTIONS.contents, foreignField: 'deletedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.withdrawals, foreignField: 'reviewedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.transactions, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.transactions, foreignField: 'creatorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.reports, foreignField: 'reviewedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.adminSettings, foreignField: 'updatedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.auditLogs, foreignField: 'actorId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.deletedAccountLogs, foreignField: 'deletedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.recommendationEvents, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.contentDownloads, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.contentViewEvents, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.contentViewSessions, foreignField: 'userId', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.monitoringAlertRules, foreignField: 'updatedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.monitoringAlertEvents, foreignField: 'acknowledgedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.monitoringAlertEvents, foreignField: 'resolvedBy', parentCollection: MONGO_COLLECTIONS.users, onDelete: 'set_null' },
];

export const MONGO_CONTENT_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // CASCADE
  { childCollection: MONGO_COLLECTIONS.contentFiles, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.contentTags, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.payments, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.purchases, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.commissionRecords, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.bookmarks, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.likes, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.comments, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.reviews, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.reports, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.contentEmbeddings, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.videoWatchProgress, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.recommendationEvents, foreignField: 'targetContentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.contentDownloads, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.contentViewEvents, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.copyrightDeclarations, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },
  { childCollection: MONGO_COLLECTIONS.contentViewSessions, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'cascade' },

  // SET NULL
  { childCollection: MONGO_COLLECTIONS.userActivitySessions, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.creatorContentHistory, foreignField: 'contentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.userSearchHistory, foreignField: 'clickedContentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'set_null' },
  { childCollection: MONGO_COLLECTIONS.recommendationEvents, foreignField: 'sourceContentId', parentCollection: MONGO_COLLECTIONS.contents, onDelete: 'set_null' },
];

export const MONGO_CATEGORY_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // CASCADE — src/db/schema.ts line 117
  { childCollection: MONGO_COLLECTIONS.subjects, foreignField: 'categoryId', parentCollection: MONGO_COLLECTIONS.categories, onDelete: 'cascade' },
  // SET NULL — src/db/schema.ts line 144
  { childCollection: MONGO_COLLECTIONS.contents, foreignField: 'categoryId', parentCollection: MONGO_COLLECTIONS.categories, onDelete: 'set_null' },
];

export const MONGO_SUBJECT_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // SET NULL — src/db/schema.ts line 145
  { childCollection: MONGO_COLLECTIONS.contents, foreignField: 'subjectId', parentCollection: MONGO_COLLECTIONS.subjects, onDelete: 'set_null' },
];

export const MONGO_CONTENT_FILE_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // SET NULL — src/db/schema.ts line 841 (`content_downloads.file_id`, NOT `content_view_sessions`)
  { childCollection: MONGO_COLLECTIONS.contentDownloads, foreignField: 'fileId', parentCollection: MONGO_COLLECTIONS.contentFiles, onDelete: 'set_null' },
];

export const MONGO_COMMENT_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // CASCADE — prevents orphaned child replies when a parent comment is permanently deleted
  { childCollection: MONGO_COLLECTIONS.comments, foreignField: 'parentId', parentCollection: MONGO_COLLECTIONS.comments, onDelete: 'cascade' },
];

// ===== Financial Cascade Rules (STEP 4 — Sub-Phase 4B) =====
// Strictly isolated from ordinary content/user deletes (content delete remains blocked with HTTP 409).

export const MONGO_PAYMENT_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // SET NULL — src/db/schema.ts line 296
  { childCollection: MONGO_COLLECTIONS.purchases, foreignField: 'paymentId', parentCollection: MONGO_COLLECTIONS.payments, onDelete: 'set_null' },
  // CASCADE — src/db/schema.ts line 313
  { childCollection: MONGO_COLLECTIONS.commissionRecords, foreignField: 'paymentId', parentCollection: MONGO_COLLECTIONS.payments, onDelete: 'cascade' },
  // SET NULL — src/db/schema.ts line 386
  { childCollection: MONGO_COLLECTIONS.transactions, foreignField: 'paymentId', parentCollection: MONGO_COLLECTIONS.payments, onDelete: 'set_null' },
];

export const MONGO_PURCHASE_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // SET NULL — src/db/schema.ts line 315
  { childCollection: MONGO_COLLECTIONS.commissionRecords, foreignField: 'purchaseId', parentCollection: MONGO_COLLECTIONS.purchases, onDelete: 'set_null' },
];

export const MONGO_WITHDRAWAL_DELETE_RULES: readonly MongoRelationshipRule[] = [
  // SET NULL — src/db/schema.ts line 387
  { childCollection: MONGO_COLLECTIONS.transactions, foreignField: 'withdrawalId', parentCollection: MONGO_COLLECTIONS.withdrawals, onDelete: 'set_null' },
];

/**
 * Applies cascade / set-null rules for a given parent integer ID within an active MongoDB session.
 */
async function applyRules(
  rules: readonly MongoRelationshipRule[],
  parentId: number,
  options: { db?: Db; session?: ClientSession }
): Promise<void> {
  const sessionOpt = options.session ? { session: options.session } : undefined;
  for (const rule of rules) {
    const col = getMongoCollection(rule.childCollection, options.db);
    if (rule.onDelete === 'cascade') {
      await col.deleteMany({ [rule.foreignField]: parentId }, sessionOpt);
    } else {
      await col.updateMany(
        { [rule.foreignField]: parentId },
        { $set: { [rule.foreignField]: null } },
        sessionOpt
      );
    }
  }
}

export async function applyContentDeleteCascades(
  contentId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_CONTENT_DELETE_RULES, contentId, options);
}

export async function applyUserDeleteCascades(
  userId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  const sessionOpt = options.session ? { session: options.session } : undefined;
  const contentsCol = getMongoCollection<{ id: number }>(MONGO_COLLECTIONS.contents, options.db);
  const ownedContents = await contentsCol
    .find({ creatorId: userId }, { projection: { id: 1 }, ...sessionOpt })
    .toArray();
  for (const content of ownedContents) {
    if (typeof content.id === 'number' && Number.isInteger(content.id) && content.id > 0) {
      await applyContentDeleteCascades(content.id, options);
    }
  }
  await applyRules(MONGO_USER_DELETE_RULES, userId, options);
}

export async function applyCategoryDeleteCascades(
  categoryId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_CATEGORY_DELETE_RULES, categoryId, options);
}

export async function applySubjectDeleteCascades(
  subjectId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_SUBJECT_DELETE_RULES, subjectId, options);
}

export async function applyContentFileDeleteCascades(
  fileId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_CONTENT_FILE_DELETE_RULES, fileId, options);
}

export async function applyCommentDeleteCascades(
  commentId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_COMMENT_DELETE_RULES, commentId, options);
}

export async function applyPaymentDeleteCascades(
  paymentId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_PAYMENT_DELETE_RULES, paymentId, options);
}

export async function applyPurchaseDeleteCascades(
  purchaseId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_PURCHASE_DELETE_RULES, purchaseId, options);
}

export async function applyWithdrawalDeleteCascades(
  withdrawalId: number,
  options: { db?: Db; session?: ClientSession } = {}
): Promise<void> {
  await applyRules(MONGO_WITHDRAWAL_DELETE_RULES, withdrawalId, options);
}
