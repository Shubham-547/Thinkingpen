import crypto from 'node:crypto';
import { getMongoCollection } from '../db/mongo/client.ts';
import { MONGO_COLLECTIONS } from '../db/mongo/collections.ts';
import {
  claimRefundLeaseMongo,
  finalizeRefundMongo,
  FinanceConflictError,
  getContentCommissionMetaMongo,
  getCreatorCommissionMetaMongo,
  getDefaultCommissionSettingMongo,
  matchRazorpayRefundCandidates,
  persistGatewayRefundedMongo,
  persistGatewayRefundOutcomeMongo,
  REFUND_MAX_RECONCILE_PAGES,
  settleVerifiedPaymentMongo,
  toPaymentApiDto,
  type RazorpayRefundItem,
  type SettlementContentInfo,
} from '../db/mongo/index.ts';
import { invalidateCatalogCache } from './cache.ts';

export interface GatewayConfig {
  provider: 'razorpay';
  mode: 'live' | 'sandbox';
  keyId: string | null;
  currency: 'INR';
  configured: boolean;
  webhookConfigured: boolean;
  sandboxAllowed: boolean;
  checkoutAvailable: boolean;
}

export class PaymentUnavailableError extends Error {
  public readonly httpStatus = 503;
  public readonly code: string;

  constructor(
    message = 'Paid checkout is temporarily unavailable because live payment credentials are not configured.',
    code = 'PAYMENT_GATEWAY_UNAVAILABLE'
  ) {
    super(message);
    this.name = 'PaymentUnavailableError';
    this.code = code;
  }
}

export function isProductionPaymentMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

export function isSandboxCheckoutAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isProductionPaymentMode(env);
}

export function getPaymentGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const keyId = env.RAZORPAY_KEY_ID?.trim() || '';
  const keySecret = env.RAZORPAY_KEY_SECRET?.trim() || '';
  const webhookConfigured = Boolean(env.RAZORPAY_WEBHOOK_SECRET?.trim());
  const configured = Boolean(keyId && keySecret);
  const mode: 'live' | 'sandbox' =
    configured && !keyId.startsWith('rzp_test_') ? 'live' : 'sandbox';
  const sandboxAllowed = isSandboxCheckoutAllowed(env);
  const checkoutAvailable = isProductionPaymentMode(env)
    ? mode === 'live' && configured && webhookConfigured
    : true;
  return {
    provider: 'razorpay',
    mode,
    keyId: configured && (sandboxAllowed || mode === 'live') ? keyId : null,
    currency: 'INR',
    configured,
    webhookConfigured,
    sandboxAllowed,
    checkoutAvailable,
  };
}

/**
 * In production (NODE_ENV=production), paid checkout must fail closed unless live
 * Razorpay API credentials (non-test keyId + keySecret) and webhook secret are configured.
 */
export function assertProductionPaymentGatewayReady(
  env: NodeJS.ProcessEnv = process.env
): GatewayConfig {
  const cfg = getPaymentGatewayConfig(env);
  if (!isProductionPaymentMode(env)) {
    return cfg;
  }
  if (!cfg.configured) {
    throw new PaymentUnavailableError(
      'Paid checkout is temporarily unavailable because live Razorpay credentials are not configured.',
      'PAYMENT_GATEWAY_UNAVAILABLE'
    );
  }
  if (cfg.mode !== 'live') {
    throw new PaymentUnavailableError(
      'Paid checkout is unavailable because test/sandbox Razorpay keys are not permitted in production.',
      'PAYMENT_SANDBOX_FORBIDDEN'
    );
  }
  if (!cfg.keyId) {
    throw new PaymentUnavailableError(
      'Paid checkout is temporarily unavailable because live Razorpay credentials are not configured.',
      'PAYMENT_GATEWAY_UNAVAILABLE'
    );
  }
  if (!cfg.webhookConfigured) {
    throw new PaymentUnavailableError(
      'Paid checkout is temporarily unavailable because the Razorpay webhook secret is not configured.',
      'PAYMENT_WEBHOOK_UNCONFIGURED'
    );
  }
  return cfg;
}

