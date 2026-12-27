import crypto from 'node:crypto';
import type { ClientSession, Db, Filter, MongoClient } from 'mongodb';
import { getMongoClient, getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { getNextSequenceId } from '../counters.ts';
import { withMongoTransaction } from '../transactions.ts';
import {
  paiseToInrNumber,
  paiseToInrString,
  type AdminSettingDoc,
  type AuditLogDoc,
  type CommissionRecordDoc,
  type ContentDoc,
  type CreatorProfileDoc,
  type CreatorWalletDoc,
  type NotificationDoc,
  type PaymentDoc,
  type PendingFinanceSideEffects,
  type PendingSideEffectEntry,
  type PurchaseDoc,
  type RefundShortfallMeta,
  type RefundWorkflowMeta,
  type TransactionDoc,
  type WithdrawalDoc,
} from '../types.ts';
import { assertPositiveIntId, assertSafeString } from '../validators.ts';
import { isMongoAuthUnavailableError } from './auth.ts';

/**
 * MongoDB Finance & Commerce Repository (STEP 4 — Sub-Phase 4B, Option A)
 *
 * Strictly owns the 6 financial collections:
 * - `payments`
 * - `purchases`
 * - `commission_records`
 * - `creator_wallets`
 * - `withdrawals`
 * - `transactions`
 *
 * Cross-module writes (`contents.purchasesCount`, `creator_profiles.totalSales`,
 * `notifications`, `audit_logs`) run inside the same MongoDB ACID transaction
 * ONLY when their owning module flags are aligned to `'mongodb'`. In mixed-backend
 * configurations (PG + Mongo), durable `metadata.pendingSideEffects` markers are
 * recorded atomically in MongoDB and reconciled against PostgreSQL under Option A
 * (`pg_advisory_xact_lock`, zero PostgreSQL schema changes).
 */

export const REFUND_LEASE_MS = 120_000;
export const SIDE_EFFECT_LEASE_MS = 60_000;
export const REFUND_MAX_RECONCILE_PAGES = 10;
export const MIN_WITHDRAWAL_PAISE = 10_000; // ₹100.00

export interface FinanceRepoDeps {
  db?: Db;
  client?: MongoClient;
}

export class FinanceValidationError extends Error {
  readonly httpStatus = 400;
  readonly code = 'FINANCE_VALIDATION_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'FinanceValidationError';
  }
}

export class FinanceNotFoundError extends Error {
  readonly httpStatus = 404;
  readonly code = 'FINANCE_NOT_FOUND';
  constructor(message: string) {
    super(message);
    this.name = 'FinanceNotFoundError';
  }
}

export class FinanceConflictError extends Error {
  readonly httpStatus = 409;
  readonly code: string;
  constructor(message: string, code = 'FINANCE_CONFLICT') {
    super(message);
    this.name = 'FinanceConflictError';
    this.code = code;
  }
}

export class FinanceUnavailableError extends Error {
  readonly httpStatus = 503;
  readonly code = 'DB_BACKEND_UNAVAILABLE';
  readonly retryable = true;
  constructor(message = 'Finance database backend is temporarily unavailable.') {
    super(message);
    this.name = 'FinanceUnavailableError';
  }
}

export function isMongoFinanceUnavailableError(err: unknown): boolean {
  if (err instanceof FinanceUnavailableError) return true;
  return isMongoAuthUnavailableError(err);
}

function isDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: number }).code === 11000;
}

function getDb(deps: FinanceRepoDeps): Promise<Db> {
  return Promise.resolve(deps.db ?? getMongoDb());
}

function getClientOrThrow(deps: FinanceRepoDeps): MongoClient {
  const client = deps.client ?? getMongoClient();
  if (!client) {
    throw new FinanceUnavailableError('MongoDB client is not connected.');
  }
  return client;
}

// ===== Safe Integer Money & Commission Arithmetic =====

export function clampCommissionBps(rateBps: number): number {
  if (!Number.isFinite(rateBps)) return 1000;
  return Math.min(2000, Math.max(500, Math.round(rateBps)));
}

export function clampCommissionRatePercent(rate: number): number {
  if (!Number.isFinite(rate)) return 10;
  return Math.min(20, Math.max(5, Math.round(rate * 100) / 100));
}

export function ratePercentToBps(ratePercent: number): number {
  return clampCommissionBps(Math.round(clampCommissionRatePercent(ratePercent) * 100));
}

export function bpsToRatePercent(rateBps: number): number {
  return Math.round(clampCommissionBps(rateBps)) / 100;
}

export interface CommissionSplitPaise {
  grossPaise: number;
  commissionRateBps: number;
  commissionRatePercent: number;
  platformCommissionPaise: number;
  creatorEarningsPaise: number;
  grossInr: number;
  platformCommissionInr: number;
  creatorEarningsInr: number;
}

export function calculateCommissionSplitPaise(
  grossPaise: number,
  commissionRateBps: number
): CommissionSplitPaise {
  if (!Number.isSafeInteger(grossPaise) || grossPaise < 0) {
    throw new FinanceValidationError('Gross amount in paise must be a non-negative integer.');
  }
  const safeBps = clampCommissionBps(commissionRateBps);
  const platformCommissionPaise = Math.round((grossPaise * safeBps) / 10000);
  const creatorEarningsPaise = grossPaise - platformCommissionPaise;
  return {
    grossPaise,
    commissionRateBps: safeBps,
    commissionRatePercent: safeBps / 100,
    platformCommissionPaise,
    creatorEarningsPaise,
    grossInr: paiseToInrNumber(grossPaise),
    platformCommissionInr: paiseToInrNumber(platformCommissionPaise),
    creatorEarningsInr: paiseToInrNumber(creatorEarningsPaise),
  };
}

// ===== Read/Write Helper Interfaces =====

export interface PaymentApiDto {
  id: number;
  userId: number;
  contentId: number;
  provider: string;
  mode: 'sandbox' | 'live';
  providerOrderId: string;
  providerPaymentId: string | null;
  providerSignature: string | null;
  amountInr: string;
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

export function toPaymentApiDto(doc: PaymentDoc): PaymentApiDto {
  return {
    id: doc.id,
    userId: doc.userId,
    contentId: doc.contentId,
    provider: doc.provider,
    mode: doc.mode,
    providerOrderId: doc.providerOrderId,
    providerPaymentId: doc.providerPaymentId,
    providerSignature: doc.providerSignature,
    amountInr: paiseToInrString(doc.amountPaise),
    amountPaise: doc.amountPaise,
    currency: doc.currency,
    status: doc.status,
    idempotencyKey: doc.idempotencyKey,
    receiptNumber: doc.receiptNumber,
    refundReason: doc.refundReason,
    metadata: doc.metadata,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

export interface WalletApiDto {
  id: number;
  creatorId: number;
  totalEarningsInr: string;
  pendingEarningsInr: string;
  availableBalanceInr: string;
  withdrawnAmountInr: string;
  totalEarningsPaise: number;
  pendingEarningsPaise: number;
  availableBalancePaise: number;
  withdrawnAmountPaise: number;
  updatedAt: Date;
}

export function toWalletApiDto(doc: CreatorWalletDoc): WalletApiDto {
  return {
    id: doc.id,
    creatorId: doc.creatorId,
    totalEarningsInr: paiseToInrString(doc.totalEarningsPaise),
    pendingEarningsInr: paiseToInrString(doc.pendingEarningsPaise),
    availableBalanceInr: paiseToInrString(doc.availableBalancePaise),
    withdrawnAmountInr: paiseToInrString(doc.withdrawnAmountPaise),
    totalEarningsPaise: doc.totalEarningsPaise,
    pendingEarningsPaise: doc.pendingEarningsPaise,
    availableBalancePaise: doc.availableBalancePaise,
    withdrawnAmountPaise: doc.withdrawnAmountPaise,
    updatedAt: doc.updatedAt,
  };
}

export interface TransactionApiDto {
  id: number;
  userId: number | null;
  creatorId: number | null;
  paymentId: number | null;
  withdrawalId: number | null;
  type: string;
  amountInr: string;
  amountPaise: number;
  direction: 'credit' | 'debit';
  description: string;
  status: string;
  createdAt: Date;
}

export function toTransactionApiDto(doc: TransactionDoc): TransactionApiDto {
  return {
    id: doc.id,
    userId: doc.userId,
    creatorId: doc.creatorId,
    paymentId: doc.paymentId,
    withdrawalId: doc.withdrawalId,
    type: doc.type,
    amountInr: paiseToInrString(doc.amountPaise),
    amountPaise: doc.amountPaise,
    direction: doc.direction,
    description: doc.description,
    status: doc.status,
    createdAt: doc.createdAt,
  };
}

export interface WithdrawalApiDto {
  id: number;
  creatorId: number;
  amountInr: string;
  amountPaise: number;
  payoutMethod: string;
  payoutDetails: Record<string, string> | null;
  status: 'pending' | 'approved' | 'rejected' | 'paid';
  adminNote: string | null;
  payoutReference: string | null;
  reviewedBy: number | null;
  reviewedAt: Date | null;
  paidAt: Date | null;
  createdAt: Date;
}

export function toWithdrawalApiDto(doc: WithdrawalDoc): WithdrawalApiDto {
  return {
    id: doc.id,
    creatorId: doc.creatorId,
    amountInr: paiseToInrString(doc.amountPaise),
    amountPaise: doc.amountPaise,
    payoutMethod: doc.payoutMethod,
    payoutDetails: doc.payoutDetails,
    status: doc.status,
    adminNote: doc.adminNote,
    payoutReference: doc.payoutReference,
    reviewedBy: doc.reviewedBy,
    reviewedAt: doc.reviewedAt,
    paidAt: doc.paidAt,
    createdAt: doc.createdAt,
  };
}

// ===== Cross-module Read Helpers for Commission Resolution =====

export async function getContentCommissionMetaMongo(
  contentId: number,
  deps: FinanceRepoDeps = {}
): Promise<{ customCommissionRateBps: number | null } | null> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const db = await getDb(deps);
  const col = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const doc = await col.findOne(
    { id: safeId },
    { projection: { _id: 0, customCommissionRateBps: 1 } }
  );
  if (!doc) return null;
  return { customCommissionRateBps: doc.customCommissionRateBps ?? null };
}

export async function getCreatorCommissionMetaMongo(
  creatorId: number,
  deps: FinanceRepoDeps = {}
): Promise<{ customCommissionRateBps: number | null } | null> {
  const safeId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await getDb(deps);
  const col = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
  const doc = await col.findOne(
    { userId: safeId },
    { projection: { _id: 0, customCommissionRateBps: 1 } }
  );
  if (!doc) return null;
  return { customCommissionRateBps: doc.customCommissionRateBps ?? null };
}

export async function getDefaultCommissionSettingMongo(
  deps: FinanceRepoDeps = {}
): Promise<number | null> {
  const db = await getDb(deps);
  const col = getMongoCollection<AdminSettingDoc>(MONGO_COLLECTIONS.adminSettings, db);
  const doc = await col.findOne(
    { key: 'default_commission_rate' },
    { projection: { _id: 0, value: 1 } }
  );
  if (!doc) return null;
  const num = Number(doc.value);
  return Number.isFinite(num) ? num : null;
}

// ===== Payment Orders & Status Helpers =====

export async function findPaymentByIdempotencyKeyMongo(
  idempotencyKey: string,
  deps: FinanceRepoDeps = {}
): Promise<PaymentDoc | null> {
  const safeKey = assertSafeString(idempotencyKey, 'idempotencyKey').trim();
  if (!safeKey) return null;
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  return col.findOne({ idempotencyKey: safeKey });
}

export async function findPaymentByOrderIdMongo(
  providerOrderId: string,
  userId?: number,
  deps: FinanceRepoDeps = {}
): Promise<PaymentDoc | null> {
  const safeOrderId = assertSafeString(providerOrderId, 'providerOrderId').trim();
  if (!safeOrderId) return null;
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const filter: Filter<PaymentDoc> = { providerOrderId: safeOrderId };
  if (userId !== undefined) {
    filter.userId = assertPositiveIntId(userId, 'userId');
  }
  return col.findOne(filter);
}

export async function findPaymentByIdMongo(
  paymentId: number,
  deps: FinanceRepoDeps = {}
): Promise<PaymentDoc | null> {
  const safeId = assertPositiveIntId(paymentId, 'paymentId');
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  return col.findOne({ id: safeId });
}

export async function createPaymentOrderMongo(
  params: {
    userId: number;
    contentId: number;
    provider?: string;
    mode: 'sandbox' | 'live';
    providerOrderId: string;
    amountPaise: number;
    currency?: string;
    idempotencyKey: string;
    receiptNumber: string;
    metadata?: Record<string, unknown> | null;
  },
  deps: FinanceRepoDeps = {}
): Promise<{ payment: PaymentDoc; replayed: boolean }> {
  const userId = assertPositiveIntId(params.userId, 'userId');
  const contentId = assertPositiveIntId(params.contentId, 'contentId');
  const idempotencyKey = assertSafeString(params.idempotencyKey, 'idempotencyKey').trim();
  const providerOrderId = assertSafeString(params.providerOrderId, 'providerOrderId').trim();
  const receiptNumber = assertSafeString(params.receiptNumber, 'receiptNumber').trim();
  if (!idempotencyKey || !providerOrderId || !receiptNumber) {
    throw new FinanceValidationError('Order ID, receipt number, and idempotency key are required.');
  }
  if (!Number.isSafeInteger(params.amountPaise) || params.amountPaise <= 0) {
    throw new FinanceValidationError('Payment amount must be a positive integer in paise.');
  }

  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);

  const existing = await col.findOne({ idempotencyKey });
  if (existing) {
    return { payment: existing, replayed: true };
  }

  const now = new Date();
  const id = await getNextSequenceId(MONGO_COLLECTIONS.payments, { db });
  const doc: PaymentDoc = {
    id,
    userId,
    contentId,
    provider: params.provider || 'razorpay',
    mode: params.mode,
    providerOrderId,
    providerPaymentId: null,
    providerSignature: null,
    amountPaise: params.amountPaise,
    currency: params.currency || 'INR',
    status: 'created',
    idempotencyKey,
    receiptNumber,
    refundReason: null,
    metadata: params.metadata ?? null,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await col.insertOne(doc);
    return { payment: doc, replayed: false };
  } catch (err) {
    if (isDuplicateKeyError(err)) {
      const winner = await col.findOne({ idempotencyKey });
      if (winner) return { payment: winner, replayed: true };
    }
    throw err;
  }
}

export async function markPaymentFailedConditionalMongo(
  params: {
    paymentId?: number;
    providerOrderId?: string;
    reason?: string | null;
  },
  deps: FinanceRepoDeps = {}
): Promise<{ updated: boolean; payment: PaymentDoc | null }> {
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);

