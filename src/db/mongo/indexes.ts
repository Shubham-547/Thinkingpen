import type { Db, Document, IndexDirection } from 'mongodb';
import {
  ALL_MONGO_COLLECTION_NAMES,
  MONGO_COLLECTIONS,
  MONGO_COLLECTION_METADATA,
  type MongoCollectionName,
} from './collections.ts';

/**
 * Centralized MongoDB Atlas Index Definitions (All 47 Collections)
 *
 * - Pure declarative registry: importing this file NEVER creates indexes on Atlas.
 * - Preserves all 30 PostgreSQL unique constraints, 80+ query indexes,
 *   partial unique indexes, and Atlas M0 Free-tier TTL retention policies.
 * - Optimized for Atlas M0 (512 MB storage limit): no redundant duplicate indexes.
 */

export interface MongoIndexSpec {
  collection: MongoCollectionName;
  name: string;
  keys: Record<string, IndexDirection>;
  unique?: boolean;
  partialFilterExpression?: Document;
  expireAfterSeconds?: number;
  reason: string;
}

const idIdx = (collection: MongoCollectionName): MongoIndexSpec => ({
  collection,
  name: `uq_${collection}_id`,
  keys: { id: 1 },
  unique: true,
  reason: 'Dual-ID compatibility: enforces unique positive integer id matching PostgreSQL serial PK.',
});

const integerIdIndexes: MongoIndexSpec[] = ALL_MONGO_COLLECTION_NAMES.filter(
  (name) => MONGO_COLLECTION_METADATA[name].usesIntegerSequenceId
).map(idIdx);