const EPHEMERAL_SANDBOX_SECRET = crypto.randomBytes(32).toString('hex');

function getSigningSecret(): string {
  const razorpaySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
  if (razorpaySecret) return razorpaySecret;
  if (isProductionPaymentMode()) {
    throw new PaymentUnavailableError(
      'Payment signature verification is unavailable because live Razorpay credentials are not configured.',
      'PAYMENT_GATEWAY_UNAVAILABLE'
    );
  }
  return process.env.SESSION_SECRET?.trim() || EPHEMERAL_SANDBOX_SECRET;
}

export async function createRazorpayOrder(params: {
  amountInr: number;
  receipt: string;
  notes: Record<string, string>;
}): Promise<{ orderId: string; mode: 'live' | 'sandbox'; keyId: string | null }> {
  const cfg = assertProductionPaymentGatewayReady();
  const amountPaise = Math.round(params.amountInr * 100);

  if (cfg.configured && cfg.keyId) {
    const authHeader = Buffer.from(
      `${cfg.keyId}:${process.env.RAZORPAY_KEY_SECRET!.trim()}`
    ).toString('base64');

    const response = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt: params.receipt,
        notes: params.notes,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const errBody = await response.text();
      throw new Error(`Razorpay order creation failed (${response.status}): ${errBody}`);
    }
    const order = (await response.json()) as { id: string };
    return { orderId: order.id, mode: cfg.mode, keyId: cfg.keyId };
  }

  // Sandbox / Test mode is strictly limited to non-production (dev/staging)
  if (!isSandboxCheckoutAllowed()) {
    throw new PaymentUnavailableError(
      'Sandbox checkout orders are disabled in production.',
      'PAYMENT_SANDBOX_FORBIDDEN'
    );
  }
  const orderId = `order_sandbox_${crypto.randomBytes(8).toString('hex')}`;
  return { orderId, mode: 'sandbox', keyId: null };
}