  const filter: Filter<PaymentDoc> = { status: 'created' };
  if (params.paymentId !== undefined) {
    filter.id = assertPositiveIntId(params.paymentId, 'paymentId');
  } else if (params.providerOrderId) {
    filter.providerOrderId = assertSafeString(params.providerOrderId, 'providerOrderId').trim();
  } else {
    throw new FinanceValidationError('paymentId or providerOrderId is required.');
  }

  const updateFields: Partial<PaymentDoc> = {
    status: 'failed',
    updatedAt: new Date(),
  };
  if (params.reason !== undefined && params.reason !== null) {
    updateFields.refundReason = params.reason.slice(0, 500);
  }

  const updated = await col.findOneAndUpdate(
    filter,
    { $set: updateFields },
    { returnDocument: 'after' }
  );

  if (updated) {
    return { updated: true, payment: updated };
  }

  const current = await col.findOne(
    params.paymentId !== undefined
      ? { id: params.paymentId }
      : { providerOrderId: params.providerOrderId }
  );
  return { updated: false, payment: current };
}

// ===== Pending Side Effects Helper =====

function readPendingSideEffects(meta: Record<string, unknown> | null | undefined): PendingFinanceSideEffects {
  if (!meta || typeof meta !== 'object') return {};
  const raw = meta.pendingSideEffects;
  if (!raw || typeof raw !== 'object') return {};
  return raw as PendingFinanceSideEffects;
}

function readRefundWorkflow(meta: Record<string, unknown> | null | undefined): RefundWorkflowMeta | null {
  if (!meta || typeof meta !== 'object') return null;
  const raw = meta.refundWorkflow;
  if (!raw || typeof raw !== 'object') return null;
  return raw as RefundWorkflowMeta;
}

function readPreviousAttemptIds(meta: Record<string, unknown> | null | undefined): string[] {
  if (!meta || typeof meta !== 'object') return [];
  const raw = meta.refundAttemptIds;
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

// ===== Idempotent Payment Settlement =====

export interface SettlementContentInfo {
  id: number;
  creatorId: number;
  title: string;
  slug: string;
}

export interface SettleVerifiedPaymentMongoParams {
  paymentId: number;
  providerPaymentId: string;
  providerSignature: string;
  authAligned: boolean;
  contentAligned: boolean;
  communityAligned: boolean;
  resolveContent: (contentId: number, session?: ClientSession) => Promise<SettlementContentInfo | null>;
  resolveCommissionRate: (contentId: number, creatorId: number) => Promise<{
    rate: number;
    source: 'content' | 'creator' | 'platform';
  }>;
  resolveCreatorProfileExistedWhenPg?: (creatorId: number) => Promise<boolean>;
}

export interface SettleVerifiedPaymentMongoResult {
  alreadySettled: boolean;
  payment: PaymentDoc;
  purchase: PurchaseDoc | null;
  split?: CommissionSplitPaise;
  commissionRate?: number;
  sideEffectsPending: boolean;
}

export async function settleVerifiedPaymentMongo(
  params: SettleVerifiedPaymentMongoParams,
  deps: FinanceRepoDeps = {}
): Promise<SettleVerifiedPaymentMongoResult> {
  const safePaymentId = assertPositiveIntId(params.paymentId, 'paymentId');
  const safeProviderPaymentId = assertSafeString(params.providerPaymentId, 'providerPaymentId').trim();
  const safeProviderSignature = assertSafeString(params.providerSignature, 'providerSignature').trim();
  if (!safeProviderPaymentId) {
    throw new FinanceValidationError('providerPaymentId is required.');
  }

  const db = await getDb(deps);
  const client = getClientOrThrow(deps);

  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const purchasesCol = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const commissionsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const transactionsCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const creatorProfilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
  const notificationsCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);

  // Pre-read payment outside tx to resolve content & commission cleanly (re-verified inside tx)
  const prePayment = await paymentsCol.findOne({ id: safePaymentId });
  if (!prePayment) {
    throw new FinanceNotFoundError('Payment order not found');
  }
  if (prePayment.status === 'captured') {
    const existingPurchase = await purchasesCol.findOne({ paymentId: prePayment.id });
    return {
      alreadySettled: true,
      payment: prePayment,
      purchase: existingPurchase,
      sideEffectsPending: hasPendingSideEffects(prePayment.metadata),
    };
  }
  if (prePayment.status === 'refunded') {
    throw new FinanceConflictError('Cannot settle a refunded payment', 'PAYMENT_REFUNDED');
  }

  const preContent = await params.resolveContent(prePayment.contentId);
  if (!preContent) {
    throw new FinanceNotFoundError('Content item no longer exists');
  }

  const { rate, source } = await params.resolveCommissionRate(preContent.id, preContent.creatorId);
  const split = calculateCommissionSplitPaise(prePayment.amountPaise, ratePercentToBps(rate));

  // Resolve creator profile existence for mixed mode prior to tx (authoritative when authAligned)
  let pgCreatorProfileExisted: boolean | null = null;
  if (!params.authAligned && params.resolveCreatorProfileExistedWhenPg) {
    pgCreatorProfileExisted = await params.resolveCreatorProfileExistedWhenPg(preContent.creatorId);
  }

  return withMongoTransaction(
    async (session) => {
      const payment = await paymentsCol.findOne({ id: safePaymentId }, { session });
      if (!payment) {
        throw new FinanceNotFoundError('Payment order not found');
      }
      if (payment.status === 'captured') {
        const existingPurchase = await purchasesCol.findOne({ paymentId: payment.id }, { session });
        return {
          alreadySettled: true,
          payment,
          purchase: existingPurchase,
          sideEffectsPending: hasPendingSideEffects(payment.metadata),
        };
      }
      if (payment.status === 'refunded') {
        throw new FinanceConflictError('Cannot settle a refunded payment', 'PAYMENT_REFUNDED');
      }

      const now = new Date();
      let creatorProfileExistedAtSettlement: boolean | null = pgCreatorProfileExisted;
      if (params.authAligned) {
        const creatorProfile = await creatorProfilesCol.findOne(
          { userId: preContent.creatorId },
          { session, projection: { _id: 0, id: 1, userId: 1 } }
        );
        creatorProfileExistedAtSettlement = Boolean(creatorProfile);
      }

      const pendingSideEffects: PendingFinanceSideEffects = {
        ...readPendingSideEffects(payment.metadata),
      };
      let sideEffectsPending = false;

      if (!params.contentAligned) {
        sideEffectsPending = true;
        pendingSideEffects.contentPurchasesCount = {
          pending: true,
          status: 'pending',
          expectedTargetId: preContent.id,
          dedupKey: `settlement:${payment.id}:content_purchases:${preContent.id}`,
          lastCheckedAt: now.toISOString(),
        };
      }
      if (!params.authAligned && creatorProfileExistedAtSettlement !== false) {
        sideEffectsPending = true;
        pendingSideEffects.creatorTotalSales = {
          pending: true,
          status: 'pending',
          expectedTargetId: preContent.creatorId,
          dedupKey: `settlement:${payment.id}:creator_sales:${preContent.creatorId}`,
          lastCheckedAt: now.toISOString(),
        };
      }
      if (!params.communityAligned) {
        sideEffectsPending = true;
        pendingSideEffects.buyerNotification = {
          pending: true,
          status: 'pending',
          expectedTargetId: payment.userId,
          dedupKey: `settlement:${payment.id}:buyer_notif`,
          lastCheckedAt: now.toISOString(),
        };
        pendingSideEffects.creatorNotification = {
          pending: true,
          status: 'pending',
          expectedTargetId: preContent.creatorId,
          dedupKey: `settlement:${payment.id}:creator_notif`,
          lastCheckedAt: now.toISOString(),
        };
      }

      const nextMeta: Record<string, unknown> = {
        ...(payment.metadata || {}),
        ...(sideEffectsPending ? { pendingSideEffects } : {}),
      };

      let updatedPayment: PaymentDoc | null = null;
      try {
        updatedPayment = await paymentsCol.findOneAndUpdate(
          { id: payment.id, status: { $nin: ['captured', 'refunded'] } },
          {
            $set: {
              status: 'captured',
              providerPaymentId: safeProviderPaymentId,
              providerSignature: safeProviderSignature,
              metadata: nextMeta,
              updatedAt: now,
            },
          },
          { session, returnDocument: 'after' }
        );
      } catch (err) {
        if (isDuplicateKeyError(err)) {
          const existingByProvider = await paymentsCol.findOne(
            { providerPaymentId: safeProviderPaymentId },
            { session }
          );
          if (existingByProvider && existingByProvider.id === payment.id) {
            const existingPurchase = await purchasesCol.findOne({ paymentId: payment.id }, { session });
            return {
              alreadySettled: true,
              payment: existingByProvider,
              purchase: existingPurchase,
              sideEffectsPending: hasPendingSideEffects(existingByProvider.metadata),
            };
          }
          throw new FinanceConflictError(
            'This provider payment ID is already linked to another order.',
            'DUPLICATE_PROVIDER_PAYMENT_ID'
          );
        }
        throw err;
      }

      if (!updatedPayment) {
        const current = await paymentsCol.findOne({ id: payment.id }, { session });
        if (current?.status === 'refunded') {
          throw new FinanceConflictError('Cannot settle a refunded payment', 'PAYMENT_REFUNDED');
        }
        const existingPurchase = await purchasesCol.findOne({ paymentId: payment.id }, { session });
        return {
          alreadySettled: true,
          payment: current ?? payment,
          purchase: existingPurchase,
          sideEffectsPending: hasPendingSideEffects(current?.metadata),
        };
      }

      // Upsert purchase entitlement by (userId, contentId)
      const purchaseSeqId = await getNextSequenceId(MONGO_COLLECTIONS.purchases, { db, session });
      const purchase = await purchasesCol.findOneAndUpdate(
        { userId: payment.userId, contentId: preContent.id },
        {
          $set: {
            paymentId: payment.id,
            pricePaidPaise: split.grossPaise,
            status: 'active',
            purchasedAt: now,
          },
          $setOnInsert: {
            id: purchaseSeqId,
            userId: payment.userId,
            contentId: preContent.id,
          },
        },
        { session, upsert: true, returnDocument: 'after' }
      );

      // Insert commission record (unique paymentId)
      const commId = await getNextSequenceId(MONGO_COLLECTIONS.commissionRecords, { db, session });
      const commDoc: CommissionRecordDoc = {
        id: commId,
        paymentId: payment.id,
        purchaseId: purchase?.id ?? null,
        contentId: preContent.id,
        creatorId: preContent.creatorId,
        grossAmountPaise: split.grossPaise,
        commissionRateBps: split.commissionRateBps,
        commissionSource: source,
        platformCommissionPaise: split.platformCommissionPaise,
        creatorEarningsPaise: split.creatorEarningsPaise,
        status: 'credited',
        creatorProfileExistedAtSettlement,
        reversalShortfallPaise: 0,
        createdAt: now,
      };
      await commissionsCol.insertOne(commDoc, { session });

      // Atomic wallet upsert + $inc
      const walletSeqId = await getNextSequenceId(MONGO_COLLECTIONS.creatorWallets, { db, session });
      await walletsCol.updateOne(
        { creatorId: preContent.creatorId },
        {
          $inc: {
            totalEarningsPaise: split.creatorEarningsPaise,
            availableBalancePaise: split.creatorEarningsPaise,
          },
          $set: { updatedAt: now },
          $setOnInsert: {
            id: walletSeqId,
            creatorId: preContent.creatorId,
            pendingEarningsPaise: 0,
            withdrawnAmountPaise: 0,
          },
        },
        { session, upsert: true }
      );

      // 3 ledger transactions
      const txId1 = await getNextSequenceId(MONGO_COLLECTIONS.transactions, { db, session });
      const txId2 = await getNextSequenceId(MONGO_COLLECTIONS.transactions, { db, session });
      const txId3 = await getNextSequenceId(MONGO_COLLECTIONS.transactions, { db, session });
      await transactionsCol.insertMany(
        [
          {
            id: txId1,
            userId: payment.userId,
            creatorId: preContent.creatorId,
            paymentId: payment.id,
            withdrawalId: null,
            type: 'purchase',
            amountPaise: split.grossPaise,
            direction: 'debit',
            description: `Purchased "${preContent.title}" (Receipt ${payment.receiptNumber})`,
            status: 'completed',
            createdAt: now,
          },
          {
            id: txId2,
            userId: payment.userId,
            creatorId: preContent.creatorId,
            paymentId: payment.id,
            withdrawalId: null,
            type: 'creator_earning',
            amountPaise: split.creatorEarningsPaise,
            direction: 'credit',
            description: `Creator net earnings (${(100 - split.commissionRatePercent).toFixed(0)}%) for "${preContent.title}"`,
            status: 'completed',
            createdAt: now,
          },
          {
            id: txId3,
            userId: payment.userId,
            creatorId: preContent.creatorId,
            paymentId: payment.id,
            withdrawalId: null,
            type: 'platform_commission',
            amountPaise: split.platformCommissionPaise,
            direction: 'credit',
            description: `Platform commission (${split.commissionRatePercent.toFixed(1)}%) for "${preContent.title}"`,
            status: 'completed',
            createdAt: now,
          },
        ],
        { session }
      );

      // Aligned side effects inside the same MongoDB transaction
      if (params.contentAligned) {
        await contentsCol.updateOne(
          { id: preContent.id },
          { $inc: { purchasesCount: 1 } },
          { session }
        );
      }

      if (params.authAligned && creatorProfileExistedAtSettlement) {
        await creatorProfilesCol.updateOne(
          { userId: preContent.creatorId },
          { $inc: { totalSales: 1 } },
          { session }
        );
      }

      if (params.communityAligned) {
        const nId1 = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
        const nId2 = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
        await notificationsCol.insertMany(
          [
            {
              id: nId1,
              userId: payment.userId,
              type: 'purchase_ready',
              title: 'Purchase unlocked in your library',
              message: `"${preContent.title}" is now unlocked. Receipt: ${payment.receiptNumber}.`,
              link: `#/content/${preContent.slug}`,
              isRead: false,
              createdAt: now,
            },
            {
              id: nId2,
              userId: preContent.creatorId,
              type: 'creator_sale',
              title: 'New sale credited to your wallet',
              message: `You earned ₹${paiseToInrString(split.creatorEarningsPaise)} (after ${split.commissionRatePercent.toFixed(1)}% platform commission) from "${preContent.title}".`,
              link: '#/creator/wallet',
              isRead: false,
              createdAt: now,
            },
          ],
          { session }
        );
      }

      return {
        alreadySettled: false,
        payment: updatedPayment,
        purchase: purchase ?? null,
        split,
        commissionRate: split.commissionRatePercent,
        sideEffectsPending,
      };
    },
    { client }
  );
}

