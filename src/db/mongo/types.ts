import type { ObjectId } from 'mongodb';

/**
 * MongoDB Document Type Definitions (Dual-ID Strategy)
 *
 * - Every domain document stores MongoDB's internal `_id?: ObjectId`
 *   AND a unique positive integer `id: number` allocated via the `counters` collection.
 * - Preserves 100% compatibility with existing frontend numeric ID parsing,
 *   public URLs (`/creator-profile/:id`, `/api/catalog/covers/:id`), and API DTOs.
 * - Monetary fields are stored internally as integer paise (`*Paise`) to eliminate
 *   floating-point drift. Use `paiseToInrString()` when serializing existing API responses.
 */

export interface MongoBaseDoc {
  _id?: ObjectId;
  id: number;
}

// ===== Safe Integer Minor-Unit Money Helpers =====

export function inrToPaise(inr: number | string): number {
  const num = typeof inr === 'string' ? Number(inr.trim()) : inr;
  if (!Number.isFinite(num)) {
    throw new Error('Invalid INR monetary amount.');
  }
  return Math.round(num * 100);
}

export function paiseToInrString(paise: number): string {
  if (!Number.isFinite(paise)) {
    throw new Error('Invalid paise monetary value.');
  }
  return (Math.round(paise) / 100).toFixed(2);
}

export function paiseToInrNumber(paise: number): number {
  if (!Number.isFinite(paise)) {
    throw new Error('Invalid paise monetary value.');
  }
  return Math.round(paise) / 100;
}

// ===== Infrastructure / Coordination (2) =====

export interface CounterDoc {
  _id: string; // Collection name (e.g., 'users', 'contents')
  seq: number;
  updatedAt: Date;
}

export interface SignupLockDoc {
  _id: string; // Normalized key (e.g., 'signup:user@example.com')
  version: number;
  updatedAt: Date;
}

// ===== Users, Profiles & Auth (6) =====

export type UserRole = 'user' | 'creator' | 'admin';
export type UserStatus = 'active' | 'suspended' | 'blocked';