export function generatePaymentSignature(orderId: string, paymentId: string): string {
  return crypto
    .createHmac('sha256', getSigningSecret())
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

export function verifyPaymentSignature(
  orderId: string,
  paymentId: string,
  signature: string
): boolean {
  const expected = generatePaymentSignature(orderId, paymentId);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature || '', 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyRazorpayWebhookSignature(rawBody: string, headerSignature: string): boolean {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim() || '';
  if (!secret || !headerSignature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(headerSignature || '', 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function getRazorpayBasicAuthHeader(): string | null {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim() || '';
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim() || '';
  if (!keyId || !keySecret) return null;
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}

/**
 * Verifies the live/test Razorpay payment directly with Razorpay's Payments API:
 * confirms order_id, exact INR amount in paise, currency, and captures if authorized.
 */
export async function verifyAndCaptureRazorpayPayment(params: {
  providerPaymentId: string;
  expectedOrderId: string;
  expectedAmountInr: number;
}): Promise<void> {
  const authHeader = getRazorpayBasicAuthHeader();
  if (!authHeader) return;

  const expectedPaise = Math.round(params.expectedAmountInr * 100);
  const res = await fetch(
    `https://api.razorpay.com/v1/payments/${encodeURIComponent(params.providerPaymentId)}`,
    {
      method: 'GET',
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(10_000),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Unable to confirm payment with Razorpay (${res.status}): ${errText}`);
  }

  const rzpPayment = (await res.json()) as {
    id: string;
    order_id?: string;
    amount?: number;
    currency?: string;
    status?: string;
  };

  if (rzpPayment.order_id && rzpPayment.order_id !== params.expectedOrderId) {
    throw new Error('Payment order mismatch reported by Razorpay.');
  }
  if (Number(rzpPayment.amount) !== expectedPaise || rzpPayment.currency !== 'INR') {
    throw new Error('Payment amount or currency mismatch reported by Razorpay.');
  }

  if (rzpPayment.status === 'authorized') {
    const capRes = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(params.providerPaymentId)}/capture`,
      {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ amount: expectedPaise, currency: 'INR' }),
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!capRes.ok) {
      const capErr = await capRes.text();
      throw new Error(`Razorpay payment capture failed (${capRes.status}): ${capErr}`);
    }
    return;
  }

  if (rzpPayment.status !== 'captured') {
    throw new Error(`Payment is not captured (Razorpay status: ${rzpPayment.status || 'unknown'}).`);
  }
}

export interface RazorpayRefundListResult {
  items: RazorpayRefundItem[];
  paginationComplete: boolean;
  skipped?: boolean;
  isSandbox?: boolean;
  malformed?: boolean;
  credentialsMissing?: boolean;
  reason?: string;
}

export async function getRazorpayPaymentRefunds(params: {
  providerPaymentId: string;
  maxPages?: number;
}): Promise<RazorpayRefundListResult> {
  if (!params.providerPaymentId) {
    return {
      items: [],
      paginationComplete: false,
      malformed: true,
      reason: 'Missing Razorpay providerPaymentId for refund reconciliation.',
    };
  }
  if (params.providerPaymentId.startsWith('pay_sandbox_')) {
    return { items: [], paginationComplete: false, skipped: true, isSandbox: true };
  }
  const authHeader = getRazorpayBasicAuthHeader();
  if (!authHeader) {
    return {
      items: [],
      paginationComplete: false,
      credentialsMissing: true,
      reason: 'Razorpay credentials are not configured; cannot verify existing refunds.',
    };
  }

  const pageSize = 100;
  const maxPages = params.maxPages ?? REFUND_MAX_RECONCILE_PAGES;
  const allItems: RazorpayRefundItem[] = [];

  for (let page = 0; page < maxPages; page += 1) {
    const skip = page * pageSize;
    const res = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(params.providerPaymentId)}/refunds?count=${pageSize}&skip=${skip}`,
      {
        method: 'GET',
        headers: { Authorization: authHeader },
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Razorpay refund list failed (${res.status}): ${errText}`);
    }

    let rawBody: unknown;
    try {
      rawBody = await res.json();
    } catch (err) {
      return {
        items: allItems,
        paginationComplete: false,
        malformed: true,
        reason: `Razorpay refund list returned unreadable JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return {
        items: allItems,
        paginationComplete: false,
        malformed: true,
        reason: 'Razorpay refund list response body is not a JSON object.',
      };
    }

    const body = rawBody as { items?: unknown; count?: unknown };
    if (!Array.isArray(body.items)) {
      return {
        items: allItems,
        paginationComplete: false,
        malformed: true,
        reason: 'Razorpay refund list response is missing the items array.',
      };
    }

    if (
      body.count !== undefined &&
      (typeof body.count !== 'number' || !Number.isInteger(body.count) || body.count < 0 || body.count !== body.items.length)
    ) {
      return {
        items: allItems,
        paginationComplete: false,
        malformed: true,
        reason: `Razorpay refund list pagination count (${String(body.count)}) is invalid or does not match items length (${body.items.length}).`,
      };
    }

    const batch = body.items as RazorpayRefundItem[];
    allItems.push(...batch);
    if (batch.length < pageSize) {
      return { items: allItems, paginationComplete: true };
    }
  }

  return {
    items: allItems,
    paginationComplete: false,
    reason: `Razorpay refund list reached max pagination cap (${maxPages} pages).`,
  };
}

type RazorpayRefundAttemptOutcome =
  | { kind: 'sandbox_skipped'; gatewayRefundId: null }
  | { kind: 'credentials_missing'; error: string }
  | { kind: 'ok'; gatewayRefundId: string | null }
  | { kind: 'already_refunded'; gatewayRefundId: null }
  | { kind: 'definite_4xx'; error: string }
  | { kind: 'unknown_timeout_5xx'; error: string };

/**
 * Issues a Razorpay refund POST request.
 *
 * NOTE: Razorpay's POST /v1/payments/{id}/refund API does not document a client
 * idempotency-key header. To mitigate duplicate refunds across worker crashes,
 * callers must persist `attemptId` in `notes` and run paginated GET /refunds
 * reconciliation on every expired lease takeover and `gateway_unknown` retry.
 */
async function issueRazorpayApiRefund(params: {
  providerPaymentId: string;
  amountPaise: number;
  receiptNumber: string;
  reason: string;
  attemptId?: string;
}): Promise<RazorpayRefundAttemptOutcome> {
  if (params.providerPaymentId.startsWith('pay_sandbox_')) {
    return { kind: 'sandbox_skipped', gatewayRefundId: null };
  }
  const authHeader = getRazorpayBasicAuthHeader();
  if (!authHeader) {
    return {
      kind: 'credentials_missing',
      error: 'Razorpay credentials are not configured; cannot execute a live gateway refund.',
    };
  }
  if (!params.providerPaymentId) {
    return {
      kind: 'definite_4xx',
      error: 'Missing providerPaymentId for Razorpay refund.',
    };
  }

  let res: Response;
  try {
    res = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(params.providerPaymentId)}/refund`,
      {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: params.amountPaise,
          speed: 'normal',
          notes: {
            receipt: params.receiptNumber,
            reason: params.reason.slice(0, 200),
            ...(params.attemptId ? { attemptId: params.attemptId } : {}),
          },
        }),
        signal: AbortSignal.timeout(12_000),
      }
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: 'unknown_timeout_5xx', error: `Razorpay refund network/timeout error: ${msg}` };
  }

  if (!res.ok) {
    const errText = await res.text();
    if (errText.toLowerCase().includes('already been fully refunded')) {
      return { kind: 'already_refunded', gatewayRefundId: null };
    }
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      return { kind: 'definite_4xx', error: `Razorpay refund failed (${res.status}): ${errText}` };
    }
    return { kind: 'unknown_timeout_5xx', error: `Razorpay refund uncertain (${res.status}): ${errText}` };
  }

  try {
    const refundJson = (await res.json()) as { id?: string };
    return { kind: 'ok', gatewayRefundId: refundJson.id || null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { kind: 'unknown_timeout_5xx', error: `Razorpay refund returned unreadable JSON: ${msg}` };
  }
}