export const MONGO_INDEX_DEFINITIONS: readonly MongoIndexSpec[] = [
  ...integerIdIndexes,

  // ===== Users & Auth =====
  {
    collection: MONGO_COLLECTIONS.users,
    name: 'uq_users_uid',
    keys: { uid: 1 },
    unique: true,
    reason: 'Unique Firebase/platform UID lookup during auth verification.',
  },
  {
    collection: MONGO_COLLECTIONS.users,
    name: 'uq_users_email_lower',
    keys: { emailLower: 1 },
    unique: true,
    reason: 'Case-insensitive unique email enforcement without full scan.',
  },
  {
    collection: MONGO_COLLECTIONS.users,
    name: 'uq_users_public_uid',
    keys: { publicUid: 1 },
    unique: true,
    partialFilterExpression: { publicUid: { $type: 'string' } },
    reason: 'Unique 10-digit public UID when assigned.',
  },
  {
    collection: MONGO_COLLECTIONS.users,
    name: 'uq_users_username_lower',
    keys: { usernameLower: 1 },
    unique: true,
    partialFilterExpression: { usernameLower: { $type: 'string' } },
    reason: 'Case-insensitive unique handle enforcement when assigned.',
  },
  {
    collection: MONGO_COLLECTIONS.users,
    name: 'idx_users_role_status',
    keys: { role: 1, status: 1 },
    reason: 'Admin user filters and active creator/admin lookups.',
  },

  {
    collection: MONGO_COLLECTIONS.userProfiles,
    name: 'uq_user_profiles_user_id',
    keys: { userId: 1 },
    unique: true,
    reason: '1:1 relationship between user and user_profile.',
  },
  {
    collection: MONGO_COLLECTIONS.creatorProfiles,
    name: 'uq_creator_profiles_user_id',
    keys: { userId: 1 },
    unique: true,
    reason: '1:1 relationship between user and creator_profile.',
  },
  {
    collection: MONGO_COLLECTIONS.creatorProfiles,
    name: 'idx_creator_profiles_directory',
    keys: { followerCount: -1, totalSales: -1 },
    reason: 'Public creator directory ordering by followers and total sales.',
  },

  {
    collection: MONGO_COLLECTIONS.pendingSignups,
    name: 'uq_pending_signups_token',
    keys: { pendingToken: 1 },
    unique: true,
    reason: 'Unique OTP signup session lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.pendingSignups,
    name: 'idx_pending_signups_email_status_ver',
    keys: { emailLower: 1, status: 1, attemptVersion: -1 },
    reason: 'Latest OTP attempt sequencing per email.',
  },
  {
    collection: MONGO_COLLECTIONS.pendingSignups,
    name: 'idx_pending_signups_status_expires',
    keys: { status: 1, otpExpiresAt: 1 },
    reason: 'Cleanup of expired pending signups.',
  },

  {
    collection: MONGO_COLLECTIONS.authTokens,
    name: 'uq_auth_tokens_token',
    keys: { token: 1 },
    unique: true,
    reason: 'Unique email verification/auth token lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.authTokens,
    name: 'idx_auth_tokens_user_type',
    keys: { userId: 1, type: 1 },
    reason: 'Lookup active tokens per user and purpose.',
  },

  {
    collection: MONGO_COLLECTIONS.passwordResetTokens,
    name: 'uq_password_reset_token_hash',
    keys: { tokenHash: 1 },
    unique: true,
    reason: 'SHA-256 reset token single-use lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.passwordResetTokens,
    name: 'idx_password_reset_user',
    keys: { userId: 1 },
    reason: 'Invalidate unused reset tokens for a user.',
  },
  {
    collection: MONGO_COLLECTIONS.passwordResetTokens,
    name: 'ttl_password_reset_expires',
    keys: { expiresAt: 1 },
    expireAfterSeconds: 86_400,
    reason: 'TTL auto-cleanup 24h after token expiry (keeps Atlas M0 lean).',
  },

  // ===== Catalog & Content =====
  {
    collection: MONGO_COLLECTIONS.categories,
    name: 'uq_categories_name',
    keys: { name: 1 },
    unique: true,
    reason: 'Prevent duplicate category names.',
  },
  {
    collection: MONGO_COLLECTIONS.categories,
    name: 'uq_categories_slug',
    keys: { slug: 1 },
    unique: true,
    reason: 'Canonical category slug lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.categories,
    name: 'idx_categories_display_order',
    keys: { displayOrder: 1, name: 1 },
    reason: 'Ordered category navigation list.',
  },

  {
    collection: MONGO_COLLECTIONS.subjects,
    name: 'uq_subjects_slug',
    keys: { slug: 1 },
    unique: true,
    reason: 'Canonical subject slug lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.subjects,
    name: 'idx_subjects_category',
    keys: { categoryId: 1 },
    reason: 'Subjects scoped by parent category.',
  },

  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'uq_contents_slug',
    keys: { slug: 1 },
    unique: true,
    reason: 'Canonical publication URL lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_feed_latest',
    keys: { status: 1, deletedAt: 1, publishedAt: -1, id: -1 },
    reason: 'Public catalog latest feed & cursor pagination.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_feed_popular',
    keys: { status: 1, deletedAt: 1, viewsCount: -1, id: -1 },
    reason: 'Public catalog popular feed.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_feed_rating',
    keys: { status: 1, deletedAt: 1, avgRatingHundredths: -1, id: -1 },
    reason: 'Public catalog top-rated feed.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_feed_price',
    keys: { status: 1, deletedAt: 1, pricePaise: 1, id: -1 },
    reason: 'Public catalog price sorting.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_feed_cat_latest',
    keys: { status: 1, deletedAt: 1, categoryId: 1, publishedAt: -1, id: -1 },
    reason: 'Category-filtered latest feed.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_feed_subj_latest',
    keys: { status: 1, deletedAt: 1, subjectId: 1, publishedAt: -1, id: -1 },
    reason: 'Subject-filtered public catalog latest feed and cursor pagination.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_creator_public',
    keys: { creatorId: 1, status: 1, deletedAt: 1, visibility: 1, publishedAt: -1 },
    reason: 'Creator detail page published works lookup and directory counts.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_search_public',
    keys: { status: 1, deletedAt: 1, visibility: 1, viewsCount: -1 },
    reason: 'Public smart search catalog index loader excluding private and soft-deleted records.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_approved_trending',
    keys: { isFeatured: -1, viewsCount: -1, likesCount: -1, id: -1 },
    partialFilterExpression: { status: 'approved', deletedAt: null },
    reason: 'Homepage trending query (mirrors bootstrap.ts partial index).',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_creator_active',
    keys: { creatorId: 1, deletedAt: 1, updatedAt: -1 },
    reason: 'Creator Studio drafts/published/recycle bin listings.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_creator_status_updated',
    keys: { creatorId: 1, status: 1, deletedAt: 1, updatedAt: -1, id: -1 },
    reason: 'Active draft resume (GET /drafts/active) and status-scoped creator queries.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_creator_publish_key',
    keys: { creatorId: 1, clientPublishKey: 1 },
    partialFilterExpression: { clientPublishKey: { $type: 'string' }, deletedAt: null },
    reason: 'Idempotent content creation and publish replay detection.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_deleted_purge',
    keys: { deletedAt: 1, purgeAfter: 1 },
    partialFilterExpression: { deletedAt: { $type: 'date' } },
    reason: '15-day Recycle Bin expiration purge scan without full collection scan.',
  },
  {
    collection: MONGO_COLLECTIONS.contents,
    name: 'idx_contents_subject_type',
    keys: { subjectId: 1, contentType: 1 },
    reason: 'Subject and format filtering.',
  },

  {
    collection: MONGO_COLLECTIONS.contentFiles,
    name: 'idx_content_files_content_type',
    keys: { contentId: 1, fileType: 1 },
    reason: 'Fetch files/covers for a publication by type.',
  },
  {
    collection: MONGO_COLLECTIONS.contentFiles,
    name: 'idx_content_files_dedup',
    keys: { contentId: 1, sha256Hash: 1 },
    reason: 'Duplicate upload detection per publication.',
  },
  {
    collection: MONGO_COLLECTIONS.contentFiles,
    name: 'idx_content_files_s3_key',
    keys: { storageProvider: 1, storageKey: 1 },
    partialFilterExpression: { storageKey: { $type: 'string' } },
    reason: 'Cross-content S3/Tigris object reference check before safe deletion.',
  },
  {
    collection: MONGO_COLLECTIONS.contentFiles,
    name: 'idx_content_files_local_path',
    keys: { storageProvider: 1, storagePath: 1 },
    reason: 'Cross-content local storage reference check before safe deletion.',
  },
  {
    collection: MONGO_COLLECTIONS.contentFiles,
    name: 'idx_content_files_ext_url',
    keys: { contentId: 1, externalVideoUrl: 1 },
    partialFilterExpression: { externalVideoUrl: { $type: 'string' } },
    reason: 'Duplicate external reference/video link detection per publication.',
  },

  {
    collection: MONGO_COLLECTIONS.contentTags,
    name: 'idx_content_tags_content',
    keys: { contentId: 1 },
    reason: 'Fetch tags belonging to a publication.',
  },
  {
    collection: MONGO_COLLECTIONS.contentTags,
    name: 'idx_content_tags_tag',
    keys: { tag: 1 },
    reason: 'Search and filter publications by tag.',
  },

  {
    collection: MONGO_COLLECTIONS.copyrightDeclarations,
    name: 'uq_copyright_decl_content_type',
    keys: { contentId: 1, declarationType: 1 },
    unique: true,
    reason: 'One declaration record per content and policy type.',
  },
  {
    collection: MONGO_COLLECTIONS.copyrightDeclarations,
    name: 'idx_copyright_decl_creator',
    keys: { creatorId: 1 },
    reason: 'Creator compliance history lookup.',
  },

  // ===== Payments, Wallets & Finance =====
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'uq_payments_provider_order_id',
    keys: { providerOrderId: 1 },
    unique: true,
    reason: 'Prevents duplicate gateway orders.',
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'uq_payments_provider_payment_id',
    keys: { providerPaymentId: 1 },
    unique: true,
    partialFilterExpression: { providerPaymentId: { $type: 'string' } },
    reason: 'Prevents one gateway payment ID from settling multiple orders (preflight required).',
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'uq_payments_idempotency_key',
    keys: { idempotencyKey: 1 },
    unique: true,
    reason: 'Idempotent order creation protection.',
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'uq_payments_receipt_number',
    keys: { receiptNumber: 1 },
    unique: true,
    reason: 'Unique public receipt number.',
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'idx_payments_created',
    keys: { createdAt: -1 },
    reason: 'Admin transactions listing sorted newest first.',
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'idx_payments_user_created',
    keys: { userId: 1, createdAt: -1 },
    reason: 'Buyer payment history.',
  },
  {
    collection: MONGO_COLLECTIONS.payments,
    name: 'idx_payments_content_status_created',
    keys: { contentId: 1, status: 1, createdAt: -1 },
    reason: 'Creator content revenue analytics.',
  },

  {
    collection: MONGO_COLLECTIONS.purchases,
    name: 'uq_purchases_user_content',
    keys: { userId: 1, contentId: 1 },
    unique: true,
    reason: 'Prevents duplicate entitlements for same user & content.',
  },
  {
    collection: MONGO_COLLECTIONS.purchases,
    name: 'idx_purchases_content',
    keys: { contentId: 1 },
    reason: 'Sales count and entitlement checks per publication.',
  },
  {
    collection: MONGO_COLLECTIONS.purchases,
    name: 'idx_purchases_payment',
    keys: { paymentId: 1 },
    reason: 'Fast refund lookup and paymentId set_null cascade.',
  },
  {
    collection: MONGO_COLLECTIONS.purchases,
    name: 'idx_purchases_user_purchased',
    keys: { userId: 1, purchasedAt: -1 },
    reason: 'User dashboard purchases sorted newest first.',
  },

  {
    collection: MONGO_COLLECTIONS.commissionRecords,
    name: 'uq_commission_payment',
    keys: { paymentId: 1 },
    unique: true,
    reason: 'Enforces at most one commission record per payment (preflight required).',
  },
  {
    collection: MONGO_COLLECTIONS.commissionRecords,
    name: 'idx_commission_creator_status_created',
    keys: { creatorId: 1, status: 1, createdAt: -1 },
    reason: 'Creator earnings analytics.',
  },
  {
    collection: MONGO_COLLECTIONS.commissionRecords,
    name: 'idx_commission_content_status_created',
    keys: { contentId: 1, status: 1, createdAt: -1 },
    reason: 'Per-content earnings breakdown.',
  },

  {
    collection: MONGO_COLLECTIONS.creatorWallets,
    name: 'uq_creator_wallets_creator_id',
    keys: { creatorId: 1 },
    unique: true,
    reason: 'Exactly one wallet document per creator.',
  },

  {
    collection: MONGO_COLLECTIONS.withdrawals,
    name: 'idx_withdrawals_creator_created',
    keys: { creatorId: 1, createdAt: -1 },
    reason: 'Creator withdrawal history.',
  },
  {
    collection: MONGO_COLLECTIONS.withdrawals,
    name: 'idx_withdrawals_status_created',
    keys: { status: 1, createdAt: -1 },
    reason: 'Admin withdrawal moderation queue.',
  },

  {
    collection: MONGO_COLLECTIONS.transactions,
    name: 'idx_transactions_user_created',
    keys: { userId: 1, createdAt: -1 },
    reason: 'Buyer transaction ledger.',
  },
  {
    collection: MONGO_COLLECTIONS.transactions,
    name: 'idx_transactions_creator_created',
    keys: { creatorId: 1, createdAt: -1 },
    reason: 'Creator transaction ledger.',
  },
  {
    collection: MONGO_COLLECTIONS.transactions,
    name: 'idx_transactions_payment',
    keys: { paymentId: 1 },
    reason: 'Audit/refund lookup and paymentId set_null cascade.',
  },
  {
    collection: MONGO_COLLECTIONS.transactions,
    name: 'idx_transactions_withdrawal',
    keys: { withdrawalId: 1 },
    reason: 'Update ledger status on withdrawal reject/paid.',
  },

  // ===== Community & Engagement =====
  {
    collection: MONGO_COLLECTIONS.bookmarks,
    name: 'uq_bookmarks_user_content',
    keys: { userId: 1, contentId: 1 },
    unique: true,
    reason: 'One bookmark per user per publication.',
  },
  {
    collection: MONGO_COLLECTIONS.bookmarks,
    name: 'idx_bookmarks_user_created',
    keys: { userId: 1, createdAt: -1 },
    reason: 'User dashboard saved bookmarks ordered newest first.',
  },
  {
    collection: MONGO_COLLECTIONS.likes,
    name: 'uq_likes_user_content',
    keys: { userId: 1, contentId: 1 },
    unique: true,
    reason: 'Atomic one-like-per-user-per-content enforcement.',
  },
  {
    collection: MONGO_COLLECTIONS.likes,
    name: 'idx_likes_content_created',
    keys: { contentId: 1, createdAt: -1 },
    reason: 'Creator analytics time-series likes.',
  },
  {
    collection: MONGO_COLLECTIONS.comments,
    name: 'idx_comments_content_visible',
    keys: { contentId: 1, isHidden: 1, createdAt: -1 },
    reason: 'Visible comment thread listing.',
  },
  {
    collection: MONGO_COLLECTIONS.comments,
    name: 'idx_comments_parent',
    keys: { parentId: 1 },
    reason: 'Parent-child reply retrieval and parent comment delete cascade.',
  },
  {
    collection: MONGO_COLLECTIONS.reviews,
    name: 'uq_reviews_user_content',
    keys: { userId: 1, contentId: 1 },
    unique: true,
    reason: 'One review per user per publication.',
  },
  {
    collection: MONGO_COLLECTIONS.reviews,
    name: 'idx_reviews_content_visible',
    keys: { contentId: 1, isHidden: 1, createdAt: -1 },
    reason: 'Visible reviews listing.',
  },
  {
    collection: MONGO_COLLECTIONS.followers,
    name: 'uq_followers_pair',
    keys: { followerId: 1, creatorId: 1 },
    unique: true,
    reason: 'Prevent duplicate follow edges.',
  },
  {
    collection: MONGO_COLLECTIONS.followers,
    name: 'idx_followers_creator',
    keys: { creatorId: 1 },
    reason: 'Creator follower count & list.',
  },
  {
    collection: MONGO_COLLECTIONS.followers,
    name: 'idx_followers_follower_created',
    keys: { followerId: 1, createdAt: -1 },
    reason: 'User dashboard following creators list ordered newest first.',
  },
  {
    collection: MONGO_COLLECTIONS.notifications,
    name: 'idx_notifications_user_unread',
    keys: { userId: 1, isRead: 1, createdAt: -1 },
    reason: 'Unread notification badge & feed.',
  },
  {
    collection: MONGO_COLLECTIONS.notifications,
    name: 'idx_notifications_user_created',
    keys: { userId: 1, createdAt: -1 },
    reason: 'User dashboard notification history timeline.',
  },
  {
    collection: MONGO_COLLECTIONS.reports,
    name: 'idx_reports_status_created',
    keys: { status: 1, createdAt: -1 },
    reason: 'Admin moderation queue.',
  },

  // ===== Search, Tracking & Analytics =====
  {
    collection: MONGO_COLLECTIONS.contentEmbeddings,
    name: 'uq_content_embeddings_content_id',
    keys: { contentId: 1 },
    unique: true,
    reason: '1:1 semantic embedding record per publication.',
  },
  {
    collection: MONGO_COLLECTIONS.contentEmbeddings,
    name: 'idx_content_embeddings_model',
    keys: { embeddingModel: 1 },
    reason: 'Backfill/reindex check by embedding model version.',
  },
  {
    collection: MONGO_COLLECTIONS.userSearchHistory,
    name: 'idx_search_history_user_created',
    keys: { userId: 1, createdAt: -1 },
    reason: 'Recent search suggestions per user.',
  },
  {
    collection: MONGO_COLLECTIONS.userSearchHistory,
    name: 'idx_search_history_norm',
    keys: { normalizedQuery: 1 },
    reason: 'Popular search query aggregation.',
  },
  {
    collection: MONGO_COLLECTIONS.userSearchHistory,
    name: 'idx_search_history_user_id',
    keys: { userId: 1, id: 1 },
    reason: 'Ownership-scoped search history click updates and single-entry deletes.',
  },
  {
    collection: MONGO_COLLECTIONS.videoWatchProgress,
    name: 'uq_video_watch_user_content',
    keys: { userId: 1, contentId: 1 },
    unique: true,
    reason: 'Single watch progress document per user & video.',
  },
  {
    collection: MONGO_COLLECTIONS.videoWatchProgress,
    name: 'idx_video_watch_user_updated',
    keys: { userId: 1, updatedAt: -1 },
    reason: 'Continue-watching list.',
  },
  {
    collection: MONGO_COLLECTIONS.recommendationEvents,
    name: 'idx_rec_events_target_created',
    keys: { targetContentId: 1, createdAt: -1 },
    reason: 'CTR calculation per target publication.',
  },
  {
    collection: MONGO_COLLECTIONS.contentDownloads,
    name: 'idx_content_downloads_content_created',
    keys: { contentId: 1, createdAt: -1 },
    reason: 'Creator download analytics time-series.',
  },
  {
    collection: MONGO_COLLECTIONS.contentViewEvents,
    name: 'idx_content_view_events_content_created',
    keys: { contentId: 1, createdAt: -1 },
    reason: 'Creator view analytics time-series.',
  },
  {
    collection: MONGO_COLLECTIONS.contentViewSessions,
    name: 'uq_cvs_token_hash',
    keys: { sessionTokenHash: 1 },
    unique: true,
    reason: 'Unique view session token lookup.',
  },
  {
    collection: MONGO_COLLECTIONS.contentViewSessions,
    name: 'uq_cvs_visit_content_counted',
    keys: { visitKey: 1, contentId: 1 },
    unique: true,
    partialFilterExpression: { counted: true },
    reason: 'Partial unique constraint: guarantees at most 1 counted view per visit & content.',
  },
  {
    collection: MONGO_COLLECTIONS.contentViewSessions,
    name: 'ttl_cvs_last_ping',
    keys: { lastPingAt: 1 },
    expireAfterSeconds: 172_800,
    reason: 'TTL cleanup after 48h to keep Atlas M0 storage bounded.',
  },
  {
    collection: MONGO_COLLECTIONS.userActivitySessions,
    name: 'idx_activity_user_last_seen',
    keys: { userId: 1, lastSeenAt: -1 },
    reason: 'Admin user activity timeline.',
  },
  {
    collection: MONGO_COLLECTIONS.userActivitySessions,
    name: 'idx_activity_user_date',
    keys: { userId: 1, visitDate: 1 },
    reason: 'Daily activity summary.',
  },
  {
    collection: MONGO_COLLECTIONS.userDailyVisits,
    name: 'uq_user_daily_visit',
    keys: { userId: 1, visitDate: 1 },
    unique: true,
    reason: 'One daily visit rollup per user per IST date.',
  },
  {
    collection: MONGO_COLLECTIONS.userDailyVisits,
    name: 'idx_daily_visits_user_ym',
    keys: { userId: 1, visitYear: 1, visitMonth: 1 },
    reason: 'Monthly visit calendar lookup.',
  },

  // ===== Admin, Governance & History =====
  {
    collection: MONGO_COLLECTIONS.adminSettings,
    name: 'uq_admin_settings_key',
    keys: { key: 1 },
    unique: true,
    reason: 'Unique key-value platform configuration.',
  },
  {
    collection: MONGO_COLLECTIONS.auditLogs,
    name: 'idx_audit_logs_created',
    keys: { createdAt: -1 },
    reason: 'Admin audit log timeline.',
  },
  {
    collection: MONGO_COLLECTIONS.auditLogs,
    name: 'idx_audit_logs_entity_created',
    keys: { entityType: 1, entityId: 1, createdAt: -1 },
    reason: 'Entity history timeline in GET /api/admin/history/:id and creator audit backfill.',
  },
  {
    collection: MONGO_COLLECTIONS.contactMessages,
    name: 'idx_contact_messages_status_created',
    keys: { status: 1, createdAt: -1 },
    reason: 'Contact inquiry triage ordering by status and submission date.',
  },
  {
    collection: MONGO_COLLECTIONS.deletedAccountLogs,
    name: 'idx_deleted_accounts_email',
    keys: { deletedUserEmail: 1, deletedAt: -1 },
    reason: 'Login lookup explaining permanently deleted accounts.',
  },
  {
    collection: MONGO_COLLECTIONS.deletedAccountLogs,
    name: 'idx_deleted_accounts_date',
    keys: { deletedAt: -1 },
    reason: 'Chronological admin deleted accounts ledger (GET /api/admin/deleted-accounts).',
  },
  {
    collection: MONGO_COLLECTIONS.creatorContentHistory,
    name: 'idx_creator_history_creator_created',
    keys: { creatorId: 1, createdAt: -1 },
    reason: 'Creator recycle bin and edit history timeline.',
  },
  {
    collection: MONGO_COLLECTIONS.creatorContentHistory,
    name: 'idx_creator_history_content_created',
    keys: { contentId: 1, createdAt: 1 },
    reason: 'Chronological content timeline lookup in GET /api/creator/pending/:id.',
  },

  // ===== Monitoring (Environment-Scoped + Atlas M0 TTLs) =====
  {
    collection: MONGO_COLLECTIONS.monitoringSystemSnapshots,
    name: 'idx_mon_snap_env_recorded',
    keys: { environment: 1, recordedAt: -1 },
    reason: 'Environment-isolated time-series snapshot reads.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringSystemSnapshots,
    name: 'ttl_mon_snap_7d',
    keys: { recordedAt: 1 },
    expireAfterSeconds: 7 * 86_400,
    reason: '7-day TTL retention policy for Atlas M0 free tier.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringTelemetryRollups,
    name: 'uq_mon_rollup_env_bucket',
    keys: { environment: 1, bucketHour: 1, kind: 1, routeKey: 1, method: 1 },
    unique: true,
    reason: 'Idempotent hourly telemetry rollup upsert.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringTelemetryRollups,
    name: 'idx_mon_rollup_env_kind_hour',
    keys: { environment: 1, kind: 1, bucketHour: -1 },
    reason: 'Dashboard rollup queries by kind and time window.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringTelemetryRollups,
    name: 'ttl_mon_rollup_30d',
    keys: { bucketHour: 1 },
    expireAfterSeconds: 30 * 86_400,
    reason: '30-day TTL retention policy for Atlas M0 free tier.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringUserDailyUsage,
    name: 'uq_mon_user_daily_env_user_date',
    keys: { environment: 1, userId: 1, usageDate: 1 },
    unique: true,
    reason: 'Unique IST daily usage rollup per user and environment.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringUserDailyUsage,
    name: 'ttl_mon_user_daily_30d',
    keys: { updatedAt: 1 },
    expireAfterSeconds: 30 * 86_400,
    reason: '30-day TTL retention policy for Atlas M0 free tier.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringAlertRules,
    name: 'uq_mon_alert_rules_env_key',
    keys: { environment: 1, ruleKey: 1 },
    unique: true,
    reason: 'Unique alert rule per environment.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringAlertEvents,
    name: 'idx_mon_alerts_env_status_created',
    keys: { environment: 1, status: 1, createdAt: -1 },
    reason: 'Open/acknowledged alert listing.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringAlertEvents,
    name: 'idx_mon_alerts_env_rule_status',
    keys: { environment: 1, ruleKey: 1, status: 1 },
    reason: 'Alert deduplication per active rule.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringLogs,
    name: 'idx_mon_logs_env_created',
    keys: { environment: 1, createdAt: -1 },
    reason: 'Log timeline query.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringLogs,
    name: 'idx_mon_logs_env_sev_svc',
    keys: { environment: 1, severity: 1, service: 1 },
    reason: 'Log filtering by severity and service.',
  },
  {
    collection: MONGO_COLLECTIONS.monitoringLogs,
    name: 'ttl_mon_logs_14d',
    keys: { createdAt: 1 },
    expireAfterSeconds: 14 * 86_400,
    reason: '14-day TTL retention policy for Atlas M0 free tier.',
  },
];

