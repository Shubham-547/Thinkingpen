import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// 1. Users (linked to Firebase Auth UID or platform email/password UID)
export const users = pgTable(
  'users',
  {
    id: serial('id').primaryKey(),
    uid: text('uid').notNull().unique(),
    publicUid: text('public_uid'), // 10-digit unique numeric UID assigned at account creation
    username: text('username'), // Unique user ID / handle (one name per user)
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash'),
    name: text('name').notNull(),
    role: text('role').notNull().default('user'), // 'user' | 'creator' | 'admin'
    status: text('status').notNull().default('active'), // 'active' | 'suspended' | 'blocked'
    blockedReason: text('blocked_reason'),
    blockedUntil: timestamp('blocked_until'), // null = permanent block; timestamp = timed block auto-expires
    blockedAt: timestamp('blocked_at'),
    blockedBy: integer('blocked_by'),
    emailVerified: boolean('email_verified').notNull().default(false),
    avatarUrl: text('avatar_url'),
    bio: text('bio'),
    sessionVersion: integer('session_version').notNull().default(1),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_users_role').on(table.role),
    index('idx_users_status').on(table.status),
    index('idx_users_public_uid').on(table.publicUid),
    index('idx_users_username').on(table.username),
  ]
);

// 2. User Profiles
export const userProfiles = pgTable('user_profiles', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  headline: text('headline'),
  institution: text('institution'),
  location: text('location'),
  state: text('state'),
  country: text('country'),
  occupationRole: text('occupation_role'), // e.g., School Student, College Student, Engineer, Doctor, Artist, Businessman
  gender: text('gender'), // Male | Female | Non-binary | Prefer not to say
  dateOfBirth: text('date_of_birth'), // YYYY-MM-DD
  profileCompleted: boolean('profile_completed').notNull().default(false),
  languagePreference: text('language_preference').default('English'),
  websiteUrl: text('website_url'),
  socialLinks: jsonb('social_links').$type<Record<string, string>>(),
  personalizationEnabled: boolean('personalization_enabled').notNull().default(true),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 3. Creator Profiles
export const creatorProfiles = pgTable('creator_profiles', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  displayName: text('display_name').notNull(),
  tagline: text('tagline'),
  expertise: text('expertise'),
  payoutMethod: text('payout_method').default('upi'), // 'upi' | 'bank_transfer'
  payoutDetails: jsonb('payout_details').$type<{
    upiId?: string;
    accountHolder?: string;
    accountNumber?: string;
    ifscCode?: string;
    bankName?: string;
  }>(),
  customCommissionRate: numeric('custom_commission_rate', { precision: 5, scale: 2 }),
  verified: boolean('verified').notNull().default(false),
  acceptedCreatorAgreement: boolean('accepted_creator_agreement').notNull().default(false),
  agreementAcceptedAt: timestamp('agreement_accepted_at'),
  totalSales: integer('total_sales').notNull().default(0),
  followerCount: integer('follower_count').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 4. Categories
export const categories = pgTable('categories', {
  id: serial('id').primaryKey(),
  name: text('name').notNull().unique(),
  slug: text('slug').notNull().unique(),
  description: text('description'),
  displayOrder: integer('display_order').notNull().default(0),
  isFeatured: boolean('is_featured').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 5. Subjects
export const subjects = pgTable(
  'subjects',
  {
    id: serial('id').primaryKey(),
    categoryId: integer('category_id')
      .references(() => categories.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    description: text('description'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_subjects_category').on(table.categoryId)]
);

// 6. Content Items
export const contents = pgTable(
  'contents',
  {
    id: serial('id').primaryKey(),
    creatorId: integer('creator_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull(),
    slug: text('slug').notNull().unique(),
    authorName: text('author_name'),
    publisherName: text('publisher_name'),
    shortDescription: text('short_description').notNull(),
    detailedDescriptionHtml: text('detailed_description_html'),
    bodyHtml: text('body_html'),
    previewHtml: text('preview_html'),
    coverImageUrl: text('cover_image_url'),
    categoryId: integer('category_id').references(() => categories.id, { onDelete: 'set null' }),
    subjectId: integer('subject_id').references(() => subjects.id, { onDelete: 'set null' }),
    language: text('language').notNull().default('English'),
    contentType: text('content_type').notNull(), // Canonical + legacy types supported
    classLevel: text('class_level'), // e.g. 'Class 7', 'Class 10', 'Class 12', 'BSc', 'JEE Main', 'GATE'
    chapter: text('chapter'),
    topic: text('topic'),
    chapterOrder: integer('chapter_order'),
    durationSeconds: integer('duration_seconds'),
    studyLabel: text('study_label'), // 'Full Chapter' | 'Exercise Solution' | 'Revision' | 'Practice' | 'Previous Year Questions'
    priceInr: numeric('price_inr', { precision: 10, scale: 2 }).notNull().default('0.00'),
    isFree: boolean('is_free').notNull().default(true),
    customCommissionRate: numeric('custom_commission_rate', { precision: 5, scale: 2 }),
    visibility: text('visibility').notNull().default('public'), // 'public' | 'members' | 'private'
    allowDownload: boolean('allow_download').notNull().default(true),
    allowComments: boolean('allow_comments').notNull().default(true),
    allowReviews: boolean('allow_reviews').notNull().default(true),
    wizardStep: integer('wizard_step').notNull().default(1),
    wizardMeta: jsonb('wizard_meta').$type<{
      ytDescription?: string;
      externalVideoTitle?: string;
      step3OwnershipOriginal?: boolean;
      step3OwnershipNoViolation?: boolean;
    }>(),
    clientPublishKey: text('client_publish_key'),
    status: text('status').notNull().default('draft'), // 'draft' | 'pending' | 'approved' | 'rejected' | 'removed' | 'deleted'
    previousStatus: text('previous_status'),
    deletedAt: timestamp('deleted_at'),
    deletedBy: integer('deleted_by').references(() => users.id, { onDelete: 'set null' }),
    purgeAfter: timestamp('purge_after'),
    rejectionReason: text('rejection_reason'),
    isFeatured: boolean('is_featured').notNull().default(false),
    ownershipConfirmed: boolean('ownership_confirmed').notNull().default(false),
    viewsCount: integer('views_count').notNull().default(0),
    downloadsCount: integer('downloads_count').notNull().default(0),
    likesCount: integer('likes_count').notNull().default(0),
    purchasesCount: integer('purchases_count').notNull().default(0),
    avgRating: numeric('avg_rating', { precision: 3, scale: 2 }).notNull().default('0.00'),
    reviewsCount: integer('reviews_count').notNull().default(0),
    readingTimeMins: integer('reading_time_mins').notNull().default(5),
    publishedAt: timestamp('published_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_contents_creator').on(table.creatorId),
    index('idx_contents_category').on(table.categoryId),
    index('idx_contents_subject').on(table.subjectId),
    index('idx_contents_status').on(table.status),
    index('idx_contents_type').on(table.contentType),
    index('idx_contents_deleted_at').on(table.deletedAt),
    // Composite indexes for cursor-based infinite scroll feeds & creator studio listings
    index('idx_contents_feed_latest').on(table.status, table.deletedAt, table.publishedAt, table.id),
    index('idx_contents_feed_popular').on(table.status, table.deletedAt, table.viewsCount, table.id),
    index('idx_contents_feed_rating').on(table.status, table.deletedAt, table.avgRating, table.id),
    index('idx_contents_feed_price').on(table.status, table.deletedAt, table.priceInr, table.id),
    index('idx_contents_feed_cat_latest').on(table.status, table.deletedAt, table.categoryId, table.publishedAt, table.id),
    index('idx_contents_creator_active').on(table.creatorId, table.deletedAt, table.updatedAt),
  ]
);

// 7. Content Files (protected PDFs, videos, attachments, thumbnails, direct object storage metadata)
export const contentFiles = pgTable(
  'content_files',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    fileType: text('file_type').notNull(), // 'pdf' | 'video' | 'document' | 'cover' | 'image' | 'link'
    originalName: text('original_name').notNull(),
    storagePath: text('storage_path').notNull(),
    storageProvider: text('storage_provider').notNull().default('local'), // 'local' | 's3' | 'external'
    storageKey: text('storage_key'),
    thumbPath: text('thumb_path'),
    sha256Hash: text('sha256_hash'),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    isPreview: boolean('is_preview').notNull().default(false),
    externalVideoUrl: text('external_video_url'),
    scanStatus: text('scan_status').notNull().default('clean'), // 'pending' | 'clean' | 'quarantined' | 'rejected'
    scanDetails: text('scan_details'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_content_files_content').on(table.contentId),
    index('idx_content_files_content_type').on(table.contentId, table.fileType),
    index('idx_content_files_dedup').on(table.contentId, table.sha256Hash),
  ]
);

// 8. Content Tags
export const contentTags = pgTable(
  'content_tags',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    tag: text('tag').notNull(),
  },
  (table) => [
    index('idx_content_tags_content').on(table.contentId),
    index('idx_content_tags_tag').on(table.tag),
  ]
);

// 9. Payments (Razorpay & modular gateway ledger)
export const payments = pgTable(
  'payments',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    provider: text('provider').notNull().default('razorpay'),
    mode: text('mode').notNull().default('sandbox'), // 'sandbox' | 'live'
    providerOrderId: text('provider_order_id').notNull().unique(),
    providerPaymentId: text('provider_payment_id'),
    providerSignature: text('provider_signature'),
    amountInr: numeric('amount_inr', { precision: 10, scale: 2 }).notNull(),
    currency: text('currency').notNull().default('INR'),
    status: text('status').notNull().default('created'), // 'created' | 'captured' | 'failed' | 'refunded'
    idempotencyKey: text('idempotency_key').notNull().unique(),
    receiptNumber: text('receipt_number').notNull().unique(),
    refundReason: text('refund_reason'),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_payments_user').on(table.userId),
    index('idx_payments_content').on(table.contentId),
    index('idx_payments_status').on(table.status),
    index('idx_payments_content_status_created').on(table.contentId, table.status, table.createdAt),
  ]
);

// 10. Purchases (entitlements)
export const purchases = pgTable(
  'purchases',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    paymentId: integer('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    pricePaidInr: numeric('price_paid_inr', { precision: 10, scale: 2 }).notNull(),
    status: text('status').notNull().default('active'), // 'active' | 'refunded'
    purchasedAt: timestamp('purchased_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_purchases_user_content').on(table.userId, table.contentId),
    index('idx_purchases_content').on(table.contentId),
  ]
);

// 11. Commission Records
export const commissionRecords = pgTable(
  'commission_records',
  {
    id: serial('id').primaryKey(),
    paymentId: integer('payment_id')
      .references(() => payments.id, { onDelete: 'cascade' })
      .notNull(),
    purchaseId: integer('purchase_id').references(() => purchases.id, { onDelete: 'set null' }),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    creatorId: integer('creator_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    grossAmountInr: numeric('gross_amount_inr', { precision: 10, scale: 2 }).notNull(),
    commissionRate: numeric('commission_rate', { precision: 5, scale: 2 }).notNull(),
    commissionSource: text('commission_source').notNull().default('platform'), // 'content' | 'creator' | 'platform'
    platformCommissionInr: numeric('platform_commission_inr', { precision: 10, scale: 2 }).notNull(),
    creatorEarningsInr: numeric('creator_earnings_inr', { precision: 10, scale: 2 }).notNull(),
    status: text('status').notNull().default('credited'), // 'credited' | 'reversed'
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_commission_creator').on(table.creatorId),
    index('idx_commission_payment').on(table.paymentId),
    index('idx_commission_status_created').on(table.status, table.createdAt),
    index('idx_commission_creator_status_created').on(table.creatorId, table.status, table.createdAt),
    index('idx_commission_content_status_created').on(table.contentId, table.status, table.createdAt),
  ]
);

// 12. Creator Wallets
export const creatorWallets = pgTable('creator_wallets', {
  id: serial('id').primaryKey(),
  creatorId: integer('creator_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  totalEarningsInr: numeric('total_earnings_inr', { precision: 12, scale: 2 }).notNull().default('0.00'),
  pendingEarningsInr: numeric('pending_earnings_inr', { precision: 12, scale: 2 }).notNull().default('0.00'),
  availableBalanceInr: numeric('available_balance_inr', { precision: 12, scale: 2 }).notNull().default('0.00'),
  withdrawnAmountInr: numeric('withdrawn_amount_inr', { precision: 12, scale: 2 }).notNull().default('0.00'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 13. Withdrawals
export const withdrawals = pgTable(
  'withdrawals',
  {
    id: serial('id').primaryKey(),
    creatorId: integer('creator_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    amountInr: numeric('amount_inr', { precision: 12, scale: 2 }).notNull(),
    payoutMethod: text('payout_method').notNull(), // 'upi' | 'bank_transfer'
    payoutDetails: jsonb('payout_details').$type<Record<string, string>>(),
    status: text('status').notNull().default('pending'), // 'pending' | 'approved' | 'rejected' | 'paid'
    adminNote: text('admin_note'),
    payoutReference: text('payout_reference'),
    reviewedBy: integer('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at'),
    paidAt: timestamp('paid_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_withdrawals_creator').on(table.creatorId),
    index('idx_withdrawals_status').on(table.status),
    index('idx_withdrawals_status_created').on(table.status, table.createdAt),
  ]
);

// 14. Ledger Transactions
export const transactions = pgTable(
  'transactions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    creatorId: integer('creator_id').references(() => users.id, { onDelete: 'set null' }),
    paymentId: integer('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    withdrawalId: integer('withdrawal_id').references(() => withdrawals.id, { onDelete: 'set null' }),
    type: text('type').notNull(), // 'purchase' | 'creator_earning' | 'platform_commission' | 'withdrawal' | 'refund'
    amountInr: numeric('amount_inr', { precision: 12, scale: 2 }).notNull(),
    direction: text('direction').notNull(), // 'credit' | 'debit'
    description: text('description').notNull(),
    status: text('status').notNull().default('completed'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_transactions_user').on(table.userId),
    index('idx_transactions_creator').on(table.creatorId),
    index('idx_transactions_type').on(table.type),
  ]
);

// 15. Bookmarks
export const bookmarks = pgTable(
  'bookmarks',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('uq_bookmarks_user_content').on(table.userId, table.contentId)]
);

// 16. Likes
export const likes = pgTable(
  'likes',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_likes_user_content').on(table.userId, table.contentId),
    index('idx_likes_content_created').on(table.contentId, table.createdAt),
  ]
);

// 17. Comments & Replies
export const comments = pgTable(
  'comments',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    parentId: integer('parent_id'),
    body: text('body').notNull(),
    isHidden: boolean('is_hidden').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_comments_content').on(table.contentId),
    index('idx_comments_content_visible').on(table.contentId, table.isHidden, table.createdAt),
  ]
);

// 18. Ratings & Reviews
export const reviews = pgTable(
  'reviews',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    rating: integer('rating').notNull(), // 1..5
    title: text('title'),
    body: text('body').notNull(),
    isVerifiedPurchase: boolean('is_verified_purchase').notNull().default(false),
    isHidden: boolean('is_hidden').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_reviews_user_content').on(table.userId, table.contentId),
    index('idx_reviews_content').on(table.contentId),
    index('idx_reviews_content_visible').on(table.contentId, table.isHidden, table.createdAt),
  ]
);

// 19. Followers
export const followers = pgTable(
  'followers',
  {
    id: serial('id').primaryKey(),
    followerId: integer('follower_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    creatorId: integer('creator_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_followers_pair').on(table.followerId, table.creatorId),
    index('idx_followers_creator').on(table.creatorId),
  ]
);

// 20. Notifications
export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    type: text('type').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    link: text('link'),
    isRead: boolean('is_read').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_notifications_user').on(table.userId),
    index('idx_notifications_user_unread').on(table.userId, table.isRead, table.createdAt),
  ]
);

// 21. Reports & Copyright Complaints
export const reports = pgTable(
  'reports',
  {
    id: serial('id').primaryKey(),
    reporterId: integer('reporter_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    reportType: text('report_type').notNull().default('inappropriate'), // 'inappropriate' | 'copyright' | 'spam' | 'other'
    reason: text('reason').notNull(),
    details: text('details'),
    copyrightProof: text('copyright_proof'),
    status: text('status').notNull().default('open'), // 'open' | 'reviewing' | 'resolved' | 'dismissed'
    resolutionNote: text('resolution_note'),
    reviewedBy: integer('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [index('idx_reports_status').on(table.status)]
);

// 22. Admin Settings (platform commission, minimum withdrawal, site branding, announcements)
export const adminSettings = pgTable('admin_settings', {
  id: serial('id').primaryKey(),
  key: text('key').notNull().unique(),
  value: text('value').notNull(),
  description: text('description'),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 23. Audit Logs
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    actorId: integer('actor_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_audit_logs_created').on(table.createdAt)]
);

// 24. Auth Tokens (Email Verification & Password Reset)
export const authTokens = pgTable(
  'auth_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    token: text('token').notNull().unique(),
    type: text('type').notNull(), // 'email_verify' | 'password_reset'
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('idx_auth_tokens_user_type').on(table.userId, table.type)]
);

// 25. Contact Inquiries
export const contactMessages = pgTable('contact_messages', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull(),
  subject: text('subject').notNull(),
  message: text('message').notNull(),
  status: text('status').notNull().default('new'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 26. User Activity & Content Viewing Sessions (Admin Digital Tracking)
export const userActivitySessions = pgTable(
  'user_activity_sessions',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id').references(() => contents.id, { onDelete: 'set null' }),
    pagePath: text('page_path').notNull(),
    pageTitle: text('page_title'),
    durationSeconds: integer('duration_seconds').notNull().default(0),
    visitDate: text('visit_date').notNull(), // YYYY-MM-DD
    startedAt: timestamp('started_at').defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_activity_user_last_seen').on(table.userId, table.lastSeenAt),
    index('idx_activity_user_content').on(table.userId, table.contentId),
    index('idx_activity_user_date').on(table.userId, table.visitDate),
  ]
);

// 27. User Daily Visits (Day / Month / Year Visit Calendar)
export const userDailyVisits = pgTable(
  'user_daily_visits',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    visitDate: text('visit_date').notNull(), // YYYY-MM-DD
    visitYear: integer('visit_year').notNull(),
    visitMonth: integer('visit_month').notNull(), // 1..12
    visitDay: integer('visit_day').notNull(), // 1..31
    pageViews: integer('page_views').notNull().default(1),
    totalSeconds: integer('total_seconds').notNull().default(0),
    firstSeenAt: timestamp('first_seen_at').defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_user_daily_visit').on(table.userId, table.visitDate),
    index('idx_daily_visits_user_ym').on(table.userId, table.visitYear, table.visitMonth),
  ]
);

// 28. Permanently Deleted Accounts Audit & Email Dispatch Log
export const deletedAccountLogs = pgTable(
  'deleted_account_logs',
  {
    id: serial('id').primaryKey(),
    deletedUserEmail: text('deleted_user_email').notNull(),
    deletedUserName: text('deleted_user_name').notNull(),
    deletedPublicUid: text('deleted_public_uid'),
    deletedUsername: text('deleted_username'),
    deletedRole: text('deleted_role'),
    reason: text('reason').notNull(),
    deletedBy: integer('deleted_by').references(() => users.id, { onDelete: 'set null' }),
    emailSent: boolean('email_sent').notNull().default(false),
    emailStatusNote: text('email_status_note'),
    deletedAt: timestamp('deleted_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_deleted_accounts_email').on(table.deletedUserEmail),
    index('idx_deleted_accounts_date').on(table.deletedAt),
  ]
);

// 29. Creator Content Activity & 15-Day Recycle Bin History
export const creatorContentHistory = pgTable(
  'creator_content_history',
  {
    id: serial('id').primaryKey(),
    creatorId: integer('creator_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id').references(() => contents.id, { onDelete: 'set null' }),
    action: text('action').notNull(), // 'created' | 'updated' | 'deleted' | 'recovered' | 'permanently_deleted' | 'auto_purged'
    contentTitle: text('content_title').notNull(),
    contentType: text('content_type').notNull(),
    authorName: text('author_name'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_creator_history_creator').on(table.creatorId),
    index('idx_creator_history_created').on(table.createdAt),
  ]
);

// 30. Pending Signups & Email OTP Verification (Accounts are ONLY created after OTP verification)
export const pendingSignups = pgTable(
  'pending_signups',
  {
    id: serial('id').primaryKey(),
    pendingToken: text('pending_token').notNull().unique(),
    email: text('email').notNull(),
    username: text('username'),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull().default('user'),
    profilePayload: jsonb('profile_payload').$type<Record<string, string | null>>(),
    otpHash: text('otp_hash').notNull(),
    otpExpiresAt: timestamp('otp_expires_at').notNull(),
    attemptsCount: integer('attempts_count').notNull().default(0),
    resendCount: integer('resend_count').notNull().default(0),
    lastSentAt: timestamp('last_sent_at').defaultNow().notNull(),
    status: text('status').notNull().default('pending'), // 'pending' | 'verified' | 'expired' | 'locked' | 'superseded'
    clientAttemptId: text('client_attempt_id'),
    attemptVersion: integer('attempt_version').notNull().default(1),
    verifiedAt: timestamp('verified_at'),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_pending_signups_email').on(table.email),
    index('idx_pending_signups_email_status_ver').on(table.email, table.status, table.attemptVersion),
    index('idx_pending_signups_status_expires').on(table.status, table.otpExpiresAt),
    index('idx_pending_signups_created').on(table.createdAt),
  ]
);

// 31. Password Reset Tokens (SHA-256 hashed, single-use, 15-minute expiry)
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at').notNull(),
    usedAt: timestamp('used_at'),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_password_reset_tokens_user').on(table.userId),
    index('idx_password_reset_tokens_expires').on(table.expiresAt),
  ]
);

// 32. Content Embeddings & Semantic Index (JSONB vector storage — zero PG extension dependency)
export const contentEmbeddings = pgTable(
  'content_embeddings',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    metadataHash: text('metadata_hash').notNull(),
    embeddingModel: text('embedding_model').notNull().default('local-edu-v1'),
    dimensions: integer('dimensions').notNull().default(128),
    vectorJson: jsonb('vector_json').$type<number[]>().notNull(),
    fallbackVectorJson: jsonb('fallback_vector_json').$type<number[]>(),
    normalizedDoc: text('normalized_doc').notNull(),
    extractedMeta: jsonb('extracted_meta').$type<Record<string, unknown>>(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [index('idx_content_embeddings_model').on(table.embeddingModel)]
);

// 33. User Search History (Personalized Learning & Recent Searches, toggleable in user settings)
export const userSearchHistory = pgTable(
  'user_search_history',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    query: text('query').notNull(),
    normalizedQuery: text('normalized_query').notNull(),
    filtersJson: jsonb('filters_json').$type<Record<string, string>>(),
    resultsCount: integer('results_count').notNull().default(0),
    clickedContentId: integer('clicked_content_id').references(() => contents.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_search_history_user_created').on(table.userId, table.createdAt),
    index('idx_search_history_norm').on(table.normalizedQuery),
  ]
);

// 34. Video Watch Progress & Completion Tracking (Genuine >=88-90% or ended completion only)
export const videoWatchProgress = pgTable(
  'video_watch_progress',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    watchedSeconds: integer('watched_seconds').notNull().default(0),
    durationSeconds: integer('duration_seconds').notNull().default(0),
    lastPositionSeconds: integer('last_position_seconds').notNull().default(0),
    progressPercent: integer('progress_percent').notNull().default(0),
    completed: boolean('completed').notNull().default(false),
    completedAt: timestamp('completed_at'),
    watchCount: integer('watch_count').notNull().default(1),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_video_watch_user_content').on(table.userId, table.contentId),
    index('idx_video_watch_user_updated').on(table.userId, table.updatedAt),
  ]
);

// 35. Recommendation Impressions & Clicks (CTR Feedback Loop)
export const recommendationEvents = pgTable(
  'recommendation_events',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    sourceContentId: integer('source_content_id').references(() => contents.id, { onDelete: 'set null' }),
    targetContentId: integer('target_content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    section: text('section').notNull(),
    eventType: text('event_type').notNull(), // 'impression' | 'click'
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_rec_events_target_created').on(table.targetContentId, table.createdAt),
    index('idx_rec_events_source').on(table.sourceContentId),
  ]
);

// 36. Content File Downloads (Real timestamped download tracking for Creator Overview & analytics)
export const contentDownloads = pgTable(
  'content_downloads',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    fileId: integer('file_id').references(() => contentFiles.id, { onDelete: 'set null' }),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_content_downloads_content_created').on(table.contentId, table.createdAt),
    index('idx_content_downloads_created').on(table.createdAt),
  ]
);

// 37. Content View Events (Privacy-safe timestamped view & referrer source telemetry for Creator Analytics)
export const contentViewEvents = pgTable(
  'content_view_events',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    visitorHash: text('visitor_hash'),
    referrerSource: text('referrer_source'), // 'direct' | 'search' | 'explore' | 'profile' | 'social' | 'external'
    referrerLabel: text('referrer_label'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_content_view_events_content_created').on(table.contentId, table.createdAt),
    index('idx_content_view_events_content_created_cov').on(table.contentId, table.createdAt, table.visitorHash, table.userId),
    index('idx_content_view_events_created').on(table.createdAt),
  ]
);

// 38. Copyright Declarations (Creator legal & copyright verification records)
export const copyrightDeclarations = pgTable(
  'copyright_declarations',
  {
    id: serial('id').primaryKey(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    creatorId: integer('creator_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    declarationType: text('declaration_type').notNull(),
    accepted: boolean('accepted').notNull().default(true),
    acceptedAt: timestamp('accepted_at').defaultNow().notNull(),
    policyVersion: text('policy_version').notNull().default('v1'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_copyright_decl_content_type').on(table.contentId, table.declarationType),
    index('idx_copyright_decl_content').on(table.contentId),
    index('idx_copyright_decl_creator').on(table.creatorId),
  ]
);

// 39. Content View Sessions (Server-verified 5-minute active viewing & per-visit deduplication)
export const contentViewSessions = pgTable(
  'content_view_sessions',
  {
    id: serial('id').primaryKey(),
    sessionTokenHash: text('session_token_hash').notNull(),
    contentId: integer('content_id')
      .references(() => contents.id, { onDelete: 'cascade' })
      .notNull(),
    visitKey: text('visit_key').notNull(),
    userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
    visitorHash: text('visitor_hash'),
    referrerSource: text('referrer_source'),
    referrerLabel: text('referrer_label'),
    activeSeconds: integer('active_seconds').notNull().default(0),
    startedAt: timestamp('started_at').defaultNow().notNull(),
    lastPingAt: timestamp('last_ping_at').defaultNow().notNull(),
    counted: boolean('counted').notNull().default(false),
    countedAt: timestamp('counted_at'),
  },
  (table) => [
    uniqueIndex('uq_cvs_token_hash').on(table.sessionTokenHash),
    uniqueIndex('uq_cvs_visit_content_counted')
      .on(table.visitKey, table.contentId)
      .where(sql`${table.counted} = true`),
    index('idx_cvs_content_active').on(table.contentId, table.counted, table.lastPingAt),
    index('idx_cvs_visit_content').on(table.visitKey, table.contentId, table.counted),
  ]
);

// 40. Monitoring System Snapshots (Environment-scoped time-series samples; 7-day retention)
export const monitoringSystemSnapshots = pgTable(
  'monitoring_system_snapshots',
  {
    id: serial('id').primaryKey(),
    environment: text('environment').notNull(),
    recordedAt: timestamp('recorded_at').defaultNow().notNull(),
    processCpuPct: numeric('process_cpu_pct', { precision: 6, scale: 2 }),
    processRssBytes: bigint('process_rss_bytes', { mode: 'number' }),
    processHeapUsedBytes: bigint('process_heap_used_bytes', { mode: 'number' }),
    processHeapTotalBytes: bigint('process_heap_total_bytes', { mode: 'number' }),
    processHeapLimitBytes: bigint('process_heap_limit_bytes', { mode: 'number' }),
    eventLoopP95Ms: numeric('event_loop_p95_ms', { precision: 10, scale: 2 }),
    containerMemUsedBytes: bigint('container_mem_used_bytes', { mode: 'number' }),
    containerMemLimitBytes: bigint('container_mem_limit_bytes', { mode: 'number' }),
    activeUsersCount: integer('active_users_count').notNull().default(0),
    apiReqPerMin: integer('api_req_per_min').notNull().default(0),
    apiAvgMs: numeric('api_avg_ms', { precision: 10, scale: 2 }),
    apiP95Ms: numeric('api_p95_ms', { precision: 10, scale: 2 }),
    apiErrorCount: integer('api_error_count').notNull().default(0),
    apiBytesIn: bigint('api_bytes_in', { mode: 'number' }).notNull().default(0),
    apiBytesOut: bigint('api_bytes_out', { mode: 'number' }).notNull().default(0),
    originStaticBytesOut: bigint('origin_static_bytes_out', { mode: 'number' }).notNull().default(0),
    dbSizeBytes: bigint('db_size_bytes', { mode: 'number' }),
    dbActiveConns: integer('db_active_conns'),
    tigrisTrackedBytes: bigint('tigris_tracked_bytes', { mode: 'number' }),
    tigrisLatencyMs: integer('tigris_latency_ms'),
  },
  (table) => [
    index('idx_mon_snap_env_recorded').on(table.environment, table.recordedAt),
  ]
);

// 41. Monitoring Telemetry Rollups (Hourly route, static origin, page Web Vitals, storage rollups; 30-day retention)
export const monitoringTelemetryRollups = pgTable(
  'monitoring_telemetry_rollups',
  {
    id: serial('id').primaryKey(),
    environment: text('environment').notNull(),
    bucketHour: timestamp('bucket_hour').notNull(),
    kind: text('kind').notNull(), // 'api' | 'origin_static' | 'page_hard' | 'page_spa' | 'storage_op'
    routeKey: text('route_key').notNull(),
    method: text('method').notNull().default('GET'),
    hitCount: integer('hit_count').notNull().default(0),
    error4xx: integer('error_4xx').notNull().default(0),
    error5xx: integer('error_5xx').notNull().default(0),
    timeoutCount: integer('timeout_count').notNull().default(0),
    latencySumMs: bigint('latency_sum_ms', { mode: 'number' }).notNull().default(0),
    latencyMaxMs: integer('latency_max_ms').notNull().default(0),
    latencyBuckets: jsonb('latency_buckets').$type<number[]>().notNull(),
    bytesIn: bigint('bytes_in', { mode: 'number' }).notNull().default(0),
    bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
    vitalsTtfbSamples: integer('vitals_ttfb_samples').notNull().default(0),
    vitalsTtfbSumMs: bigint('vitals_ttfb_sum_ms', { mode: 'number' }).notNull().default(0),
    vitalsFcpSamples: integer('vitals_fcp_samples').notNull().default(0),
    vitalsFcpSumMs: bigint('vitals_fcp_sum_ms', { mode: 'number' }).notNull().default(0),
    vitalsLcpSamples: integer('vitals_lcp_samples').notNull().default(0),
    vitalsLcpSumMs: bigint('vitals_lcp_sum_ms', { mode: 'number' }).notNull().default(0),
    vitalsInpSamples: integer('vitals_inp_samples').notNull().default(0),
    vitalsInpSumMs: bigint('vitals_inp_sum_ms', { mode: 'number' }).notNull().default(0),
    vitalsLoadSamples: integer('vitals_load_samples').notNull().default(0),
    vitalsLoadSumMs: bigint('vitals_load_sum_ms', { mode: 'number' }).notNull().default(0),
  },
  (table) => [
    uniqueIndex('uq_mon_rollup_env_bucket').on(
      table.environment,
      table.bucketHour,
      table.kind,
      table.routeKey,
      table.method
    ),
    index('idx_mon_rollup_env_kind_hour').on(table.environment, table.kind, table.bucketHour),
  ]
);

// 42. Monitoring User Daily Usage (IST calendar day rollup; 30-day retention)
export const monitoringUserDailyUsage = pgTable(
  'monitoring_user_daily_usage',
  {
    id: serial('id').primaryKey(),
    environment: text('environment').notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    usageDate: date('usage_date', { mode: 'string' }).notNull(),
    apiRequests: integer('api_requests').notNull().default(0),
    errorRequests: integer('error_requests').notNull().default(0),
    bytesIn: bigint('bytes_in', { mode: 'number' }).notNull().default(0),
    bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
    handlerDurationMs: bigint('handler_duration_ms', { mode: 'number' }).notNull().default(0),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_mon_user_daily_env_user_date').on(
      table.environment,
      table.userId,
      table.usageDate
    ),
    index('idx_mon_user_daily_env_date').on(table.environment, table.usageDate),
  ]
);

// 43. Monitoring Alert Rules (Seeded and configured independently per environment)
export const monitoringAlertRules = pgTable(
  'monitoring_alert_rules',
  {
    id: serial('id').primaryKey(),
    environment: text('environment').notNull(),
    ruleKey: text('rule_key').notNull(),
    title: text('title').notNull(),
    service: text('service').notNull(),
    metricKey: text('metric_key').notNull(),
    operator: text('operator').notNull(),
    warningThreshold: numeric('warning_threshold', { precision: 14, scale: 2 }).notNull(),
    criticalThreshold: numeric('critical_threshold', { precision: 14, scale: 2 }).notNull(),
    unit: text('unit').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('uq_mon_alert_rules_env_key').on(table.environment, table.ruleKey),
  ]
);

// 44. Monitoring Alert Events (Environment-scoped alert state transitions; 30-day resolved retention)
export const monitoringAlertEvents = pgTable(
  'monitoring_alert_events',
  {
    id: serial('id').primaryKey(),
    environment: text('environment').notNull(),
    ruleKey: text('rule_key').notNull(),
    severity: text('severity').notNull(),
    status: text('status').notNull().default('open'), // 'open' | 'acknowledged' | 'resolved'
    service: text('service').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull(),
    metricValue: numeric('metric_value', { precision: 14, scale: 2 }),
    thresholdValue: numeric('threshold_value', { precision: 14, scale: 2 }),
    acknowledgedBy: integer('acknowledged_by').references(() => users.id, { onDelete: 'set null' }),
    acknowledgedAt: timestamp('acknowledged_at'),
    resolvedBy: integer('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_mon_alerts_env_status_created').on(
      table.environment,
      table.status,
      table.createdAt
    ),
    index('idx_mon_alerts_env_rule_status').on(table.environment, table.ruleKey, table.status),
  ]
);

// 45. Monitoring Logs (Allowlisted diagnostic events; 14-day + 5,000-row cap per environment)
export const monitoringLogs = pgTable(
  'monitoring_logs',
  {
    id: serial('id').primaryKey(),
    environment: text('environment').notNull(),
    severity: text('severity').notNull(), // 'info' | 'warn' | 'error' | 'critical'
    service: text('service').notNull(),
    category: text('category').notNull(),
    code: text('code'),
    message: text('message').notNull(),
    metaJson: jsonb('meta_json'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('idx_mon_logs_env_created').on(table.environment, table.createdAt),
    index('idx_mon_logs_env_sev_svc').on(table.environment, table.severity, table.service),
  ]
);

// Relations
export const usersRelations = relations(users, ({ one, many }) => ({
  profile: one(userProfiles, { fields: [users.id], references: [userProfiles.userId] }),
  creatorProfile: one(creatorProfiles, { fields: [users.id], references: [creatorProfiles.userId] }),
  wallet: one(creatorWallets, { fields: [users.id], references: [creatorWallets.creatorId] }),
  contents: many(contents),
  purchases: many(purchases),
  notifications: many(notifications),
}));

export const categoriesRelations = relations(categories, ({ many }) => ({
  subjects: many(subjects),
  contents: many(contents),
}));

export const contentsRelations = relations(contents, ({ one, many }) => ({
  creator: one(users, { fields: [contents.creatorId], references: [users.id] }),
  category: one(categories, { fields: [contents.categoryId], references: [categories.id] }),
  subject: one(subjects, { fields: [contents.subjectId], references: [subjects.id] }),
  files: many(contentFiles),
  tags: many(contentTags),
  comments: many(comments),
  reviews: many(reviews),
  copyrightDeclarations: many(copyrightDeclarations),
}));