export async function resolveCommissionRate(contentId: number, creatorId: number): Promise<{
  rate: number;
  source: 'content' | 'creator' | 'platform';
}> {
  if (contentId > 0) {
    const contentMeta = await getContentCommissionMetaMongo(contentId);
    if (contentMeta?.customCommissionRateBps !== null && contentMeta?.customCommissionRateBps !== undefined) {
      return { rate: clampCommission(contentMeta.customCommissionRateBps / 100), source: 'content' };
    }
  }

  if (creatorId > 0) {
    const creatorMeta = await getCreatorCommissionMetaMongo(creatorId);
    if (creatorMeta?.customCommissionRateBps !== null && creatorMeta?.customCommissionRateBps !== undefined) {
      return { rate: clampCommission(creatorMeta.customCommissionRateBps / 100), source: 'creator' };
    }
  }

  const mongoDefault = await getDefaultCommissionSettingMongo();
  return { rate: clampCommission(mongoDefault ?? 10), source: 'platform' };
}

export function clampCommission(rate: number): number {
  if (Number.isNaN(rate)) return 10;
  return Math.min(20, Math.max(5, Math.round(rate * 100) / 100));
}

export function calculateCommissionSplit(grossInr: number, commissionRate: number) {
  const grossPaise = Math.round(grossInr * 100);
  const commissionPaise = Math.round((grossPaise * commissionRate) / 100);
  const creatorPaise = grossPaise - commissionPaise;
  return {
    grossInr: Number((grossPaise / 100).toFixed(2)),
    platformCommissionInr: Number((commissionPaise / 100).toFixed(2)),
    creatorEarningsInr: Number((creatorPaise / 100).toFixed(2)),
  };
}