export const FINANCE_COLLECTION_NAMES: ReadonlySet<MongoCollectionName> = new Set([
  MONGO_COLLECTIONS.payments,
  MONGO_COLLECTIONS.purchases,
  MONGO_COLLECTIONS.commissionRecords,
  MONGO_COLLECTIONS.creatorWallets,
  MONGO_COLLECTIONS.withdrawals,
  MONGO_COLLECTIONS.transactions,
]);

export interface DuplicateGroupSample {
  key: Record<string, unknown>;
  count: number;
  ids: Array<number | string>;
}

export interface BlockedUniqueIndexReport {
  collection: MongoCollectionName;
  indexName: string;
  keyFields: string[];
  duplicateGroupCount: number;
  emptyStringAnomalyCount: number;
  sampleGroups: DuplicateGroupSample[];
  emptyStringSampleIds: Array<number | string>;
}

export interface FinanceUniquePreflightResult {
  ok: boolean;
  checkedIndexes: string[];
  blockedIndexes: BlockedUniqueIndexReport[];
}

export class FinanceUniqueIndexPreflightError extends Error {
  readonly report: FinanceUniquePreflightResult;
  constructor(report: FinanceUniquePreflightResult) {
    const names = report.blockedIndexes.map((b) => `${b.collection}.${b.indexName}`).join(', ');
    super(
      `Finance unique index preflight blocked index creation due to duplicate or invalid keys: ${names}. No financial records were modified.`
    );
    this.name = 'FinanceUniqueIndexPreflightError';
    this.report = report;
  }
}