// ===== 3-Phase Durable Refund Workflow =====

export interface RazorpayRefundItem {
  id: string;
  amount: number;
  currency?: string;
  status?: string;
  notes?: Record<string, unknown> | null;
  receipt?: string | null;
}

export interface RefundMatchResult {
  outcome:
    | 'confirmed'
    | 'no_match'
    | 'ambiguous_multiple'
    | 'ambiguous_unattributed'
    | 'incomplete_pagination'
    | 'malformed_response'
    | 'partial_refund'
    | 'amount_currency_mismatch';
  matchedRefundId: string | null;
  candidateRefundIds: string[];
  reason: string;
}

function extractRefundIdentity(r: RazorpayRefundItem): {
  noteAttempt: string;
  noteReceipt: string;
} {
  const notes = r.notes && typeof r.notes === 'object' && !Array.isArray(r.notes) ? r.notes : {};
  const noteAttempt =
    typeof (notes as Record<string, unknown>).attemptId === 'string'
      ? String((notes as Record<string, unknown>).attemptId).trim()
      : '';
  const noteReceipt =
    typeof (notes as Record<string, unknown>).receipt === 'string'
      ? String((notes as Record<string, unknown>).receipt).trim()
      : typeof r.receipt === 'string'
        ? r.receipt.trim()
        : '';
  return { noteAttempt, noteReceipt };
}

function isValidExplicitInrCurrency(currency: unknown): boolean {
  return typeof currency === 'string' && currency.trim().toUpperCase() === 'INR';
}

function isValidRefundAmountPaise(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isInteger(amount) && amount > 0;
}

/**
 * Deterministic 3-tier Razorpay refund reconciliation matcher.
 * Refuses to assume missing currency is INR, refuses to ignore partial/malformed refunds,
 * and validates exact amount + explicit INR currency across Tier 1, Tier 2, and Tier 3.
 */
export function matchRazorpayRefundCandidates(params: {
  items: RazorpayRefundItem[];
  paginationComplete: boolean;
  expectedAmountPaise: number;
  receiptNumber: string;
  knownAttemptIds: string[];
  expectedGatewayRefundId?: string | null;
  malformed?: boolean;
}): RefundMatchResult {
  if (!Array.isArray(params.items) || params.malformed) {
    return {
      outcome: 'malformed_response',
      matchedRefundId: null,
      candidateRefundIds: [],
      reason: 'Razorpay refund list response was malformed; cannot safely issue another refund.',
    };
  }

  const allIds = params.items
    .map((r) => (r && typeof r === 'object' && typeof r.id === 'string' ? r.id : ''))
    .filter(Boolean);

  if (!params.paginationComplete) {
    return {
      outcome: 'incomplete_pagination',
      matchedRefundId: null,
      candidateRefundIds: allIds,
      reason: 'Razorpay refunds pagination was incomplete; cannot safely rule out an existing refund.',
    };
  }

  // Validate structural integrity of every returned item before classifying
  for (const item of params.items) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.id !== 'string' ||
      item.id.trim().length === 0 ||
      typeof item.status !== 'string' ||
      item.status.trim().length === 0
    ) {
      return {
        outcome: 'malformed_response',
        matchedRefundId: null,
        candidateRefundIds: allIds,
        reason: 'Razorpay refund item is missing required id/status fields; manual review required.',
      };
    }
  }

  // Evaluate only non-failed refunds
  const activeRefunds = params.items.filter((r) => r.status!.trim().toLowerCase() !== 'failed');

  // Strict validation of amount & explicit currency on ALL non-failed refunds
  for (const r of activeRefunds) {
    if (!isValidRefundAmountPaise(r.amount)) {
      return {
        outcome: 'malformed_response',
        matchedRefundId: null,
        candidateRefundIds: [r.id],
        reason: `Razorpay refund ${r.id} has missing or invalid amount; manual review required.`,
      };
    }
    if (!isValidExplicitInrCurrency(r.currency)) {
      return {
        outcome: 'amount_currency_mismatch',
        matchedRefundId: null,
        candidateRefundIds: [r.id],
        reason: `Razorpay refund ${r.id} has missing or non-INR currency (${String(r.currency)}); manual review required.`,
      };
    }
  }

  // Detect any non-failed partial refund or amount mismatch — never ignore as no_match
  const partialOrMismatched = activeRefunds.filter((r) => r.amount !== params.expectedAmountPaise);
  if (partialOrMismatched.length > 0) {
    const isPartial = partialOrMismatched.some((r) => r.amount < params.expectedAmountPaise);
    return {
      outcome: isPartial ? 'partial_refund' : 'amount_currency_mismatch',
      matchedRefundId: null,
      candidateRefundIds: partialOrMismatched.map((r) => r.id),
      reason: isPartial
        ? `Found ${partialOrMismatched.length} non-failed partial refund(s) on Razorpay; manual review required before any further refund.`
        : `Found ${partialOrMismatched.length} non-failed refund(s) with amount differing from expected ${params.expectedAmountPaise} paise; manual review required.`,
    };
  }

  // Tier 1: Exact gatewayRefundId match (MUST also satisfy exact amount + explicit INR currency above)
  if (params.expectedGatewayRefundId) {
    const exact = activeRefunds.find((r) => r.id === params.expectedGatewayRefundId);
    if (exact) {
      return {
        outcome: 'confirmed',
        matchedRefundId: exact.id,
        candidateRefundIds: [exact.id],
        reason: 'Tier 1 exact gatewayRefundId + exact amount + explicit INR currency match.',
      };
    }
  }

  // Tier 2: notes.attemptId (in knownAttemptIds) OR notes.receipt/receipt === receiptNumber
  //         AND exact amountPaise AND explicit currency === 'INR'
  const attemptSet = new Set(params.knownAttemptIds.filter(Boolean));
  const tier2Matches = activeRefunds.filter((r) => {
    const { noteAttempt, noteReceipt } = extractRefundIdentity(r);
    const matchesIdentity =
      (noteAttempt && attemptSet.has(noteAttempt)) ||
      (params.receiptNumber && noteReceipt === params.receiptNumber);
    return matchesIdentity && r.amount === params.expectedAmountPaise && isValidExplicitInrCurrency(r.currency);
  });

  if (tier2Matches.length === 1) {
    // Also ensure there are no unrelated unattributed active refunds alongside our match
    const otherActive = activeRefunds.filter((r) => r.id !== tier2Matches[0].id);
    if (otherActive.length > 0) {
      return {
        outcome: 'ambiguous_multiple',
        matchedRefundId: null,
        candidateRefundIds: activeRefunds.map((r) => r.id),
        reason: `Multiple active refunds (${activeRefunds.length}) exist on Razorpay; manual review required.`,
      };
    }
    return {
      outcome: 'confirmed',
      matchedRefundId: tier2Matches[0].id,
      candidateRefundIds: [tier2Matches[0].id],
      reason: 'Tier 2 identity (attemptId/receipt) + exact amount + explicit INR currency match.',
    };
  }
  if (tier2Matches.length > 1) {
    return {
      outcome: 'ambiguous_multiple',
      matchedRefundId: null,
      candidateRefundIds: tier2Matches.map((r) => r.id),
      reason: `Multiple (${tier2Matches.length}) Razorpay refunds matched identity and amount; manual review required.`,
    };
  }

  // Tier 3: Unattributed non-failed refunds (missing our attemptId & receipt)
  const unattributed = activeRefunds.filter((r) => {
    const { noteAttempt, noteReceipt } = extractRefundIdentity(r);
    const lacksOurIdentity =
      (!noteAttempt || !attemptSet.has(noteAttempt)) &&
      (!noteReceipt || noteReceipt !== params.receiptNumber);
    return r.amount === params.expectedAmountPaise && lacksOurIdentity;
  });

  if (unattributed.length > 0) {
    return {
      outcome: 'ambiguous_unattributed',
      matchedRefundId: null,
      candidateRefundIds: unattributed.map((r) => r.id),
      reason: `Found ${unattributed.length} unattributed Razorpay refund(s) matching amount without our attemptId/receipt; manual review required.`,
    };
  }

  return {
    outcome: 'no_match',
    matchedRefundId: null,
    candidateRefundIds: [],
    reason: 'No matching or ambiguous non-failed refunds found on Razorpay.',
  };
}