/**
 * Settles a verified payment idempotently:
 * - Marks payment captured
 * - Grants purchase entitlement
 * - Records commission split
 * - Credits creator wallet
 * - Appends ledger transactions
 * - Increments content purchases & creator totalSales
 * - Sends buyer & creator notifications
 */
export async function settleVerifiedPayment(params: {
  paymentId: number;
  providerPaymentId: string;
  providerSignature: string;
}) {
  const mongoResult = await settleVerifiedPaymentMongo({
    paymentId: params.paymentId,
    providerPaymentId: params.providerPaymentId,
    providerSignature: params.providerSignature,
    authAligned: true,
    contentAligned: true,
    communityAligned: true,
    resolveContent: async (contentId, session): Promise<SettlementContentInfo | null> => {
      const col = getMongoCollection<{ id: number; creatorId: number; title: string; slug: string }>(
        MONGO_COLLECTIONS.contents
      );
      const doc = await col.findOne(
        { id: contentId },
        { session, projection: { _id: 0, id: 1, creatorId: 1, title: 1, slug: 1 } }
      );
      return doc ? { id: doc.id, creatorId: doc.creatorId, title: doc.title, slug: doc.slug } : null;
    },
    resolveCommissionRate,
  });

  if (!mongoResult.alreadySettled) {
    invalidateCatalogCache();
  }

  return {
    alreadySettled: mongoResult.alreadySettled,
    payment: toPaymentApiDto(mongoResult.payment),
    purchase: mongoResult.purchase,
    split: mongoResult.split,
    commissionRate: mongoResult.commissionRate,
    sideEffectsPending: mongoResult.sideEffectsPending,
  };
}

/**
 * Refunds a captured payment (invoking Razorpay Refund API when configured)
 * and reverses creator earnings & platform commission atomically.
 */