/**
 * Read-only duplicate & empty-string preflight executed BEFORE creating unique finance indexes.
 * Never deletes, modifies, or merges any financial records automatically.
 */
export async function preflightFinanceUniqueIndexes(
  db: Db,
  options: { onlyCollections?: MongoCollectionName[] } = {}
): Promise<FinanceUniquePreflightResult> {
  const allowSet = options.onlyCollections ? new Set(options.onlyCollections) : null;
  const specs = MONGO_INDEX_DEFINITIONS.filter(
    (s) =>
      s.unique &&
      FINANCE_COLLECTION_NAMES.has(s.collection) &&
      (!allowSet || allowSet.has(s.collection))
  );

  const checkedIndexes: string[] = [];
  const blockedIndexes: BlockedUniqueIndexReport[] = [];

  for (const spec of specs) {
    const keyFields = Object.keys(spec.keys);
    checkedIndexes.push(`${spec.collection}.${spec.name}`);
    const col = db.collection(spec.collection);

    const groupId: Record<string, string> = {};
    for (const f of keyFields) groupId[f] = `$${f}`;

    const pipeline: Document[] = [];
    if (spec.partialFilterExpression) {
      pipeline.push({ $match: spec.partialFilterExpression });
    }
    pipeline.push(
      { $group: { _id: groupId, count: { $sum: 1 }, ids: { $push: '$id' } } },
      { $match: { count: { $gt: 1 } } },
      { $sort: { count: -1 } }
    );

    const dupRows = (await col.aggregate(pipeline).toArray()) as Array<{
      _id: Record<string, unknown>;
      count: number;
      ids: Array<number | string>;
    }>;

    let emptyStringAnomalyCount = 0;
    let emptyStringSampleIds: Array<number | string> = [];
    if (
      spec.collection === MONGO_COLLECTIONS.payments &&
      spec.name === 'uq_payments_provider_payment_id'
    ) {
      const empties = (await col
        .find({ providerPaymentId: '' }, { projection: { _id: 0, id: 1 } })
        .limit(25)
        .toArray()) as unknown as Array<{ id: number | string }>;
      emptyStringAnomalyCount = empties.length;
      emptyStringSampleIds = empties.map((e) => e.id);
    }

    if (dupRows.length > 0 || emptyStringAnomalyCount > 0) {
      blockedIndexes.push({
        collection: spec.collection,
        indexName: spec.name,
        keyFields,
        duplicateGroupCount: dupRows.length,
        emptyStringAnomalyCount,
        sampleGroups: dupRows.slice(0, 25).map((r) => ({
          key: r._id,
          count: r.count,
          ids: r.ids.slice(0, 25),
        })),
        emptyStringSampleIds,
      });
    }
  }

  return {
    ok: blockedIndexes.length === 0,
    checkedIndexes,
    blockedIndexes,
  };
}