export interface UserDoc extends MongoBaseDoc {
  uid: string;
  publicUid: string | null;
  username: string | null;
  usernameLower: string | null;
  email: string;
  emailLower: string;
  passwordHash: string | null;
  name: string;
  role: UserRole;
  status: UserStatus;
  blockedReason: string | null;
  blockedUntil: Date | null;
  blockedAt: Date | null;
  blockedBy: number | null;
  emailVerified: boolean;
  avatarUrl: string | null;
  bio: string | null;
  sessionVersion: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface UserProfileDoc extends MongoBaseDoc {
  userId: number;
  headline: string | null;
  institution: string | null;
  location: string | null;
  state: string | null;
  country: string | null;
  occupationRole: string | null;
  gender: string | null;
  dateOfBirth: string | null;
  profileCompleted: boolean;
  languagePreference: string;
  websiteUrl: string | null;
  socialLinks: Record<string, string> | null;
  personalizationEnabled: boolean;
  updatedAt: Date;
}

export interface PayoutDetails {
  upiId?: string;
  accountHolder?: string;
  accountNumber?: string;
  ifscCode?: string;
  bankName?: string;
}

export interface CreatorProfileDoc extends MongoBaseDoc {
  userId: number;
  displayName: string;
  tagline: string | null;
  expertise: string | null;
  payoutMethod: 'upi' | 'bank_transfer' | string;
  payoutDetails: PayoutDetails | null;
  customCommissionRateBps: number | null; // Basis points (e.g. 1000 = 10.00%)
  verified: boolean;
  acceptedCreatorAgreement: boolean;
  agreementAcceptedAt: Date | null;
  totalSales: number;
  followerCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface PendingSignupDoc extends MongoBaseDoc {
  pendingToken: string;
  email: string;
  emailLower: string;
  username: string | null;
  name: string;
  passwordHash: string;
  role: UserRole;
  profilePayload: Record<string, string | null> | null;
  otpHash: string;
  otpExpiresAt: Date;
  attemptsCount: number;
  resendCount: number;
  lastSentAt: Date;
  status: 'pending' | 'verified' | 'expired' | 'locked' | 'superseded';
  clientAttemptId: string | null;
  attemptVersion: number;
  verifiedAt: Date | null;
  ipAddress: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthTokenDoc extends MongoBaseDoc {
  userId: number;
  token: string;
  type: 'email_verify' | 'password_reset' | string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface PasswordResetTokenDoc extends MongoBaseDoc {
  userId: number;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  ipAddress: string | null;
  createdAt: Date;
}

// ===== Catalog & Content (6) =====

export interface CategoryDoc extends MongoBaseDoc {
  name: string;
  slug: string;
  description: string | null;
  displayOrder: number;
  isFeatured: boolean;
  createdAt: Date;
}

export interface SubjectDoc extends MongoBaseDoc {
  categoryId: number;
  name: string;
  slug: string;
  description: string | null;
  createdAt: Date;
}

export interface ContentDoc extends MongoBaseDoc {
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
  pricePaise: number;
  isFree: boolean;
  customCommissionRateBps: number | null;
  visibility: 'public' | 'members' | 'private';
  allowDownload: boolean;
  allowComments: boolean;
  allowReviews: boolean;
  wizardStep: number;
  wizardMeta: {
    ytDescription?: string;
    externalVideoTitle?: string;
    step3OwnershipOriginal?: boolean;
    step3OwnershipNoViolation?: boolean;
  } | null;
  clientPublishKey: string | null;
  status: 'draft' | 'pending' | 'changes_requested' | 'approved' | 'rejected' | 'removed' | 'deleted';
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
  avgRatingHundredths: number; // e.g., 450 = 4.50
  reviewsCount: number;
  readingTimeMins: number;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContentFileDoc extends MongoBaseDoc {
  contentId: number;
  fileType: 'pdf' | 'video' | 'document' | 'cover' | 'image' | 'link' | string;
  originalName: string;
  storagePath: string;
  storageProvider: 'local' | 's3' | 'external' | string;
  storageKey: string | null;
  thumbPath: string | null;
  sha256Hash: string | null;
  mimeType: string;
  sizeBytes: number;
  isPreview: boolean;
  externalVideoUrl: string | null;
  scanStatus: 'pending' | 'clean' | 'quarantined' | 'rejected';
  scanDetails: string | null;
  createdAt: Date;
}

export interface ContentTagDoc extends MongoBaseDoc {
  contentId: number;
  tag: string;
}

export interface CopyrightDeclarationDoc extends MongoBaseDoc {
  contentId: number;
  creatorId: number;
  declarationType: string;
  accepted: boolean;
  acceptedAt: Date;
  policyVersion: string;
  createdAt: Date;
}

// ===== Payments, Wallets & Finance (6) — All Money in Integer Paise =====

export type RefundWorkflowState =
  | 'none'
  | 'in_progress'
  | 'gateway_refunded'
  | 'gateway_unknown'
  | 'completed'
  | 'failed_retryable';

export interface RefundWorkflowMeta {
  state: RefundWorkflowState;
  attemptId: string;
  attemptCount: number;
  reason: string;
  source: 'admin' | 'webhook';
  requestedBy: number | null;
  claimedAt: string;
  leaseExpiresAt: string;
  gatewayRefundId: string | null;
  gatewayConfirmedAt: string | null;
  requiresManualReview?: boolean;
  candidateRefundIds?: string[];
  lastError: string | null;
  updatedAt: string;
}

export interface RefundShortfallMeta {
  buyerRefundPaise: number;
  creatorReversalPaise: number;
  availableDeductedPaise: number;
  availableShortfallPaise: number;
  totalDeductedPaise: number;
  totalShortfallPaise: number;
  walletAvailableBeforePaise: number;
  walletPendingBeforePaise: number;
  walletWithdrawnBeforePaise: number;
  walletMissing: boolean;
  recoveryStatus: 'pending_recovery' | 'recovered' | 'written_off';
  recordedAt: string;
}

export type SideEffectMarkerStatus =
  | 'pending'
  | 'in_progress'
  | 'synced'
  | 'mismatch_higher'
  | 'mismatch_concurrent_increase'
  | 'target_missing';

export interface PendingSideEffectEntry {
  pending: boolean;
  status: SideEffectMarkerStatus;
  attemptId?: string | null;
  leaseExpiresAt?: string | null;
  expectedTargetId?: number | null;
  dedupKey?: string | null;
  pendingAdminIds?: number[];
  targetStatus?: string | null;
  action?: string | null;
  actorId?: number | null;
  preLockValue?: number | null;
  observedPgValue?: number | null;
  computedTarget?: number | null;
  delta?: number | null;
  requiresManualReview?: boolean;
  lastError?: string | null;
  lastCheckedAt?: string | null;
  clearedAt?: string | null;
}

export interface PendingFinanceSideEffects {
  attemptId?: string | null;
  leaseExpiresAt?: string | null;
  contentPurchasesCount?: PendingSideEffectEntry;
  creatorTotalSales?: PendingSideEffectEntry;
  buyerNotification?: PendingSideEffectEntry;
  creatorNotification?: PendingSideEffectEntry;
  refundBuyerNotification?: PendingSideEffectEntry;
  refundCreatorNotification?: PendingSideEffectEntry;
  shortfallAudit?: PendingSideEffectEntry;
  adminNotifications?: PendingSideEffectEntry;
  statusNotification?: PendingSideEffectEntry;
  adminAudit?: PendingSideEffectEntry;
}

export interface PaymentDoc extends MongoBaseDoc {
  userId: number;
  contentId: number;
  provider: string;
  mode: 'sandbox' | 'live';
  providerOrderId: string;
  providerPaymentId: string | null;
  providerSignature: string | null;
  amountPaise: number;
  currency: string;
  status: 'created' | 'captured' | 'failed' | 'refunded';
  idempotencyKey: string;
  receiptNumber: string;
  refundReason: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PurchaseDoc extends MongoBaseDoc {
  userId: number;
  contentId: number;
  paymentId: number | null;
  pricePaidPaise: number;
  status: 'active' | 'refunded';
  purchasedAt: Date;
}

export interface CommissionRecordDoc extends MongoBaseDoc {
  paymentId: number;
  purchaseId: number | null;
  contentId: number;
  creatorId: number;
  grossAmountPaise: number;
  commissionRateBps: number;
  commissionSource: 'content' | 'creator' | 'platform';
  platformCommissionPaise: number;
  creatorEarningsPaise: number;
  status: 'credited' | 'reversed';
  /** Preserves PG settleVerifiedPayment() creator_profiles existence check at settlement time. */
  creatorProfileExistedAtSettlement?: boolean | null;
  /** Non-zero integer paise deficit recorded when creator wallet balance < reversal on refund. */
  reversalShortfallPaise?: number;
  createdAt: Date;
}

export interface CreatorWalletDoc extends MongoBaseDoc {
  creatorId: number;
  totalEarningsPaise: number;
  pendingEarningsPaise: number;
  availableBalancePaise: number;
  withdrawnAmountPaise: number;
  updatedAt: Date;
}

export interface WithdrawalDoc extends MongoBaseDoc {
  creatorId: number;
  amountPaise: number;
  payoutMethod: 'upi' | 'bank_transfer' | string;
  payoutDetails: Record<string, string> | null;
  status: 'pending' | 'approved' | 'rejected' | 'paid';
  adminNote: string | null;
  payoutReference: string | null;
  reviewedBy: number | null;
  reviewedAt: Date | null;
  paidAt: Date | null;
  metadata?: Record<string, unknown> | null;
  createdAt: Date;
}

export interface TransactionDoc extends MongoBaseDoc {
  userId: number | null;
  creatorId: number | null;
  paymentId: number | null;
  withdrawalId: number | null;
  type: 'purchase' | 'creator_earning' | 'platform_commission' | 'withdrawal' | 'refund' | string;
  amountPaise: number;
  direction: 'credit' | 'debit';
  description: string;
  status: string;
  createdAt: Date;
}

// ===== Community & Engagement (7) =====

export interface BookmarkDoc extends MongoBaseDoc {
  userId: number;
  contentId: number;
  createdAt: Date;
}

export interface LikeDoc extends MongoBaseDoc {
  userId: number;
  contentId: number;
  reaction?: 'like' | 'dislike';
  createdAt: Date;
}

export interface CommentDoc extends MongoBaseDoc {
  contentId: number;
  userId: number;
  parentId: number | null;
  body: string;
  isHidden: boolean;
  createdAt: Date;
}

export interface ReviewDoc extends MongoBaseDoc {
  contentId: number;
  userId: number;
  rating: number;
  title: string | null;
  body: string;
  isVerifiedPurchase: boolean;
  isHidden: boolean;
  createdAt: Date;
}

export interface FollowerDoc extends MongoBaseDoc {
  followerId: number;
  creatorId: number;
  createdAt: Date;
}

export interface NotificationDoc extends MongoBaseDoc {
  userId: number;
  type: string;
  title: string;
  message: string;
  link: string | null;
  isRead: boolean;
  createdAt: Date;
}

export interface ReportDoc extends MongoBaseDoc {
  reporterId: number;
  contentId: number;
  reportType: 'inappropriate' | 'copyright' | 'spam' | 'other' | string;
  reason: string;
  details: string | null;
  copyrightProof: string | null;
  status: 'open' | 'reviewing' | 'resolved' | 'dismissed';
  resolutionNote: string | null;
  reviewedBy: number | null;
  createdAt: Date;
  updatedAt: Date;
}

// ===== Search, Tracking & Analytics (9) =====

export interface ContentEmbeddingDoc extends MongoBaseDoc {
  contentId: number;
  metadataHash: string;
  embeddingModel: string;
  dimensions: number;
  vectorJson: number[];
  fallbackVectorJson: number[] | null;
  normalizedDoc: string;
  extractedMeta: Record<string, unknown> | null;
  updatedAt: Date;
}

export interface UserSearchHistoryDoc extends MongoBaseDoc {
  userId: number;
  query: string;
  normalizedQuery: string;
  filtersJson: Record<string, string> | null;
  resultsCount: number;
  clickedContentId: number | null;
  createdAt: Date;
}

export interface VideoWatchProgressDoc extends MongoBaseDoc {
  userId: number;
  contentId: number;
  watchedSeconds: number;
  durationSeconds: number;
  lastPositionSeconds: number;
  progressPercent: number;
  completed: boolean;
  completedAt: Date | null;
  watchCount: number;
  updatedAt: Date;
}

export interface RecommendationEventDoc extends MongoBaseDoc {
  userId: number | null;
  sourceContentId: number | null;
  targetContentId: number;
  section: string;
  eventType: 'impression' | 'click';
  createdAt: Date;
}

export interface ContentDownloadDoc extends MongoBaseDoc {
  contentId: number;
  fileId: number | null;
  userId: number | null;
  createdAt: Date;
}

export interface ContentViewEventDoc extends MongoBaseDoc {
  contentId: number;
  userId: number | null;
  visitorHash: string | null;
  referrerSource: string | null;
  referrerLabel: string | null;
  createdAt: Date;
}

export interface ContentViewSessionDoc extends MongoBaseDoc {
  sessionTokenHash: string;
  contentId: number;
  visitKey: string;
  userId: number | null;
  visitorHash: string | null;
  referrerSource: string | null;
  referrerLabel: string | null;
  activeSeconds: number;
  startedAt: Date;
  lastPingAt: Date;
  counted: boolean;
  countedAt: Date | null;
}

export interface UserActivitySessionDoc extends MongoBaseDoc {
  userId: number;
  contentId: number | null;
  pagePath: string;
  pageTitle: string | null;
  durationSeconds: number;
  visitDate: string; // YYYY-MM-DD
  startedAt: Date;
  lastSeenAt: Date;
}

export interface UserDailyVisitDoc extends MongoBaseDoc {
  userId: number;
  visitDate: string; // YYYY-MM-DD
  visitYear: number;
  visitMonth: number;
  visitDay: number;
  pageViews: number;
  totalSeconds: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

// ===== Admin, Governance & History (5) =====

export interface AdminSettingDoc extends MongoBaseDoc {
  key: string;
  value: string;
  description: string | null;
  updatedBy: number | null;
  updatedAt: Date;
}

export interface AuditLogDoc extends MongoBaseDoc {
  actorId: number | null;
  action: string;
  entityType: string;
  entityId: string | null;
  details: Record<string, unknown> | null;
  ipAddress: string | null;
  createdAt: Date;
}

export interface ContactMessageDoc extends MongoBaseDoc {
  name: string;
  email: string;
  subject: string;
  message: string;
  status: string;
  createdAt: Date;
}

export interface DeletedAccountLogDoc extends MongoBaseDoc {
  deletedUserEmail: string;
  deletedUserName: string;
  deletedPublicUid: string | null;
  deletedUsername: string | null;
  deletedRole: string | null;
  reason: string;
  deletedBy: number | null;
  emailSent: boolean;
  emailStatusNote: string | null;
  deletedAt: Date;
}

export interface CreatorContentHistoryDoc extends MongoBaseDoc {
  creatorId: number;
  contentId: number | null;
  action: 'created' | 'updated' | 'deleted' | 'recovered' | 'permanently_deleted' | 'auto_purged' | string;
  contentTitle: string;
  contentType: string;
  authorName: string | null;
  details: Record<string, unknown> | null;
  createdAt: Date;
}

// ===== Monitoring (6) =====

export interface MonitoringSystemSnapshotDoc extends MongoBaseDoc {
  environment: string;
  recordedAt: Date;
  processCpuPct: number | null;
  processRssBytes: number | null;
  processHeapUsedBytes: number | null;
  processHeapTotalBytes: number | null;
  processHeapLimitBytes: number | null;
  eventLoopP95Ms: number | null;
  containerMemUsedBytes: number | null;
  containerMemLimitBytes: number | null;
  activeUsersCount: number;
  apiReqPerMin: number;
  apiAvgMs: number | null;
  apiP95Ms: number | null;
  apiErrorCount: number;
  apiBytesIn: number;
  apiBytesOut: number;
  originStaticBytesOut: number;
  dbSizeBytes: number | null;
  dbActiveConns: number | null;
  tigrisTrackedBytes: number | null;
  tigrisLatencyMs: number | null;
}

export interface MonitoringTelemetryRollupDoc extends MongoBaseDoc {
  environment: string;
  bucketHour: Date;
  kind: 'api' | 'origin_static' | 'page_hard' | 'page_spa' | 'storage_op' | string;
  routeKey: string;
  method: string;
  hitCount: number;
  error4xx: number;
  error5xx: number;
  timeoutCount: number;
  latencySumMs: number;
  latencyMaxMs: number;
  latencyBuckets: number[];
  bytesIn: number;
  bytesOut: number;
  vitalsTtfbSamples: number;
  vitalsTtfbSumMs: number;
  vitalsFcpSamples: number;
  vitalsFcpSumMs: number;
  vitalsLcpSamples: number;
  vitalsLcpSumMs: number;
  vitalsInpSamples: number;
  vitalsInpSumMs: number;
  vitalsLoadSamples: number;
  vitalsLoadSumMs: number;
}

export interface MonitoringUserDailyUsageDoc extends MongoBaseDoc {
  environment: string;
  userId: number;
  usageDate: string; // YYYY-MM-DD (IST)
  apiRequests: number;
  errorRequests: number;
  bytesIn: number;
  bytesOut: number;
  handlerDurationMs: number;
  updatedAt: Date;
}

export interface MonitoringAlertRuleDoc extends MongoBaseDoc {
  environment: string;
  ruleKey: string;
  title: string;
  service: string;
  metricKey: string;
  operator: string;
  warningThreshold: number;
  criticalThreshold: number;
  unit: string;
  enabled: boolean;
  updatedBy: number | null;
  updatedAt: Date;
}

export interface MonitoringAlertEventDoc extends MongoBaseDoc {
  environment: string;
  ruleKey: string;
  severity: string;
  status: 'open' | 'acknowledged' | 'resolved';
  service: string;
  title: string;
  message: string;
  metricValue: number | null;
  thresholdValue: number | null;
  acknowledgedBy: number | null;
  acknowledgedAt: Date | null;
  resolvedBy: number | null;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface MonitoringLogDoc extends MongoBaseDoc {
  environment: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  service: string;
  category: string;
  code: string | null;
  message: string;
  metaJson: Record<string, unknown> | null;
  createdAt: Date;
}