export type ClaimRefundLeaseResult =
  | {
      status: 'already_refunded';
      payment: PaymentDoc;
    }
  | {
      status: 'gateway_refunded';
      payment: PaymentDoc;
      attemptId: string;
      gatewayRefundId: string;
      knownAttemptIds: string[];
    }
  | {
      status: 'claimed';
      payment: PaymentDoc;
      attemptId: string;
      knownAttemptIds: string[];
      mustReconcileGatewayFirst: boolean;
      expectedGatewayRefundId: string | null;
    };

export async function claimRefundLeaseMongo(
  params: {
    paymentId: number;
    reason: string;
    source: 'admin' | 'webhook';
    requestedBy: number | null;
    now?: Date;
    leaseMs?: number;
  },
  deps: FinanceRepoDeps = {}
): Promise<ClaimRefundLeaseResult> {
  const safePaymentId = assertPositiveIntId(params.paymentId, 'paymentId');
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? REFUND_LEASE_MS;
  const leaseExpiresAt = new Date(now.getTime() + leaseMs);
  const newAttemptId = crypto.randomUUID();

  const current = await col.findOne({ id: safePaymentId });
  if (!current) throw new FinanceNotFoundError('Payment not found');
  if (current.status === 'refunded') {
    return { status: 'already_refunded', payment: current };
  }
  if (current.status !== 'captured') {
    throw new FinanceValidationError(
      `Only captured payments can be refunded (current status: ${current.status})`
    );
  }

  const wf = readRefundWorkflow(current.metadata);
  if (wf?.state === 'gateway_refunded' && wf.gatewayRefundId) {
    // Re-claim ownership of Phase 3 if lease expired or idle, preserving gatewayRefundId
    const claimed = await col.findOneAndUpdate(
      {
        id: safePaymentId,
        status: 'captured',
        'metadata.refundWorkflow.attemptId': wf.attemptId,
      },
      {
        $set: {
          'metadata.refundWorkflow.leaseExpiresAt': leaseExpiresAt.toISOString(),
          'metadata.refundWorkflow.updatedAt': now.toISOString(),
          updatedAt: now,
        },
      },
      { returnDocument: 'after' }
    );
    if (!claimed) {
      throw new FinanceConflictError('Refund state changed concurrently; please retry.', 'REFUND_STATE_CHANGED');
    }
    return {
      status: 'gateway_refunded',
      payment: claimed,
      attemptId: wf.attemptId,
      gatewayRefundId: wf.gatewayRefundId,
      knownAttemptIds: [...new Set([...readPreviousAttemptIds(claimed.metadata), wf.attemptId])],
    };
  }

  if (wf?.state === 'in_progress') {
    const expiry = wf.leaseExpiresAt ? new Date(wf.leaseExpiresAt).getTime() : 0;
    if (expiry > now.getTime()) {
      throw new FinanceConflictError(
        'A refund attempt is already in progress for this payment.',
        'REFUND_IN_PROGRESS'
      );
    }
  }

  const isExpiredLeaseTakeover = wf?.state === 'in_progress';
  const isUnknownRecovery = wf?.state === 'gateway_unknown';
  const mustReconcileGatewayFirst = Boolean(isExpiredLeaseTakeover || isUnknownRecovery);
  const previousIds = [...new Set([...readPreviousAttemptIds(current.metadata), ...(wf?.attemptId ? [wf.attemptId] : []), newAttemptId])];

  const nextWf: RefundWorkflowMeta = {
    state: 'in_progress',
    attemptId: newAttemptId,
    attemptCount: (wf?.attemptCount ?? 0) + 1,
    reason: params.reason.slice(0, 500),
    source: params.source,
    requestedBy: params.requestedBy,
    claimedAt: now.toISOString(),
    leaseExpiresAt: leaseExpiresAt.toISOString(),
    gatewayRefundId: wf?.gatewayRefundId ?? null,
    gatewayConfirmedAt: wf?.gatewayConfirmedAt ?? null,
    requiresManualReview: mustReconcileGatewayFirst ? Boolean(wf?.requiresManualReview) : false,
    candidateRefundIds: wf?.candidateRefundIds ?? [],
    lastError: null,
    updatedAt: now.toISOString(),
  };

  // Strict conditional claim filter so two concurrent workers cannot both win
  // AND the DB filter itself enforces lease expiry when taking over an in_progress lease.
  const nowIso = now.toISOString();
  const claimFilter: Filter<PaymentDoc> = wf
    ? isExpiredLeaseTakeover
      ? {
          id: safePaymentId,
          status: 'captured',
          'metadata.refundWorkflow.attemptId': wf.attemptId,
          'metadata.refundWorkflow.state': 'in_progress',
          $or: [
            { 'metadata.refundWorkflow.leaseExpiresAt': { $exists: false } },
            { 'metadata.refundWorkflow.leaseExpiresAt': null },
            { 'metadata.refundWorkflow.leaseExpiresAt': { $lte: nowIso } },
          ],
        }
      : {
          id: safePaymentId,
          status: 'captured',
          'metadata.refundWorkflow.attemptId': wf.attemptId,
          'metadata.refundWorkflow.state': wf.state,
        }
    : {
        id: safePaymentId,
        status: 'captured',
        'metadata.refundWorkflow': { $exists: false },
      };

  const claimed = await col.findOneAndUpdate(
    claimFilter,
    {
      $set: {
        'metadata.refundWorkflow': nextWf,
        'metadata.refundAttemptIds': previousIds.slice(-20),
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    const after = await col.findOne({ id: safePaymentId });
    if (after?.status === 'refunded') {
      return { status: 'already_refunded', payment: after };
    }
    throw new FinanceConflictError(
      'Another worker concurrently claimed the refund lease for this payment.',
      'REFUND_IN_PROGRESS'
    );
  }

  return {
    status: 'claimed',
    payment: claimed,
    attemptId: newAttemptId,
    knownAttemptIds: previousIds,
    mustReconcileGatewayFirst,
    expectedGatewayRefundId: wf?.gatewayRefundId ?? null,
  };
}

export async function persistGatewayRefundedMongo(
  params: {
    paymentId: number;
    attemptId: string;
    gatewayRefundId: string | null;
    now?: Date;
  },
  deps: FinanceRepoDeps = {}
): Promise<{ updated: boolean; reason?: 'already_refunded' | 'stale_owner'; payment: PaymentDoc | null }> {
  const safePaymentId = assertPositiveIntId(params.paymentId, 'paymentId');
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const now = params.now ?? new Date();

  const updated = await col.findOneAndUpdate(
    {
      id: safePaymentId,
      status: 'captured',
      'metadata.refundWorkflow.attemptId': params.attemptId,
    },
    {
      $set: {
        'metadata.refundWorkflow.state': 'gateway_refunded',
        'metadata.refundWorkflow.gatewayRefundId': params.gatewayRefundId,
        'metadata.refundWorkflow.gatewayConfirmedAt': now.toISOString(),
        'metadata.refundWorkflow.requiresManualReview': false,
        'metadata.refundWorkflow.lastError': null,
        'metadata.refundWorkflow.updatedAt': now.toISOString(),
        ...(params.gatewayRefundId ? { 'metadata.razorpayRefundId': params.gatewayRefundId } : {}),
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  if (updated) return { updated: true, payment: updated };

  const current = await col.findOne({ id: safePaymentId });
  if (current?.status === 'refunded') {
    return { updated: false, reason: 'already_refunded', payment: current };
  }
  return { updated: false, reason: 'stale_owner', payment: current };
}

export async function persistGatewayRefundOutcomeMongo(
  params: {
    paymentId: number;
    attemptId: string;
    state: 'failed_retryable' | 'gateway_unknown';
    lastError: string;
    requiresManualReview?: boolean;
    candidateRefundIds?: string[];
    now?: Date;
  },
  deps: FinanceRepoDeps = {}
): Promise<{ updated: boolean; payment: PaymentDoc | null }> {
  const safePaymentId = assertPositiveIntId(params.paymentId, 'paymentId');
  const db = await getDb(deps);
  const col = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const now = params.now ?? new Date();

  const updated = await col.findOneAndUpdate(
    {
      id: safePaymentId,
      status: 'captured',
      'metadata.refundWorkflow.attemptId': params.attemptId,
    },
    {
      $set: {
        'metadata.refundWorkflow.state': params.state,
        'metadata.refundWorkflow.lastError': params.lastError.slice(0, 500),
        'metadata.refundWorkflow.requiresManualReview': Boolean(params.requiresManualReview),
        ...(params.candidateRefundIds
          ? { 'metadata.refundWorkflow.candidateRefundIds': params.candidateRefundIds }
          : {}),
        'metadata.refundWorkflow.updatedAt': now.toISOString(),
        updatedAt: now,
      },
    },
    { returnDocument: 'after' }
  );

  return { updated: Boolean(updated), payment: updated ?? null };
}

export interface FinalizeRefundMongoParams {
  paymentId: number;
  attemptId: string;
  reason: string;
  gatewayRefundId: string | null;
  requestedBy: number | null;
  communityAligned: boolean;
  adminAligned: boolean;
}

export interface FinalizeRefundMongoResult {
  refunded: true;
  alreadyFinalized: boolean;
  paymentId: number;
  gatewayRefundId: string | null;
  shortfall: RefundShortfallMeta | null;
  sideEffectsPending: boolean;
}

export async function finalizeRefundMongo(
  params: FinalizeRefundMongoParams,
  deps: FinanceRepoDeps = {}
): Promise<FinalizeRefundMongoResult> {
  const safePaymentId = assertPositiveIntId(params.paymentId, 'paymentId');
  const db = await getDb(deps);
  const client = getClientOrThrow(deps);

  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const purchasesCol = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const commissionsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const transactionsCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);
  const notificationsCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
  const auditLogsCol = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);

  return withMongoTransaction(
    async (session) => {
      const payment = await paymentsCol.findOne({ id: safePaymentId }, { session });
      if (!payment) throw new FinanceNotFoundError('Payment not found');
      if (payment.status === 'refunded') {
        const wf = readRefundWorkflow(payment.metadata);
        const existingShortfall = (payment.metadata?.refundShortfall as RefundShortfallMeta | undefined) ?? null;
        return {
          refunded: true,
          alreadyFinalized: true,
          paymentId: payment.id,
          gatewayRefundId: wf?.gatewayRefundId ?? (payment.metadata?.razorpayRefundId as string | undefined) ?? null,
          shortfall: existingShortfall,
          sideEffectsPending: hasPendingSideEffects(payment.metadata),
        };
      }

      const now = new Date();
      const pendingSideEffects: PendingFinanceSideEffects = {
        ...readPendingSideEffects(payment.metadata),
      };
      let sideEffectsPending = false;

      // Conditionally transition payment using BOTH status === 'captured' AND attemptId ownership
      const updatedPayment = await paymentsCol.findOneAndUpdate(
        {
          id: safePaymentId,
          status: 'captured',
          'metadata.refundWorkflow.attemptId': params.attemptId,
        },
        {
          $set: {
            status: 'refunded',
            refundReason: params.reason.slice(0, 500),
            'metadata.refundWorkflow.state': 'completed',
            'metadata.refundWorkflow.gatewayRefundId': params.gatewayRefundId,
            'metadata.refundWorkflow.requiresManualReview': false,
            'metadata.refundWorkflow.lastError': null,
            'metadata.refundWorkflow.updatedAt': now.toISOString(),
            ...(params.gatewayRefundId ? { 'metadata.razorpayRefundId': params.gatewayRefundId } : {}),
            updatedAt: now,
          },
        },
        { session, returnDocument: 'after' }
      );

      if (!updatedPayment) {
        const current = await paymentsCol.findOne({ id: safePaymentId }, { session });
        if (current?.status === 'refunded') {
          const wf = readRefundWorkflow(current.metadata);
          const existingShortfall = (current.metadata?.refundShortfall as RefundShortfallMeta | undefined) ?? null;
          return {
            refunded: true,
            alreadyFinalized: true,
            paymentId: current.id,
            gatewayRefundId: wf?.gatewayRefundId ?? null,
            shortfall: existingShortfall,
            sideEffectsPending: hasPendingSideEffects(current.metadata),
          };
        }
        throw new FinanceConflictError(
          'Refund ownership changed before finalization; stale worker aborted.',
          'REFUND_STALE_OWNER'
        );
      }

      // Mark purchase refunded
      await purchasesCol.updateMany(
        { paymentId: payment.id },
        { $set: { status: 'refunded' } },
        { session }
      );

      const comm = await commissionsCol.findOne({ paymentId: payment.id }, { session });
      let shortfall: RefundShortfallMeta | null = null;

      if (comm && comm.status === 'credited') {
        const commReversed = await commissionsCol.findOneAndUpdate(
          { id: comm.id, status: 'credited' },
          { $set: { status: 'reversed' } },
          { session, returnDocument: 'after' }
        );

        if (commReversed) {
          const reversalPaise = comm.creatorEarningsPaise;
          const wallet = await walletsCol.findOne({ creatorId: comm.creatorId }, { session });

          if (!wallet) {
            shortfall = {
              buyerRefundPaise: payment.amountPaise,
              creatorReversalPaise: reversalPaise,
              availableDeductedPaise: 0,
              availableShortfallPaise: reversalPaise,
              totalDeductedPaise: 0,
              totalShortfallPaise: reversalPaise,
              walletAvailableBeforePaise: 0,
              walletPendingBeforePaise: 0,
              walletWithdrawnBeforePaise: 0,
              walletMissing: true,
              recoveryStatus: 'pending_recovery',
              recordedAt: now.toISOString(),
            };
          } else {
            const availBefore = wallet.availableBalancePaise;
            const totalBefore = wallet.totalEarningsPaise;
            const availDeducted = Math.min(availBefore, reversalPaise);
            const totalDeducted = Math.min(totalBefore, reversalPaise);
            const availShortfall = reversalPaise - availDeducted;
            const totalShortfall = reversalPaise - totalDeducted;

            await walletsCol.updateOne(
              { creatorId: comm.creatorId },
              {
                $set: {
                  availableBalancePaise: availBefore - availDeducted,
                  totalEarningsPaise: totalBefore - totalDeducted,
                  updatedAt: now,
                },
              },
              { session }
            );

            if (availShortfall > 0 || totalShortfall > 0) {
              shortfall = {
                buyerRefundPaise: payment.amountPaise,
                creatorReversalPaise: reversalPaise,
                availableDeductedPaise: availDeducted,
                availableShortfallPaise: availShortfall,
                totalDeductedPaise: totalDeducted,
                totalShortfallPaise: totalShortfall,
                walletAvailableBeforePaise: availBefore,
                walletPendingBeforePaise: wallet.pendingEarningsPaise,
                walletWithdrawnBeforePaise: wallet.withdrawnAmountPaise,
                walletMissing: false,
                recoveryStatus: 'pending_recovery',
                recordedAt: now.toISOString(),
              };
            }
          }

          if (shortfall) {
            const recordedShortfallPaise = Math.max(
              shortfall.availableShortfallPaise,
              shortfall.totalShortfallPaise
            );
            await commissionsCol.updateOne(
              { id: comm.id },
              { $set: { reversalShortfallPaise: recordedShortfallPaise } },
              { session }
            );
            await paymentsCol.updateOne(
              { id: payment.id },
              { $set: { 'metadata.refundShortfall': shortfall } },
              { session }
            );

            if (params.adminAligned) {
              const auditId = await getNextSequenceId(MONGO_COLLECTIONS.auditLogs, { db, session });
              await auditLogsCol.insertOne(
                {
                  id: auditId,
                  actorId: params.requestedBy,
                  action: 'refund_wallet_shortfall',
                  entityType: 'payment',
                  entityId: String(payment.id),
                  details: {
                    creatorId: comm.creatorId,
                    commissionRecordId: comm.id,
                    ...shortfall,
                  },
                  ipAddress: null,
                  createdAt: now,
                },
                { session }
              );
            } else {
              sideEffectsPending = true;
              pendingSideEffects.shortfallAudit = {
                pending: true,
                status: 'pending',
                expectedTargetId: payment.id,
                dedupKey: `refund:${payment.id}:shortfall_audit`,
                action: 'refund_wallet_shortfall',
                actorId: params.requestedBy,
                lastCheckedAt: now.toISOString(),
              };
            }
          }

          // Exactly one refund ledger row with full gross buyer refund amount
          const txId = await getNextSequenceId(MONGO_COLLECTIONS.transactions, { db, session });
          await transactionsCol.insertOne(
            {
              id: txId,
              userId: payment.userId,
              creatorId: comm.creatorId,
              paymentId: payment.id,
              withdrawalId: null,
              type: 'refund',
              amountPaise: payment.amountPaise,
              direction: 'debit',
              description: `Refund issued for receipt ${payment.receiptNumber}: ${params.reason}`,
              status: 'completed',
              createdAt: now,
            },
            { session }
          );

          if (params.communityAligned) {
            const nId1 = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
            const nId2 = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
            await notificationsCol.insertMany(
              [
                {
                  id: nId1,
                  userId: payment.userId,
                  type: 'refund',
                  title: 'Payment refunded',
                  message: `Your payment of ₹${paiseToInrString(payment.amountPaise)} (Receipt ${payment.receiptNumber}) has been refunded. Reason: ${params.reason}`,
                  link: '#/dashboard/history',
                  isRead: false,
                  createdAt: now,
                },
                {
                  id: nId2,
                  userId: comm.creatorId,
                  type: 'refund',
                  title: 'Sale refunded and earnings reversed',
                  message: `₹${paiseToInrString(comm.creatorEarningsPaise)} was reversed due to a refund on receipt ${payment.receiptNumber}.`,
                  link: '#/creator/transactions',
                  isRead: false,
                  createdAt: now,
                },
              ],
              { session }
            );
          } else {
            sideEffectsPending = true;
            pendingSideEffects.refundBuyerNotification = {
              pending: true,
              status: 'pending',
              expectedTargetId: payment.userId,
              dedupKey: `refund:${payment.id}:buyer_notif`,
              lastCheckedAt: now.toISOString(),
            };
            pendingSideEffects.refundCreatorNotification = {
              pending: true,
              status: 'pending',
              expectedTargetId: comm.creatorId,
              dedupKey: `refund:${payment.id}:creator_notif`,
              lastCheckedAt: now.toISOString(),
            };
          }
        }
      }

      if (sideEffectsPending) {
        await paymentsCol.updateOne(
          { id: payment.id },
          { $set: { 'metadata.pendingSideEffects': pendingSideEffects } },
          { session }
        );
      }

      return {
        refunded: true,
        alreadyFinalized: false,
        paymentId: payment.id,
        gatewayRefundId: params.gatewayRefundId,
        shortfall,
        sideEffectsPending,
      };
    },
    { client }
  );
}

// ===== Wallets & Withdrawals =====

export async function ensureCreatorWalletMongo(
  creatorId: number,
  deps: FinanceRepoDeps = {}
): Promise<CreatorWalletDoc> {
  const safeId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await getDb(deps);
  const col = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const existing = await col.findOne({ creatorId: safeId });
  if (existing) return existing;

  const seqId = await getNextSequenceId(MONGO_COLLECTIONS.creatorWallets, { db });
  const now = new Date();
  const updated = await col.findOneAndUpdate(
    { creatorId: safeId },
    {
      $setOnInsert: {
        id: seqId,
        creatorId: safeId,
        totalEarningsPaise: 0,
        pendingEarningsPaise: 0,
        availableBalancePaise: 0,
        withdrawnAmountPaise: 0,
        updatedAt: now,
      },
    },
    { upsert: true, returnDocument: 'after' }
  );
  return updated!;
}

export async function getCreatorWalletMongo(
  creatorId: number,
  deps: FinanceRepoDeps = {}
): Promise<CreatorWalletDoc | null> {
  const safeId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await getDb(deps);
  const col = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  return col.findOne({ creatorId: safeId });
}

export async function getCreatorWalletsByCreatorIdsMongo(
  creatorIds: number[],
  deps: FinanceRepoDeps = {}
): Promise<Map<number, CreatorWalletDoc>> {
  const map = new Map<number, CreatorWalletDoc>();
  const unique = [...new Set(creatorIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return map;
  const db = await getDb(deps);
  const col = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const docs = await col.find({ creatorId: { $in: unique } }).toArray();
  for (const d of docs) {
    map.set(d.creatorId, d);
  }
  return map;
}

export async function requestWithdrawalMongo(
  params: {
    creatorId: number;
    amountPaise: number;
    payoutMethod: string;
    payoutDetails: Record<string, string>;
    creatorName: string;
    adminUserIds: number[];
    communityAligned: boolean;
  },
  deps: FinanceRepoDeps = {}
): Promise<{ withdrawal: WithdrawalDoc; sideEffectsPending: boolean }> {
  const creatorId = assertPositiveIntId(params.creatorId, 'creatorId');
  if (!Number.isSafeInteger(params.amountPaise) || params.amountPaise < MIN_WITHDRAWAL_PAISE) {
    throw new FinanceValidationError('Minimum withdrawal amount is ₹100.00.');
  }

  const db = await getDb(deps);
  const client = getClientOrThrow(deps);

  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const withdrawalsCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  const transactionsCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);
  const notificationsCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);

  return withMongoTransaction(
    async (session) => {
      const now = new Date();
      // Atomic balance guard: prevents double-spend under concurrent withdrawal requests
      const debited = await walletsCol.findOneAndUpdate(
        {
          creatorId,
          availableBalancePaise: { $gte: params.amountPaise },
        },
        {
          $inc: {
            availableBalancePaise: -params.amountPaise,
            pendingEarningsPaise: params.amountPaise,
          },
          $set: { updatedAt: now },
        },
        { session, returnDocument: 'after' }
      );

      if (!debited) {
        throw new FinanceValidationError('Insufficient available balance for withdrawal.');
      }

      const wId = await getNextSequenceId(MONGO_COLLECTIONS.withdrawals, { db, session });
      const pendingSideEffects: PendingFinanceSideEffects = {};
      let sideEffectsPending = false;
      if (!params.communityAligned && params.adminUserIds.length > 0) {
        sideEffectsPending = true;
        pendingSideEffects.adminNotifications = {
          pending: true,
          status: 'pending',
          pendingAdminIds: params.adminUserIds,
          dedupKey: `withdrawal:${wId}:admin_notifs`,
          lastCheckedAt: now.toISOString(),
        };
      }

      const withdrawal: WithdrawalDoc = {
        id: wId,
        creatorId,
        amountPaise: params.amountPaise,
        payoutMethod: params.payoutMethod,
        payoutDetails: params.payoutDetails,
        status: 'pending',
        adminNote: null,
        payoutReference: null,
        reviewedBy: null,
        reviewedAt: null,
        paidAt: null,
        ...(sideEffectsPending ? { metadata: { pendingSideEffects } } : {}),
        createdAt: now,
      };
      await withdrawalsCol.insertOne(withdrawal, { session });

      const txId = await getNextSequenceId(MONGO_COLLECTIONS.transactions, { db, session });
      await transactionsCol.insertOne(
        {
          id: txId,
          userId: creatorId,
          creatorId,
          paymentId: null,
          withdrawalId: wId,
          type: 'withdrawal',
          amountPaise: params.amountPaise,
          direction: 'debit',
          description: `Withdrawal request #${wId} via ${params.payoutMethod.toUpperCase()}`,
          status: 'pending',
          createdAt: now,
        },
        { session }
      );

      if (params.communityAligned && params.adminUserIds.length > 0) {
        const docs: NotificationDoc[] = [];
        for (const adminId of params.adminUserIds) {
          const nId = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
          docs.push({
            id: nId,
            userId: adminId,
            type: 'withdrawal_request',
            title: 'New creator withdrawal request',
            message: `${params.creatorName} requested ₹${paiseToInrString(params.amountPaise)} via ${params.payoutMethod.toUpperCase()}.`,
            link: '#/admin/withdrawals',
            isRead: false,
            createdAt: now,
          });
        }
        await notificationsCol.insertMany(docs, { session });
      }

      return { withdrawal, sideEffectsPending };
    },
    { client }
  );
}

export async function transitionWithdrawalMongo(
  params: {
    withdrawalId: number;
    action: 'approve' | 'reject' | 'paid';
    adminId: number;
    adminNote?: string | null;
    payoutReference?: string | null;
    communityAligned: boolean;
    adminAligned: boolean;
  },
  deps: FinanceRepoDeps = {}
): Promise<{ withdrawal: WithdrawalDoc; status: 'approved' | 'rejected' | 'paid'; sideEffectsPending: boolean }> {
  const safeId = assertPositiveIntId(params.withdrawalId, 'withdrawalId');
  const payoutRef = (params.payoutReference || '').trim();
  if (params.action === 'paid' && payoutRef.length < 4) {
    throw new FinanceValidationError('Payout transaction reference (UTR/Ref ID) is required.');
  }

  const allowedSourceStatuses: Record<'approve' | 'reject' | 'paid', Array<'pending' | 'approved'>> = {
    approve: ['pending'],
    reject: ['pending', 'approved'],
    paid: ['approved'],
  };
  const nextStatus: Record<'approve' | 'reject' | 'paid', 'approved' | 'rejected' | 'paid'> = {
    approve: 'approved',
    reject: 'rejected',
    paid: 'paid',
  };

  const targetStatus = nextStatus[params.action];
  const db = await getDb(deps);
  const client = getClientOrThrow(deps);

  const withdrawalsCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const transactionsCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);
  const notificationsCol = getMongoCollection<NotificationDoc>(MONGO_COLLECTIONS.notifications, db);
  const auditLogsCol = getMongoCollection<AuditLogDoc>(MONGO_COLLECTIONS.auditLogs, db);

  return withMongoTransaction(
    async (session) => {
      const now = new Date();
      const updated = await withdrawalsCol.findOneAndUpdate(
        {
          id: safeId,
          status: { $in: allowedSourceStatuses[params.action] },
        },
        {
          $set: {
            status: targetStatus,
            adminNote: params.adminNote ?? null,
            reviewedBy: params.adminId,
            reviewedAt: now,
            ...(params.action === 'paid' ? { payoutReference: payoutRef, paidAt: now } : {}),
          },
        },
        { session, returnDocument: 'after' }
      );

      if (!updated) {
        const existing = await withdrawalsCol.findOne({ id: safeId }, { session });
        if (!existing) {
          throw new FinanceNotFoundError('Withdrawal not found.');
        }
        throw new FinanceConflictError(
          `Cannot transition withdrawal from "${existing.status}" to "${targetStatus}".`,
          'INVALID_WITHDRAWAL_TRANSITION'
        );
      }

      if (params.action === 'reject') {
        await walletsCol.updateOne(
          { creatorId: updated.creatorId },
          {
            $inc: {
              pendingEarningsPaise: -updated.amountPaise,
              availableBalancePaise: updated.amountPaise,
            },
            $set: { updatedAt: now },
          },
          { session }
        );
        await transactionsCol.updateMany(
          { withdrawalId: updated.id },
          { $set: { status: 'reversed' } },
          { session }
        );
      } else if (params.action === 'paid') {
        await walletsCol.updateOne(
          { creatorId: updated.creatorId },
          {
            $inc: {
              pendingEarningsPaise: -updated.amountPaise,
              withdrawnAmountPaise: updated.amountPaise,
            },
            $set: { updatedAt: now },
          },
          { session }
        );
        await transactionsCol.updateMany(
          { withdrawalId: updated.id },
          { $set: { status: 'completed' } },
          { session }
        );
      }

      const pendingSideEffects: PendingFinanceSideEffects = {
        ...readPendingSideEffects(updated.metadata ?? null),
      };
      let sideEffectsPending = false;

      if (params.communityAligned) {
        const nId = await getNextSequenceId(MONGO_COLLECTIONS.notifications, { db, session });
        await notificationsCol.insertOne(
          {
            id: nId,
            userId: updated.creatorId,
            type: 'withdrawal_status',
            title:
              targetStatus === 'paid'
                ? 'Withdrawal paid'
                : targetStatus === 'approved'
                  ? 'Withdrawal approved'
                  : 'Withdrawal rejected',
            message:
              targetStatus === 'paid'
                ? `Your withdrawal of ₹${paiseToInrString(updated.amountPaise)} has been paid. Ref: ${payoutRef}`
                : targetStatus === 'approved'
                  ? `Your withdrawal of ₹${paiseToInrString(updated.amountPaise)} is approved and queued for payout.`
                  : `Your withdrawal of ₹${paiseToInrString(updated.amountPaise)} was rejected and returned to available balance.${params.adminNote ? ` Reason: ${params.adminNote}` : ''}`,
            link: '#/creator/withdrawals',
            isRead: false,
            createdAt: now,
          },
          { session }
        );
      } else {
        sideEffectsPending = true;
        pendingSideEffects.statusNotification = {
          pending: true,
          status: 'pending',
          expectedTargetId: updated.creatorId,
          targetStatus,
          dedupKey: `withdrawal:${updated.id}:status:${targetStatus}:notif`,
          lastCheckedAt: now.toISOString(),
        };
      }

      if (params.adminAligned) {
        const auditId = await getNextSequenceId(MONGO_COLLECTIONS.auditLogs, { db, session });
        await auditLogsCol.insertOne(
          {
            id: auditId,
            actorId: params.adminId,
            action: `withdrawal_${targetStatus}`,
            entityType: 'withdrawal',
            entityId: String(updated.id),
            details: {
              amountInr: paiseToInrString(updated.amountPaise),
              payoutReference: params.action === 'paid' ? payoutRef : null,
              adminNote: params.adminNote ?? null,
            },
            ipAddress: null,
            createdAt: now,
          },
          { session }
        );
      } else {
        sideEffectsPending = true;
        pendingSideEffects.adminAudit = {
          pending: true,
          status: 'pending',
          expectedTargetId: updated.id,
          action: `withdrawal_${targetStatus}`,
          actorId: params.adminId,
          dedupKey: `withdrawal:${updated.id}:status:${targetStatus}:audit`,
          lastCheckedAt: now.toISOString(),
        };
      }

      if (sideEffectsPending) {
        await withdrawalsCol.updateOne(
          { id: updated.id },
          { $set: { 'metadata.pendingSideEffects': pendingSideEffects } },
          { session }
        );
      }

      return { withdrawal: updated, status: targetStatus, sideEffectsPending };
    },
    { client }
  );
}

// ===== Reads, Guards & Aggregations =====

export function hasPendingSideEffects(meta: Record<string, unknown> | null | undefined): boolean {
  const pse = readPendingSideEffects(meta);
  for (const [key, val] of Object.entries(pse)) {
    if (key === 'attemptId' || key === 'leaseExpiresAt') continue;
    if (val && typeof val === 'object' && (val as PendingSideEffectEntry).pending === true) {
      return true;
    }
  }
  return false;
}

export async function hasActivePurchaseMongo(
  userId: number,
  contentId: number,
  deps: FinanceRepoDeps = {}
): Promise<boolean> {
  const safeUser = assertPositiveIntId(userId, 'userId');
  const safeContent = assertPositiveIntId(contentId, 'contentId');
  const db = await getDb(deps);
  const col = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const doc = await col.findOne(
    { userId: safeUser, contentId: safeContent, status: 'active' },
    { projection: { _id: 0, id: 1 } }
  );
  return Boolean(doc);
}

export async function getUserPurchasedContentIdsMongo(
  userId: number,
  deps: FinanceRepoDeps = {}
): Promise<number[]> {
  const safeUser = assertPositiveIntId(userId, 'userId');
  const db = await getDb(deps);
  const col = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const docs = await col
    .find({ userId: safeUser, status: 'active' }, { projection: { _id: 0, contentId: 1 } })
    .toArray();
  return docs.map((d) => d.contentId);
}

export async function hasFinancialReferencesForContentMongo(
  contentId: number,
  deps: FinanceRepoDeps = {}
): Promise<boolean> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const db = await getDb(deps);
  const purchasesCol = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const commissionsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);

  const [pRow, cRow, payRow] = await Promise.all([
    purchasesCol.findOne({ contentId: safeId }, { projection: { _id: 0, id: 1 } }),
    commissionsCol.findOne({ contentId: safeId }, { projection: { _id: 0, id: 1 } }),
    paymentsCol.findOne({ contentId: safeId, status: 'captured' }, { projection: { _id: 0, id: 1 } }),
  ]);
  return Boolean(pRow || cRow || payRow);
}