export interface UniqueIndexAuditEntry {
  collection: MongoCollectionName;
  indexName: string;
  field: string;
  duplicateGroupCount: number;
  caseInsensitiveCollisionCount: number;
  emptyStringCount: number;
  nullCount: number;
  missingCount: number;
  sampleDuplicateIds: Array<number | string>;
  sampleEmptyStringIds: Array<number | string>;
  sampleCaseCollisionIds: Array<number | string>;
  sampleNullIds: Array<number | string>;
  sampleMissingIds: Array<number | string>;
}

export interface AllUniquePreflightResult {
  ok: boolean;
  checkedTargets: string[];
  blockedTargets: UniqueIndexAuditEntry[];
  details: UniqueIndexAuditEntry[];
}

export class AllUniqueIndexPreflightError extends Error {
  readonly report: AllUniquePreflightResult;
  constructor(report: AllUniquePreflightResult) {
    const names = report.blockedTargets.map((b) => `${b.collection}.${b.indexName}`).join(', ');
    super(
      `Unique index preflight blocked index creation due to duplicate, case-colliding, or empty-string keys: ${names}. No records were modified.`
    );
    this.name = 'AllUniqueIndexPreflightError';
    this.report = report;
  }
}

interface PreflightTargetSpec {
  collection: MongoCollectionName;
  indexName: string;
  field: string;
  rejectEmptyString: boolean;
  checkCaseInsensitiveField?: string;
}