export async function refundCapturedPayment(
  paymentId: number,
  reason: string,
  options: { skipGatewayApi?: boolean; source?: 'admin' | 'webhook'; requestedBy?: number | null } = {}
) {
  // Phase 1: Durable lease claim with attemptId fencing
  const claim = await claimRefundLeaseMongo({
    paymentId,
    reason,
    source: options.source ?? (options.skipGatewayApi ? 'webhook' : 'admin'),
    requestedBy: options.requestedBy ?? null,
  });

  if (claim.status === 'already_refunded') {
    return {
      refunded: true,
      alreadyRefunded: true,
      paymentId: claim.payment.id,
      gatewayRefundId: (claim.payment.metadata?.razorpayRefundId as string | undefined) ?? null,
      sideEffectsPending: false,
    };
  }

  let attemptId = claim.attemptId;
  let gatewayRefundId: string | null =
    claim.status === 'gateway_refunded' ? claim.gatewayRefundId : null;

  if (claim.status === 'claimed') {
    const payment = claim.payment;

    if (options.skipGatewayApi || !payment.providerPaymentId) {
      await persistGatewayRefundedMongo({
        paymentId: payment.id,
        attemptId,
        gatewayRefundId: null,
      });
    } else {
      // Mandatory paginated GET /refunds reconciliation before POST on every expired lease takeover / gateway_unknown
      if (claim.mustReconcileGatewayFirst) {
        let listRes: RazorpayRefundListResult;
        try {
          listRes = await getRazorpayPaymentRefunds({
            providerPaymentId: payment.providerPaymentId,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await persistGatewayRefundOutcomeMongo({
            paymentId: payment.id,
            attemptId,
            state: 'gateway_unknown',
            lastError: msg,
            requiresManualReview: true,
          });
          throw new FinanceConflictError(
            'Unable to reconcile refund state with Razorpay. Manual review required before retrying.',
            'REFUND_RECONCILIATION_FAILED'
          );
        }

        if (listRes.credentialsMissing || listRes.malformed || (listRes.skipped && payment.mode !== 'sandbox')) {
          const reasonMsg =
            listRes.reason ||
            'Gateway refund lookup was skipped or unavailable for a non-sandbox payment; failing closed.';
          await persistGatewayRefundOutcomeMongo({
            paymentId: payment.id,
            attemptId,
            state: 'gateway_unknown',
            lastError: reasonMsg,
            requiresManualReview: true,
          });
          throw new FinanceConflictError(reasonMsg, 'REFUND_RECONCILIATION_FAILED');
        }

        if (!listRes.skipped) {
          const match = matchRazorpayRefundCandidates({
            items: listRes.items,
            paginationComplete: listRes.paginationComplete,
            expectedAmountPaise: payment.amountPaise,
            receiptNumber: payment.receiptNumber,
            knownAttemptIds: claim.knownAttemptIds,
            expectedGatewayRefundId: claim.expectedGatewayRefundId,
            malformed: listRes.malformed,
          });

          if (match.outcome === 'confirmed') {
            gatewayRefundId = match.matchedRefundId;
            const persisted = await persistGatewayRefundedMongo({
              paymentId: payment.id,
              attemptId,
              gatewayRefundId,
            });
            if (!persisted.updated && persisted.reason === 'already_refunded') {
              return {
                refunded: true,
                alreadyRefunded: true,
                paymentId: payment.id,
                gatewayRefundId,
                sideEffectsPending: false,
              };
            }
            if (!persisted.updated) {
              throw new FinanceConflictError(
                'Refund ownership changed during reconciliation.',
                'REFUND_STALE_OWNER'
              );
            }
          } else if (match.outcome !== 'no_match') {
            await persistGatewayRefundOutcomeMongo({
              paymentId: payment.id,
              attemptId,
              state: 'gateway_unknown',
              lastError: match.reason,
              requiresManualReview: true,
              candidateRefundIds: match.candidateRefundIds,
            });
            throw new FinanceConflictError(match.reason, 'REFUND_MANUAL_REVIEW_REQUIRED');
          }
        }
      }

      // Phase 2: Invoke Razorpay POST /refund only when not already confirmed
      if (!gatewayRefundId) {
        const outcome = await issueRazorpayApiRefund({
          providerPaymentId: payment.providerPaymentId,
          amountPaise: payment.amountPaise,
          receiptNumber: payment.receiptNumber,
          reason,
          attemptId,
        });

        if (outcome.kind === 'ok' || outcome.kind === 'sandbox_skipped') {
          if (outcome.kind === 'sandbox_skipped' && payment.mode !== 'sandbox') {
            await persistGatewayRefundOutcomeMongo({
              paymentId: payment.id,
              attemptId,
              state: 'gateway_unknown',
              lastError: 'Sandbox skip returned for non-sandbox payment; failing closed.',
              requiresManualReview: true,
            });
            throw new FinanceConflictError(
              'Cannot treat sandbox refund skip as a live gateway refund.',
              'REFUND_CREDENTIALS_MISSING'
            );
          }
          gatewayRefundId = outcome.gatewayRefundId;
          const persisted = await persistGatewayRefundedMongo({
            paymentId: payment.id,
            attemptId,
            gatewayRefundId,
          });
          if (!persisted.updated && persisted.reason === 'already_refunded') {
            return {
              refunded: true,
              alreadyRefunded: true,
              paymentId: payment.id,
              gatewayRefundId,
              sideEffectsPending: false,
            };
          }
          if (!persisted.updated) {
            throw new FinanceConflictError(
              'Refund ownership changed after gateway refund confirmation.',
              'REFUND_STALE_OWNER'
            );
          }
        } else if (outcome.kind === 'credentials_missing') {
          await persistGatewayRefundOutcomeMongo({
            paymentId: payment.id,
            attemptId,
            state: 'failed_retryable',
            lastError: outcome.error,
            requiresManualReview: true,
          });
          throw new FinanceConflictError(outcome.error, 'REFUND_CREDENTIALS_MISSING');
        } else if (outcome.kind === 'already_refunded') {
          let listRes: RazorpayRefundListResult;
          try {
            listRes = await getRazorpayPaymentRefunds({
              providerPaymentId: payment.providerPaymentId,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await persistGatewayRefundOutcomeMongo({
              paymentId: payment.id,
              attemptId,
              state: 'gateway_unknown',
              lastError: `Gateway reported already refunded; GET reconciliation threw: ${msg}`,
              requiresManualReview: true,
            });
            throw new FinanceConflictError(
              'Gateway reported already refunded, but reconciliation lookup failed. Manual review required.',
              'REFUND_RECONCILIATION_FAILED'
            );
          }
          if (listRes.credentialsMissing || listRes.malformed || listRes.skipped) {
            const reasonMsg =
              listRes.reason ||
              'Gateway reported already refunded, but refund lookup could not complete.';
            await persistGatewayRefundOutcomeMongo({
              paymentId: payment.id,
              attemptId,
              state: 'gateway_unknown',
              lastError: reasonMsg,
              requiresManualReview: true,
            });
            throw new FinanceConflictError(reasonMsg, 'REFUND_RECONCILIATION_FAILED');
          }
          const match = matchRazorpayRefundCandidates({
            items: listRes.items,
            paginationComplete: listRes.paginationComplete,
            expectedAmountPaise: payment.amountPaise,
            receiptNumber: payment.receiptNumber,
            knownAttemptIds: claim.knownAttemptIds,
            expectedGatewayRefundId: claim.expectedGatewayRefundId,
            malformed: listRes.malformed,
          });
          if (match.outcome === 'confirmed') {
            gatewayRefundId = match.matchedRefundId;
            const persisted = await persistGatewayRefundedMongo({
              paymentId: payment.id,
              attemptId,
              gatewayRefundId,
            });
            if (!persisted.updated && persisted.reason === 'already_refunded') {
              return {
                refunded: true,
                alreadyRefunded: true,
                paymentId: payment.id,
                gatewayRefundId,
                sideEffectsPending: false,
              };
            }
            if (!persisted.updated) {
              throw new FinanceConflictError(
                'Refund ownership changed during already_refunded reconciliation.',
                'REFUND_STALE_OWNER'
              );
            }
          } else {
            await persistGatewayRefundOutcomeMongo({
              paymentId: payment.id,
              attemptId,
              state: 'gateway_unknown',
              lastError: `Gateway reported already refunded; reconciliation returned ${match.outcome}: ${match.reason}`,
              requiresManualReview: true,
              candidateRefundIds: match.candidateRefundIds,
            });
            throw new FinanceConflictError(match.reason, 'REFUND_MANUAL_REVIEW_REQUIRED');
          }
        } else if (outcome.kind === 'definite_4xx') {
          await persistGatewayRefundOutcomeMongo({
            paymentId: payment.id,
            attemptId,
            state: 'failed_retryable',
            lastError: outcome.error,
            requiresManualReview: false,
          });
          throw new Error(outcome.error);
        } else {
          await persistGatewayRefundOutcomeMongo({
            paymentId: payment.id,
            attemptId,
            state: 'gateway_unknown',
            lastError: outcome.error,
            requiresManualReview: false,
          });
          throw new Error(outcome.error);
        }
      }
    }
  }

  // Phase 3: Conditional atomic MongoDB finalization & non-negative clamped shortfall accounting
  const finalized = await finalizeRefundMongo({
    paymentId,
    attemptId,
    reason,
    gatewayRefundId,
    requestedBy: options.requestedBy ?? null,
    communityAligned: true,
    adminAligned: true,
  });
  invalidateCatalogCache();
  return finalized;
}