export async function listUserPurchasesAndPaymentsMongo(
  userId: number,
  deps: FinanceRepoDeps = {}
): Promise<{
  purchases: PurchaseDoc[];
  payments: PaymentDoc[];
}> {
  const safeUser = assertPositiveIntId(userId, 'userId');
  const db = await getDb(deps);
  const purchasesCol = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const [purchaseRows, paymentRows] = await Promise.all([
    purchasesCol.find({ userId: safeUser }).sort({ purchasedAt: -1 }).toArray(),
    paymentsCol.find({ userId: safeUser }).sort({ createdAt: -1 }).toArray(),
  ]);
  return { purchases: purchaseRows, payments: paymentRows };
}

export async function listCreatorFinanceDashboardMongo(
  creatorId: number,
  deps: FinanceRepoDeps = {}
): Promise<{
  wallet: CreatorWalletDoc | null;
  commissions: CommissionRecordDoc[];
  withdrawals: WithdrawalDoc[];
  transactions: TransactionDoc[];
}> {
  const safeId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await getDb(deps);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const commissionsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const withdrawalsCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  const transactionsCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);

  const [wallet, commissions, withdrawals, transactions] = await Promise.all([
    walletsCol.findOne({ creatorId: safeId }),
    commissionsCol.find({ creatorId: safeId }).sort({ createdAt: -1 }).limit(100).toArray(),
    withdrawalsCol.find({ creatorId: safeId }).sort({ createdAt: -1 }).limit(100).toArray(),
    transactionsCol.find({ creatorId: safeId }).sort({ createdAt: -1 }).limit(100).toArray(),
  ]);

  return { wallet, commissions, withdrawals, transactions };
}