const AUDIT_UNIQUE_TARGETS: PreflightTargetSpec[] = [
  {
    collection: MONGO_COLLECTIONS.payments,
    indexName: 'uq_payments_provider_payment_id',
    field: 'providerPaymentId',
    rejectEmptyString: true,
  },
  {
    collection: MONGO_COLLECTIONS.commissionRecords,
    indexName: 'uq_commission_records_payment_id',
    field: 'paymentId',
    rejectEmptyString: false,
  },
  {
    collection: MONGO_COLLECTIONS.users,
    indexName: 'uq_users_public_uid',
    field: 'publicUid',
    rejectEmptyString: true,
  },
  {
    collection: MONGO_COLLECTIONS.users,
    indexName: 'uq_users_username_lower',
    field: 'usernameLower',
    rejectEmptyString: true,
    checkCaseInsensitiveField: 'username',
  },
];

function extractIds(docs: Array<Record<string, unknown>>, max = 25): Array<number | string> {
  return docs
    .slice(0, max)
    .map((d) => (typeof d.id === 'number' || typeof d.id === 'string' ? d.id : String(d._id ?? '')))
    .filter((v) => v !== '');
}

/**
 * Read-only uniqueness preflight covering ALL 4 Step 5A audit targets:
 * 1. payments.providerPaymentId
 * 2. commission_records.paymentId
 * 3. users.publicUid
 * 4. users.usernameLower (including case-insensitive collisions on username even if usernameLower is missing)
 *
 * Returns redacted conflict reports (IDs & counts only — never emails, tokens, or secrets).
 * Never mutates, deletes, or merges records.
 */
export async function preflightAllUniqueIndexes(
  db: Db,
  options: { onlyCollections?: MongoCollectionName[]; sampleLimit?: number } = {}
): Promise<AllUniquePreflightResult> {
  const allowSet = options.onlyCollections ? new Set(options.onlyCollections) : null;
  const sampleLimit = Math.max(1, Math.min(50, options.sampleLimit ?? 25));
  const targets = AUDIT_UNIQUE_TARGETS.filter((t) => !allowSet || allowSet.has(t.collection));

  const checkedTargets: string[] = [];
  const details: UniqueIndexAuditEntry[] = [];
  const blockedTargets: UniqueIndexAuditEntry[] = [];

  for (const target of targets) {
    checkedTargets.push(`${target.collection}.${target.indexName}`);
    const col = db.collection(target.collection);
    const projection: Record<string, 1 | 0> = {
      _id: 0,
      id: 1,
      [target.field]: 1,
      ...(target.checkCaseInsensitiveField ? { [target.checkCaseInsensitiveField]: 1 } : {}),
    };
    const docs = (await col.find({}, { projection }).toArray()) as Array<Record<string, unknown>>;

    const valueBuckets = new Map<string, Array<number | string>>();
    const caseBuckets = new Map<string, Array<number | string>>();
    const emptyDocs: Array<Record<string, unknown>> = [];
    const nullDocs: Array<Record<string, unknown>> = [];
    const missingDocs: Array<Record<string, unknown>> = [];

    for (const doc of docs) {
      const hasField = Object.prototype.hasOwnProperty.call(doc, target.field);
      const val = doc[target.field];
      const docId =
        typeof doc.id === 'number' || typeof doc.id === 'string' ? doc.id : undefined;

      if (!hasField || val === undefined) {
        missingDocs.push(doc);
      } else if (val === null) {
        nullDocs.push(doc);
      } else if (typeof val === 'string' && val === '') {
        emptyDocs.push(doc);
      } else if (typeof val === 'string' || typeof val === 'number') {
        const key = `${typeof val}:${String(val)}`;
        const bucket = valueBuckets.get(key) ?? [];
        if (docId !== undefined) bucket.push(docId);
        valueBuckets.set(key, bucket);
      }

      if (target.checkCaseInsensitiveField) {
        const rawSource = doc[target.checkCaseInsensitiveField];
        const effective =
          typeof rawSource === 'string' && rawSource.trim() !== ''
            ? rawSource.trim().toLowerCase()
            : typeof val === 'string' && val.trim() !== ''
            ? val.trim().toLowerCase()
            : null;
        if (effective !== null) {
          const bucket = caseBuckets.get(effective) ?? [];
          if (docId !== undefined) bucket.push(docId);
          caseBuckets.set(effective, bucket);
        }
      }
    }

    let duplicateGroupCount = 0;
    const dupIds: Array<number | string> = [];
    for (const bucket of valueBuckets.values()) {
      if (bucket.length > 1) {
        duplicateGroupCount += 1;
        for (const id of bucket) {
          if (dupIds.length < sampleLimit && !dupIds.includes(id)) dupIds.push(id);
        }
      }
    }

    let caseInsensitiveCollisionCount = 0;
    const caseIds: Array<number | string> = [];
    for (const bucket of caseBuckets.values()) {
      if (bucket.length > 1) {
        caseInsensitiveCollisionCount += 1;
        for (const id of bucket) {
          if (caseIds.length < sampleLimit && !caseIds.includes(id)) caseIds.push(id);
        }
      }
    }

    const entry: UniqueIndexAuditEntry = {
      collection: target.collection,
      indexName: target.indexName,
      field: target.field,
      duplicateGroupCount,
      caseInsensitiveCollisionCount,
      emptyStringCount: emptyDocs.length,
      nullCount: nullDocs.length,
      missingCount: missingDocs.length,
      sampleDuplicateIds: dupIds,
      sampleEmptyStringIds: extractIds(emptyDocs, sampleLimit),
      sampleCaseCollisionIds: caseIds,
      sampleNullIds: extractIds(nullDocs, sampleLimit),
      sampleMissingIds: extractIds(missingDocs, sampleLimit),
    };

    details.push(entry);
    const hasBlockingConflict =
      entry.duplicateGroupCount > 0 ||
      entry.caseInsensitiveCollisionCount > 0 ||
      (target.rejectEmptyString && entry.emptyStringCount > 0);
    if (hasBlockingConflict) {
      blockedTargets.push(entry);
    }
  }

  return {
    ok: blockedTargets.length === 0,
    checkedTargets,
    blockedTargets,
    details,
  };
}