export async function listCreatorOverviewFinanceMongo(
  creatorId: number,
  deps: FinanceRepoDeps = {}
): Promise<{
  wallet: CreatorWalletDoc | null;
  creditedCommissions: CommissionRecordDoc[];
  recentTransactions: TransactionDoc[];
  pendingWithdrawalsCount: number;
}> {
  const safeId = assertPositiveIntId(creatorId, 'creatorId');
  const db = await getDb(deps);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const commissionsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const withdrawalsCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  const transactionsCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);

  const [wallet, creditedCommissions, recentTransactions, pendingWithdrawalsCount] = await Promise.all([
    walletsCol.findOne({ creatorId: safeId }),
    commissionsCol.find({ creatorId: safeId, status: 'credited' }).sort({ createdAt: -1 }).toArray(),
    transactionsCol.find({ creatorId: safeId }).sort({ createdAt: -1 }).limit(20).toArray(),
    withdrawalsCol.countDocuments({ creatorId: safeId, status: { $in: ['pending', 'approved'] } }),
  ]);

  return { wallet, creditedCommissions, recentTransactions, pendingWithdrawalsCount };
}

export async function sumCreatorEarningsByContentIdsMongo(
  contentIds: number[],
  deps: FinanceRepoDeps = {}
): Promise<Map<number, { earningsPaise: number; grossPaise: number; salesCount: number }>> {
  const result = new Map<number, { earningsPaise: number; grossPaise: number; salesCount: number }>();
  const unique = [...new Set(contentIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return result;

  const db = await getDb(deps);
  const col = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const docs = await col
    .find({ contentId: { $in: unique }, status: 'credited' })
    .toArray();

  for (const d of docs) {
    const prev = result.get(d.contentId) ?? { earningsPaise: 0, grossPaise: 0, salesCount: 0 };
    prev.earningsPaise += d.creatorEarningsPaise;
    prev.grossPaise += d.grossAmountPaise;
    prev.salesCount += 1;
    result.set(d.contentId, prev);
  }
  return result;
}

export async function getContentLifetimeEarningsStatsMongo(
  contentId: number,
  deps: FinanceRepoDeps = {}
): Promise<{
  grossPaise: number;
  creatorEarningsPaise: number;
  platformCommissionPaise: number;
  salesCount: number;
  refundedCount: number;
}> {
  const safeId = assertPositiveIntId(contentId, 'contentId');
  const db = await getDb(deps);
  const col = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const docs = await col.find({ contentId: safeId }).toArray();
  let grossPaise = 0;
  let creatorEarningsPaise = 0;
  let platformCommissionPaise = 0;
  let salesCount = 0;
  let refundedCount = 0;
  for (const d of docs) {
    if (d.status === 'credited') {
      grossPaise += d.grossAmountPaise;
      creatorEarningsPaise += d.creatorEarningsPaise;
      platformCommissionPaise += d.platformCommissionPaise;
      salesCount += 1;
    } else if (d.status === 'reversed') {
      refundedCount += 1;
    }
  }
  return { grossPaise, creatorEarningsPaise, platformCommissionPaise, salesCount, refundedCount };
}

export async function listAdminTransactionsRawMongo(
  deps: FinanceRepoDeps = {},
  limit = 200
): Promise<{
  transactions: TransactionDoc[];
  payments: PaymentDoc[];
  commissions: CommissionRecordDoc[];
}> {
  const db = await getDb(deps);
  const txCol = getMongoCollection<TransactionDoc>(MONGO_COLLECTIONS.transactions, db);
  const payCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const commCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const [txRows, payRows, commRows] = await Promise.all([
    txCol.find({}).sort({ createdAt: -1 }).limit(limit).toArray(),
    payCol.find({}).sort({ createdAt: -1 }).limit(limit).toArray(),
    commCol.find({}).sort({ createdAt: -1 }).limit(limit).toArray(),
  ]);
  return { transactions: txRows, payments: payRows, commissions: commRows };
}

export async function listAdminWithdrawalsRawMongo(
  deps: FinanceRepoDeps = {},
  limit = 200
): Promise<WithdrawalDoc[]> {
  const db = await getDb(deps);
  const col = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  return col.find({}).sort({ createdAt: -1 }).limit(limit).toArray();
}

export async function getAdminFinanceOverviewAggMongo(
  deps: FinanceRepoDeps = {}
): Promise<{
  totalRevenuePaise: number;
  platformCommissionPaise: number;
  creatorEarningsPaise: number;
  capturedPaymentsCount: number;
  pendingWithdrawalsCount: number;
  pendingWithdrawalsPaise: number;
  paidWithdrawalsPaise: number;
  revenueTrend: Array<{ month: string; revenueInr: number; commissionInr: number }>;
}> {
  const db = await getDb(deps);
  const payCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const commCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const wCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);

  const [capturedPayments, creditedComms, allWithdrawals] = await Promise.all([
    payCol.find({ status: 'captured' }).toArray(),
    commCol.find({ status: 'credited' }).toArray(),
    wCol.find({}).toArray(),
  ]);

  let totalRevenuePaise = 0;
  const monthBuckets = new Map<string, { revenuePaise: number; commissionPaise: number }>();
  for (const p of capturedPayments) {
    totalRevenuePaise += p.amountPaise;
    const key = p.createdAt.toISOString().slice(0, 7);
    const bucket = monthBuckets.get(key) ?? { revenuePaise: 0, commissionPaise: 0 };
    bucket.revenuePaise += p.amountPaise;
    monthBuckets.set(key, bucket);
  }

  let platformCommissionPaise = 0;
  let creatorEarningsPaise = 0;
  for (const c of creditedComms) {
    platformCommissionPaise += c.platformCommissionPaise;
    creatorEarningsPaise += c.creatorEarningsPaise;
    const key = c.createdAt.toISOString().slice(0, 7);
    const bucket = monthBuckets.get(key) ?? { revenuePaise: 0, commissionPaise: 0 };
    bucket.commissionPaise += c.platformCommissionPaise;
    monthBuckets.set(key, bucket);
  }

  let pendingWithdrawalsCount = 0;
  let pendingWithdrawalsPaise = 0;
  let paidWithdrawalsPaise = 0;
  for (const w of allWithdrawals) {
    if (w.status === 'pending' || w.status === 'approved') {
      pendingWithdrawalsCount += 1;
      pendingWithdrawalsPaise += w.amountPaise;
    } else if (w.status === 'paid') {
      paidWithdrawalsPaise += w.amountPaise;
    }
  }

  const revenueTrend = [...monthBuckets.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-12)
    .map(([month, b]) => ({
      month,
      revenueInr: paiseToInrNumber(b.revenuePaise),
      commissionInr: paiseToInrNumber(b.commissionPaise),
    }));

  return {
    totalRevenuePaise,
    platformCommissionPaise,
    creatorEarningsPaise,
    capturedPaymentsCount: capturedPayments.length,
    pendingWithdrawalsCount,
    pendingWithdrawalsPaise,
    paidWithdrawalsPaise,
    revenueTrend,
  };
}

export async function sumCapturedSpentByUsersMongo(
  userIds: number[],
  deps: FinanceRepoDeps = {}
): Promise<Map<number, number>> {
  const map = new Map<number, number>();
  const unique = [...new Set(userIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return map;
  const db = await getDb(deps);
  const payCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const docs = await payCol.find({ userId: { $in: unique }, status: 'captured' }).toArray();
  for (const d of docs) {
    map.set(d.userId, (map.get(d.userId) ?? 0) + d.amountPaise);
  }
  return map;
}

export async function listUserPaymentsForDossierMongo(
  userId: number,
  deps: FinanceRepoDeps = {},
  limit = 50
): Promise<PaymentDoc[]> {
  const safeId = assertPositiveIntId(userId, 'userId');
  const db = await getDb(deps);
  const payCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  return payCol.find({ userId: safeId }).sort({ createdAt: -1 }).limit(limit).toArray();
}

// ===== Option A Mixed-Backend Reconciler =====

export type CounterReconcileOutcome =
  | {
      status: 'repaired' | 'already_synced' | 'mismatch_higher' | 'mismatch_concurrent_increase' | 'target_missing';
      preLockValue: number | null;
      observedPgValue: number | null;
      computedTarget: number;
      delta: number | null;
      requiresManualReview: boolean;
    };

export interface FinanceReconcilerPgAdapter {
  /**
   * Acquires `pg_advisory_xact_lock(hashtextextended('finance:content_purchases:<id>', 0))`
   * and reconciles `contents.purchases_count` without modifying PG schema.
   */
  reconcileContentPurchasesCounter(
    contentId: number,
    expectedTarget: number
  ): Promise<CounterReconcileOutcome>;
  /**
   * Acquires `pg_advisory_xact_lock(hashtextextended('finance:creator_sales:<id>', 0))`
   * and reconciles `creator_profiles.total_sales` respecting `[knownIncremented, knownIncremented + unknownHistorical]`.
   */
  reconcileCreatorTotalSalesCounter(
    creatorId: number,
    knownIncremented: number,
    unknownHistorical: number
  ): Promise<CounterReconcileOutcome>;
  /**
   * Acquires `pg_advisory_xact_lock(hashtextextended(dedupKey, 0))` + lookup-before-insert.
   */
  insertNotificationWithAdvisoryLock(params: {
    dedupKey: string;
    userId: number;
    type: string;
    title: string;
    message: string;
    link: string;
  }): Promise<{ inserted: boolean }>;
  /**
   * Acquires `pg_advisory_xact_lock(hashtextextended(dedupKey, 0))` + lookup-before-insert.
   */
  insertAuditLogWithAdvisoryLock(params: {
    dedupKey: string;
    actorId: number | null;
    action: string;
    entityType: string;
    entityId: string;
    details: Record<string, unknown>;
  }): Promise<{ inserted: boolean }>;
}

export interface ReconcileFinanceSideEffectsReport {
  scannedPayments: number;
  scannedWithdrawals: number;
  syncedMarkers: number;
  manualReviewMarkers: number;
  failedMarkers: number;
  details: Array<{
    entityType: 'payment' | 'withdrawal';
    entityId: number;
    marker: string;
    status: string;
    message?: string;
  }>;
}

/**
 * Reconciles durable `metadata.pendingSideEffects` markers from authoritative MongoDB
 * finance records into PostgreSQL using Option A advisory locks (zero PG DDL).
 *
 * Guarantees:
 * - Never clears a marker unless verified synced.
 * - Preserves higher PG counters and flags `mismatch_higher` / `mismatch_concurrent_increase`
 *   for manual review.
 * - Uses Mongo lease claim (`pendingSideEffects.attemptId` + `leaseExpiresAt`) to avoid
 *   duplicate worker sweeps.
 * - Emits structured JSON failure logs on errors without silent fallbacks.
 */
export async function reconcilePendingFinanceSideEffectsMongo(
  params: {
    pgAdapter: FinanceReconcilerPgAdapter;
    limit?: number;
    now?: Date;
    leaseMs?: number;
    resolveContentInfo?: (contentId: number) => Promise<{ title: string; slug: string; creatorId: number } | null>;
  },
  deps: FinanceRepoDeps = {}
): Promise<ReconcileFinanceSideEffectsReport> {
  const db = await getDb(deps);
  const payCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);
  const commCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const wCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? SIDE_EFFECT_LEASE_MS;
  const limit = params.limit ?? 50;

  const report: ReconcileFinanceSideEffectsReport = {
    scannedPayments: 0,
    scannedWithdrawals: 0,
    syncedMarkers: 0,
    manualReviewMarkers: 0,
    failedMarkers: 0,
    details: [],
  };

  const pendingPayments = await payCol
    .find({
      $or: [
        { 'metadata.pendingSideEffects.contentPurchasesCount.pending': true },
        { 'metadata.pendingSideEffects.creatorTotalSales.pending': true },
        { 'metadata.pendingSideEffects.buyerNotification.pending': true },
        { 'metadata.pendingSideEffects.creatorNotification.pending': true },
        { 'metadata.pendingSideEffects.refundBuyerNotification.pending': true },
        { 'metadata.pendingSideEffects.refundCreatorNotification.pending': true },
        { 'metadata.pendingSideEffects.shortfallAudit.pending': true },
      ],
    })
    .limit(limit)
    .toArray();

  for (const pay of pendingPayments) {
    report.scannedPayments += 1;
    const pse = readPendingSideEffects(pay.metadata);
    const expiry = pse.leaseExpiresAt ? new Date(pse.leaseExpiresAt).getTime() : 0;
    if (expiry > now.getTime()) continue;

    const attemptId = crypto.randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
    const claimed = await payCol.findOneAndUpdate(
      {
        id: pay.id,
        $or: [
          { 'metadata.pendingSideEffects.leaseExpiresAt': { $exists: false } },
          { 'metadata.pendingSideEffects.leaseExpiresAt': null },
          { 'metadata.pendingSideEffects.leaseExpiresAt': { $lte: now.toISOString() } },
        ],
      },
      {
        $set: {
          'metadata.pendingSideEffects.attemptId': attemptId,
          'metadata.pendingSideEffects.leaseExpiresAt': leaseExpiresAt,
        },
      },
      { returnDocument: 'after' }
    );
    if (!claimed) continue;

    const curPse = readPendingSideEffects(claimed.metadata);
    const comm = await commCol.findOne({ paymentId: claimed.id });
    const contentInfo = params.resolveContentInfo
      ? await params.resolveContentInfo(claimed.contentId)
      : null;

    // 1. contentPurchasesCount
    if (curPse.contentPurchasesCount?.pending && curPse.contentPurchasesCount.expectedTargetId) {
      const contentId = curPse.contentPurchasesCount.expectedTargetId;
      try {
        // Count every historical settled payment (captured or refunded) for this content
        const expectedTarget = await payCol.countDocuments({
          contentId,
          status: { $in: ['captured', 'refunded'] },
        });
        const res = await params.pgAdapter.reconcileContentPurchasesCounter(contentId, expectedTarget);
        const cleared = res.status === 'repaired' || res.status === 'already_synced';
        await payCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.contentPurchasesCount': {
                ...curPse.contentPurchasesCount,
                pending: !cleared,
                status: res.status === 'repaired' || res.status === 'already_synced' ? 'synced' : res.status,
                preLockValue: res.preLockValue,
                observedPgValue: res.observedPgValue,
                computedTarget: res.computedTarget,
                delta: res.delta,
                requiresManualReview: res.requiresManualReview,
                lastCheckedAt: now.toISOString(),
                clearedAt: cleared ? now.toISOString() : null,
                lastError: null,
              },
            },
          }
        );
        if (cleared) report.syncedMarkers += 1;
        else report.manualReviewMarkers += 1;
        report.details.push({
          entityType: 'payment',
          entityId: claimed.id,
          marker: 'contentPurchasesCount',
          status: res.status,
        });
      } catch (err) {
        report.failedMarkers += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'payment', entityId: claimed.id, marker: 'contentPurchasesCount', error: msg }));
        await payCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.contentPurchasesCount.lastError': msg.slice(0, 500),
              'metadata.pendingSideEffects.contentPurchasesCount.lastCheckedAt': now.toISOString(),
            },
          }
        );
        report.details.push({ entityType: 'payment', entityId: claimed.id, marker: 'contentPurchasesCount', status: 'error', message: msg });
      }
    }

    // 2. creatorTotalSales (using creatorProfileExistedAtSettlement historical evidence)
    if (curPse.creatorTotalSales?.pending && curPse.creatorTotalSales.expectedTargetId) {
      const creatorId = curPse.creatorTotalSales.expectedTargetId;
      try {
        const [knownIncremented, unknownHistorical] = await Promise.all([
          commCol.countDocuments({ creatorId, creatorProfileExistedAtSettlement: true }),
          commCol.countDocuments({
            creatorId,
            $or: [
              { creatorProfileExistedAtSettlement: { $exists: false } },
              { creatorProfileExistedAtSettlement: null },
            ],
          }),
        ]);
        const res = await params.pgAdapter.reconcileCreatorTotalSalesCounter(
          creatorId,
          knownIncremented,
          unknownHistorical
        );
        const cleared = (res.status === 'repaired' || res.status === 'already_synced') && !res.requiresManualReview;
        await payCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.creatorTotalSales': {
                ...curPse.creatorTotalSales,
                pending: !cleared,
                status: cleared ? 'synced' : res.status,
                preLockValue: res.preLockValue,
                observedPgValue: res.observedPgValue,
                computedTarget: res.computedTarget,
                delta: res.delta,
                requiresManualReview: res.requiresManualReview,
                lastCheckedAt: now.toISOString(),
                clearedAt: cleared ? now.toISOString() : null,
                lastError: null,
              },
            },
          }
        );
        if (cleared) report.syncedMarkers += 1;
        else report.manualReviewMarkers += 1;
        report.details.push({
          entityType: 'payment',
          entityId: claimed.id,
          marker: 'creatorTotalSales',
          status: res.requiresManualReview && cleared === false ? `${res.status}_manual_review` : res.status,
        });
      } catch (err) {
        report.failedMarkers += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'payment', entityId: claimed.id, marker: 'creatorTotalSales', error: msg }));
        report.details.push({ entityType: 'payment', entityId: claimed.id, marker: 'creatorTotalSales', status: 'error', message: msg });
      }
    }

    // 3. Notifications (settlement & refund)
    const notifEntries: Array<{
      key: 'buyerNotification' | 'creatorNotification' | 'refundBuyerNotification' | 'refundCreatorNotification';
      entry: PendingSideEffectEntry | undefined;
      payload: { userId: number; type: string; title: string; message: string; link: string } | null;
    }> = [
      {
        key: 'buyerNotification',
        entry: curPse.buyerNotification,
        payload: curPse.buyerNotification?.pending
          ? {
              userId: claimed.userId,
              type: 'purchase_ready',
              title: 'Purchase unlocked in your library',
              message: `"${contentInfo?.title || 'Publication'}" is now unlocked. Receipt: ${claimed.receiptNumber}.`,
              link: contentInfo?.slug ? `#/content/${contentInfo.slug}` : '#/dashboard/history',
            }
          : null,
      },
      {
        key: 'creatorNotification',
        entry: curPse.creatorNotification,
        payload:
          curPse.creatorNotification?.pending && comm
            ? {
                userId: comm.creatorId,
                type: 'creator_sale',
                title: 'New sale credited to your wallet',
                message: `You earned ₹${paiseToInrString(comm.creatorEarningsPaise)} from "${contentInfo?.title || 'Publication'}".`,
                link: '#/creator/wallet',
              }
            : null,
      },
      {
        key: 'refundBuyerNotification',
        entry: curPse.refundBuyerNotification,
        payload: curPse.refundBuyerNotification?.pending
          ? {
              userId: claimed.userId,
              type: 'refund',
              title: 'Payment refunded',
              message: `Your payment of ₹${paiseToInrString(claimed.amountPaise)} (Receipt ${claimed.receiptNumber}) has been refunded.${claimed.refundReason ? ` Reason: ${claimed.refundReason}` : ''}`,
              link: '#/dashboard/history',
            }
          : null,
      },
      {
        key: 'refundCreatorNotification',
        entry: curPse.refundCreatorNotification,
        payload:
          curPse.refundCreatorNotification?.pending && comm
            ? {
                userId: comm.creatorId,
                type: 'refund',
                title: 'Sale refunded and earnings reversed',
                message: `₹${paiseToInrString(comm.creatorEarningsPaise)} was reversed due to a refund on receipt ${claimed.receiptNumber}.`,
                link: '#/creator/transactions',
              }
            : null,
      },
    ];

    for (const item of notifEntries) {
      if (!item.entry?.pending || !item.payload) continue;
      const dedupKey = item.entry.dedupKey || `payment:${claimed.id}:${item.key}`;
      try {
        await params.pgAdapter.insertNotificationWithAdvisoryLock({ dedupKey, ...item.payload });
        await payCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              [`metadata.pendingSideEffects.${item.key}.pending`]: false,
              [`metadata.pendingSideEffects.${item.key}.status`]: 'synced',
              [`metadata.pendingSideEffects.${item.key}.clearedAt`]: now.toISOString(),
              [`metadata.pendingSideEffects.${item.key}.lastError`]: null,
            },
          }
        );
        report.syncedMarkers += 1;
      } catch (err) {
        report.failedMarkers += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'payment', entityId: claimed.id, marker: item.key, error: msg }));
      }
    }

    // 4. Refund shortfall audit log
    if (curPse.shortfallAudit?.pending) {
      const shortfall = claimed.metadata?.refundShortfall as RefundShortfallMeta | undefined;
      try {
        await params.pgAdapter.insertAuditLogWithAdvisoryLock({
          dedupKey: curPse.shortfallAudit.dedupKey || `refund:${claimed.id}:shortfall_audit`,
          actorId: curPse.shortfallAudit.actorId ?? null,
          action: curPse.shortfallAudit.action || 'refund_wallet_shortfall',
          entityType: 'payment',
          entityId: String(claimed.id),
          details: { ...(shortfall || {}), creatorId: comm?.creatorId ?? null },
        });
        await payCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.shortfallAudit.pending': false,
              'metadata.pendingSideEffects.shortfallAudit.status': 'synced',
              'metadata.pendingSideEffects.shortfallAudit.clearedAt': now.toISOString(),
            },
          }
        );
        report.syncedMarkers += 1;
      } catch (err) {
        report.failedMarkers += 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'payment', entityId: claimed.id, marker: 'shortfallAudit', error: msg }));
      }
    }

    // Release lease
    await payCol.updateOne(
      { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
      { $set: { 'metadata.pendingSideEffects.leaseExpiresAt': null } }
    );
  }

  // Reconcile pending withdrawal side effects
  const pendingWithdrawals = await wCol
    .find({
      $or: [
        { 'metadata.pendingSideEffects.adminNotifications.pending': true },
        { 'metadata.pendingSideEffects.statusNotification.pending': true },
        { 'metadata.pendingSideEffects.adminAudit.pending': true },
      ],
    })
    .limit(limit)
    .toArray();

  for (const w of pendingWithdrawals) {
    report.scannedWithdrawals += 1;
    const wPse = readPendingSideEffects(w.metadata ?? null);
    const expiry = wPse.leaseExpiresAt ? new Date(wPse.leaseExpiresAt).getTime() : 0;
    if (expiry > now.getTime()) continue;

    const attemptId = crypto.randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
    const claimed = await wCol.findOneAndUpdate(
      {
        id: w.id,
        $or: [
          { 'metadata.pendingSideEffects.leaseExpiresAt': { $exists: false } },
          { 'metadata.pendingSideEffects.leaseExpiresAt': null },
          { 'metadata.pendingSideEffects.leaseExpiresAt': { $lte: now.toISOString() } },
        ],
      },
      {
        $set: {
          'metadata.pendingSideEffects.attemptId': attemptId,
          'metadata.pendingSideEffects.leaseExpiresAt': leaseExpiresAt,
        },
      },
      { returnDocument: 'after' }
    );
    if (!claimed) continue;

    const curW = readPendingSideEffects(claimed.metadata ?? null);

    if (curW.adminNotifications?.pending && Array.isArray(curW.adminNotifications.pendingAdminIds)) {
      try {
        for (const adminId of curW.adminNotifications.pendingAdminIds) {
          await params.pgAdapter.insertNotificationWithAdvisoryLock({
            dedupKey: `${curW.adminNotifications.dedupKey || `withdrawal:${claimed.id}:admin_notifs`}:${adminId}`,
            userId: adminId,
            type: 'withdrawal_request',
            title: 'New creator withdrawal request',
            message: `Creator #${claimed.creatorId} requested ₹${paiseToInrString(claimed.amountPaise)} via ${claimed.payoutMethod.toUpperCase()}.`,
            link: '#/admin/withdrawals',
          });
        }
        await wCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.adminNotifications.pending': false,
              'metadata.pendingSideEffects.adminNotifications.status': 'synced',
              'metadata.pendingSideEffects.adminNotifications.clearedAt': now.toISOString(),
            },
          }
        );
        report.syncedMarkers += 1;
      } catch (err) {
        report.failedMarkers += 1;
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'withdrawal', entityId: claimed.id, marker: 'adminNotifications', error: String(err) }));
      }
    }

    if (curW.statusNotification?.pending) {
      const targetStatus = curW.statusNotification.targetStatus || claimed.status;
      try {
        await params.pgAdapter.insertNotificationWithAdvisoryLock({
          dedupKey: curW.statusNotification.dedupKey || `withdrawal:${claimed.id}:status:${targetStatus}:notif`,
          userId: claimed.creatorId,
          type: 'withdrawal_status',
          title:
            targetStatus === 'paid'
              ? 'Withdrawal paid'
              : targetStatus === 'approved'
                ? 'Withdrawal approved'
                : 'Withdrawal rejected',
          message: `Your withdrawal of ₹${paiseToInrString(claimed.amountPaise)} is now ${targetStatus}.`,
          link: '#/creator/withdrawals',
        });
        await wCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.statusNotification.pending': false,
              'metadata.pendingSideEffects.statusNotification.status': 'synced',
              'metadata.pendingSideEffects.statusNotification.clearedAt': now.toISOString(),
            },
          }
        );
        report.syncedMarkers += 1;
      } catch (err) {
        report.failedMarkers += 1;
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'withdrawal', entityId: claimed.id, marker: 'statusNotification', error: String(err) }));
      }
    }

    if (curW.adminAudit?.pending) {
      try {
        await params.pgAdapter.insertAuditLogWithAdvisoryLock({
          dedupKey: curW.adminAudit.dedupKey || `withdrawal:${claimed.id}:audit`,
          actorId: curW.adminAudit.actorId ?? null,
          action: curW.adminAudit.action || `withdrawal_${claimed.status}`,
          entityType: 'withdrawal',
          entityId: String(claimed.id),
          details: {
            amountInr: paiseToInrString(claimed.amountPaise),
            payoutReference: claimed.payoutReference,
            adminNote: claimed.adminNote,
          },
        });
        await wCol.updateOne(
          { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
          {
            $set: {
              'metadata.pendingSideEffects.adminAudit.pending': false,
              'metadata.pendingSideEffects.adminAudit.status': 'synced',
              'metadata.pendingSideEffects.adminAudit.clearedAt': now.toISOString(),
            },
          }
        );
        report.syncedMarkers += 1;
      } catch (err) {
        report.failedMarkers += 1;
        console.error(JSON.stringify({ event: 'finance_reconcile_failed', entityType: 'withdrawal', entityId: claimed.id, marker: 'adminAudit', error: String(err) }));
      }
    }

    await wCol.updateOne(
      { id: claimed.id, 'metadata.pendingSideEffects.attemptId': attemptId },
      { $set: { 'metadata.pendingSideEffects.leaseExpiresAt': null } }
    );
  }

  return report;
}