/**
 * Explicitly creates declared indexes on an authorized non-Production database.
 * NEVER called automatically on application startup. Defaults to dry-run.
 * Runs non-destructive preflight checks before creating unique finance and auth indexes.
 */
export async function ensureMongoIndexes(
  db: Db,
  options: { dryRun?: boolean; onlyCollections?: MongoCollectionName[] } = {}
): Promise<{ created: string[]; dryRun: boolean }> {
  const dryRun = options.dryRun !== false;
  const allowSet = options.onlyCollections ? new Set(options.onlyCollections) : null;
  const created: string[] = [];

  if (!dryRun) {
    const preflightTargets = MONGO_INDEX_DEFINITIONS.filter(
      (s) =>
        s.unique &&
        FINANCE_COLLECTION_NAMES.has(s.collection) &&
        (!allowSet || allowSet.has(s.collection))
    );
    if (preflightTargets.length > 0) {
      const preflight = await preflightFinanceUniqueIndexes(db, {
        onlyCollections: options.onlyCollections,
      });
      if (!preflight.ok) {
        throw new FinanceUniqueIndexPreflightError(preflight);
      }
    }

    const targetsUsers = !allowSet || allowSet.has(MONGO_COLLECTIONS.users);
    if (targetsUsers) {
      const authPreflight = await preflightAllUniqueIndexes(db, {
        onlyCollections: [MONGO_COLLECTIONS.users],
      });
      if (!authPreflight.ok) {
        throw new AllUniqueIndexPreflightError(authPreflight);
      }
    }
  }

  for (const spec of MONGO_INDEX_DEFINITIONS) {
    if (allowSet && !allowSet.has(spec.collection)) continue;
    if (!dryRun) {
      await db.collection(spec.collection).createIndex(spec.keys, {
        name: spec.name,
        ...(spec.unique ? { unique: true } : {}),
        ...(spec.partialFilterExpression ? { partialFilterExpression: spec.partialFilterExpression } : {}),
        ...(typeof spec.expireAfterSeconds === 'number'
          ? { expireAfterSeconds: spec.expireAfterSeconds }
          : {}),
      });
    }
    created.push(`${spec.collection}.${spec.name}`);
  }

  return { created, dryRun };
}

