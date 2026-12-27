import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import {
  createPaymentOrderMongo,
  FinanceConflictError,
  FinanceNotFoundError,
  FinanceValidationError,
  getContentByIdMongo,
  findPaymentByIdempotencyKeyMongo,
  findPaymentByIdMongo,
  findPaymentByOrderIdMongo,
  findUserByIdMongo,
  hasActivePurchaseMongo,
  inrToPaise,
  isMongoFinanceUnavailableError,
  markPaymentFailedConditionalMongo,
  paiseToInrNumber,
  paiseToInrString,
} from '../db/mongo/index.ts';
import {
  assertProductionPaymentGatewayReady,
  createRazorpayOrder,
  generatePaymentSignature,
  getPaymentGatewayConfig,
  isProductionPaymentMode,
  isSandboxCheckoutAllowed,
  PaymentUnavailableError,
  refundCapturedPayment,
  settleVerifiedPayment,
  verifyAndCaptureRazorpayPayment,
  verifyPaymentSignature,
  verifyRazorpayWebhookSignature,
} from '../lib/payments.ts';
import { generateReceiptNumber } from '../lib/security.ts';
import { requireAuth, type AuthRequest } from '../middleware/auth.ts';

const router = Router();

function sendFinanceError(res: Response, error: unknown, fallbackMessage: string) {
  if (error instanceof PaymentUnavailableError) {
    return res.status(error.httpStatus).json({
      error: error.message,
      code: error.code,
      retryable: false,
    });
  }
  if (isMongoFinanceUnavailableError(error)) {
    return res.status(503).json({
      error: 'Database backend is temporarily unavailable. Please retry shortly.',
      code: 'DB_BACKEND_UNAVAILABLE',
      retryable: true,
    });
  }
  if (error instanceof FinanceConflictError) {
    return res.status(409).json({ error: error.message, code: error.code });
  }
  if (error instanceof FinanceValidationError) {
    return res.status(400).json({ error: error.message, code: error.code });
  }
  if (error instanceof FinanceNotFoundError) {
    return res.status(404).json({ error: error.message, code: error.code });
  }
  console.error(fallbackMessage, error);
  return res.status(500).json({ error: fallbackMessage });
}

async function resolveContentForPayment(contentId: number): Promise<{
  id: number;
  creatorId: number;
  title: string;
  contentType: string;
  slug: string;
  status: string;
  isFree: boolean;
  priceInr: number;
  pricePaise: number;
} | null> {
  const doc = await getContentByIdMongo(contentId);
  if (!doc) return null;
  const pricePaise = inrToPaise(doc.priceInr);
  return {
    id: doc.id,
    creatorId: doc.creatorId,
    title: doc.title,
    contentType: doc.contentType,
    slug: doc.slug,
    status: doc.status,
    isFree: doc.isFree,
    priceInr: Number(doc.priceInr),
    pricePaise,
  };
}

async function resolveBuyerForReceipt(userId: number): Promise<{ name: string; email: string } | null> {
  const u = await findUserByIdMongo(userId);
  return u ? { name: u.name, email: u.email } : null;
}

// GET /api/payments/config
router.get('/config', (_req, res) => {
  return res.json(getPaymentGatewayConfig());
});

// POST /api/payments/create-order
router.post('/create-order', requireAuth, async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.id;
    const contentId = Number(req.body?.contentId);
    if (!Number.isInteger(contentId) || contentId <= 0) {
      return res.status(400).json({ error: 'Invalid publication ID.' });
    }

    const requestedIdempotencyKey = String(req.body?.idempotencyKey || '').trim();
    const gwCfg = assertProductionPaymentGatewayReady();

    // Replay existing order before creating a new Razorpay order when idempotencyKey matches
    if (requestedIdempotencyKey) {
      const existingOrder = await findPaymentByIdempotencyKeyMongo(requestedIdempotencyKey);
      if (existingOrder && existingOrder.userId === userId) {
        if (isProductionPaymentMode() && existingOrder.mode === 'sandbox') {
          throw new PaymentUnavailableError(
            'Sandbox orders cannot be replayed in production.',
            'PAYMENT_SANDBOX_FORBIDDEN'
          );
        }
        const isSimulatedSandbox =
          isSandboxCheckoutAllowed() && existingOrder.mode === 'sandbox' && !gwCfg.keyId;
        const sandboxPaymentId = isSimulatedSandbox
          ? `pay_sandbox_${crypto.randomBytes(8).toString('hex')}`
          : null;
        const sandboxSignature =
          isSimulatedSandbox && sandboxPaymentId
            ? generatePaymentSignature(existingOrder.providerOrderId, sandboxPaymentId)
            : null;
        const contentTitle =
          typeof existingOrder.metadata?.contentTitle === 'string'
            ? existingOrder.metadata.contentTitle
            : 'Publication';
        return res.status(200).json({
          paymentId: existingOrder.id,
          orderId: existingOrder.providerOrderId,
          receiptNumber: existingOrder.receiptNumber,
          amountInr: paiseToInrNumber(existingOrder.amountPaise),
          amountPaise: existingOrder.amountPaise,
          currency: existingOrder.currency,
          mode: existingOrder.mode,
          configured: Boolean(gwCfg.keyId),
          keyId: gwCfg.keyId,
          contentTitle,
          replayed: true,
          sandboxCheckout: isSimulatedSandbox
            ? {
                providerPaymentId: sandboxPaymentId,
                providerSignature: sandboxSignature,
              }
            : null,
        });
      }
    }

    const content = await resolveContentForPayment(contentId);

    if (!content || content.status !== 'approved') {
      return res.status(404).json({ error: 'Publication is not available for purchase.' });
    }
    if (content.isFree || content.priceInr <= 0) {
      return res.status(400).json({ error: 'This publication is free and requires no payment.' });
    }
    if (content.creatorId === userId) {
      return res.status(400).json({ error: 'You already have full access to your own publication.' });
    }

    // Duplicate purchase protection
    const alreadyPurchased = await hasActivePurchaseMongo(userId, contentId);

    if (alreadyPurchased) {
      return res.status(409).json({ error: 'You have already purchased this publication.' });
    }

    const amountInr = content.priceInr;
    const amountPaise = content.pricePaise;
    const receiptNumber = generateReceiptNumber();
    const idempotencyKey =
      requestedIdempotencyKey ||
      `idem_${userId}_${contentId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const order = await createRazorpayOrder({
      amountInr,
      receipt: receiptNumber,
      notes: {
        contentId: String(content.id),
        userId: String(userId),
        receipt: receiptNumber,
      },
    });

    const created = await createPaymentOrderMongo({
      userId,
      contentId: content.id,
      provider: 'razorpay',
      mode: order.mode,
      providerOrderId: order.orderId,
      amountPaise,
      currency: 'INR',
      idempotencyKey,
      receiptNumber,
      metadata: { contentTitle: content.title },
    });
    const paymentId = created.payment.id;
    const replayed = created.replayed;
    const finalOrderId = created.payment.providerOrderId;
    const finalReceipt = created.payment.receiptNumber;
    const finalMode = created.payment.mode;
    const finalAmountPaise = created.payment.amountPaise;

    // Only generate simulated sandbox tokens in non-production (dev/staging) when keys are unset
    const isSimulatedSandbox = isSandboxCheckoutAllowed() && !order.keyId;
    const sandboxPaymentId = isSimulatedSandbox
      ? `pay_sandbox_${crypto.randomBytes(8).toString('hex')}`
      : null;
    const sandboxSignature =
      isSimulatedSandbox && sandboxPaymentId
        ? generatePaymentSignature(finalOrderId, sandboxPaymentId)
        : null;

    return res.status(replayed ? 200 : 201).json({
      paymentId,
      orderId: finalOrderId,
      receiptNumber: finalReceipt,
      amountInr: paiseToInrNumber(finalAmountPaise),
      amountPaise: finalAmountPaise,
      currency: 'INR',
      mode: finalMode,
      configured: Boolean(order.keyId),
      keyId: order.keyId,
      contentTitle: content.title,
      ...(replayed ? { replayed: true } : {}),
      sandboxCheckout: isSimulatedSandbox
        ? {
            providerPaymentId: sandboxPaymentId,
            providerSignature: sandboxSignature,
          }
        : null,
    });
  } catch (error) {
    return sendFinanceError(res, error, 'Unable to initialize checkout order.');
  }
});

// POST /api/payments/verify
router.post('/verify', requireAuth, async (req: AuthRequest, res) => {
  try {
    const orderId = String(req.body?.orderId || '').trim();
    const providerPaymentId = String(req.body?.providerPaymentId || '').trim();
    const providerSignature = String(req.body?.providerSignature || '').trim();

    if (!orderId || !providerPaymentId || !providerSignature) {
      return res.status(400).json({ error: 'Incomplete payment verification payload.' });
    }

    const payment = await findPaymentByOrderIdMongo(orderId, req.user!.id);

    if (!payment) {
      return res.status(404).json({ error: 'Payment order not found.' });
    }

    const amountInr = paiseToInrNumber(payment.amountPaise);

    const gwCfg = assertProductionPaymentGatewayReady();
    if (
      isProductionPaymentMode() &&
      (providerPaymentId.startsWith('pay_sandbox_') || payment.mode === 'sandbox')
    ) {
      throw new PaymentUnavailableError(
        'Sandbox payment verification is not permitted in production.',
        'PAYMENT_SANDBOX_FORBIDDEN'
      );
    }

    const valid = verifyPaymentSignature(orderId, providerPaymentId, providerSignature);
    if (!valid) {
      await markPaymentFailedConditionalMongo({ paymentId: payment.id });
      return res.status(400).json({ error: 'Payment signature verification failed.' });
    }

    if (gwCfg.configured && !providerPaymentId.startsWith('pay_sandbox_')) {
      await verifyAndCaptureRazorpayPayment({
        providerPaymentId,
        expectedOrderId: orderId,
        expectedAmountInr: amountInr,
      });
    }

    const settled = await settleVerifiedPayment({
      paymentId: payment.id,
      providerPaymentId,
      providerSignature,
    });

    return res.json({
      verified: true,
      alreadySettled: settled.alreadySettled,
      receiptNumber: payment.receiptNumber,
      paymentId: payment.id,
      message: 'Payment verified. Content is now unlocked in your library.',
      ...(settled.sideEffectsPending ? { sideEffectsPending: true } : {}),
    });
  } catch (error) {
    return sendFinanceError(res, error, 'Unable to verify payment.');
  }
});

// POST /api/payments/fail (Record failed or cancelled checkout cleanly — never credits creator)
router.post('/fail', requireAuth, async (req: AuthRequest, res) => {
  try {
    const orderId = String(req.body?.orderId || '').trim();
    const reason = String(req.body?.reason || 'Cancelled or declined at checkout').trim();

    const payment = await findPaymentByOrderIdMongo(orderId, req.user!.id);

    if (!payment) return res.status(404).json({ error: 'Order not found.' });
    if (payment.status === 'captured') {
      return res.status(409).json({ error: 'Payment is already captured.' });
    }
    if (payment.status === 'refunded') {
      return res.status(409).json({ error: 'Payment is already refunded.' });
    }

    await markPaymentFailedConditionalMongo({
      paymentId: payment.id,
      reason,
    });

    return res.json({ status: 'failed', message: 'Payment marked as failed. No earnings were credited.' });
  } catch (error) {
    return sendFinanceError(res, error, 'Unable to record failed payment.');
  }
});

// POST /api/payments/webhook/razorpay (Verified HMAC-SHA256 webhook receiver)
router.post('/webhook/razorpay', async (req, res) => {
  try {
    if (!process.env.RAZORPAY_WEBHOOK_SECRET?.trim()) {
      return res.status(503).json({ error: 'Razorpay webhook secret is not configured.' });
    }
    const signature = String(req.headers['x-razorpay-signature'] || '');
    const rawBody =
      typeof (req as unknown as { rawBody?: string }).rawBody === 'string'
        ? (req as unknown as { rawBody: string }).rawBody
        : JSON.stringify(req.body);

    if (!verifyRazorpayWebhookSignature(rawBody, signature)) {
      return res.status(400).json({ error: 'Invalid webhook signature.' });
    }

    const event = String(req.body?.event || '');
    const entity = req.body?.payload?.payment?.entity;

    if (event === 'payment.captured' && entity?.order_id && entity?.id) {
      const payment = await findPaymentByOrderIdMongo(entity.order_id);

      if (payment && payment.status !== 'captured' && payment.status !== 'refunded') {
        if (entity.amount !== undefined && Number(entity.amount) !== payment.amountPaise) {
          return res.status(400).json({ error: 'Webhook payment amount mismatch.' });
        }
        if (entity.currency && String(entity.currency).toUpperCase() !== 'INR') {
          return res.status(400).json({ error: 'Webhook payment currency mismatch.' });
        }
        await settleVerifiedPayment({
          paymentId: payment.id,
          providerPaymentId: entity.id,
          providerSignature: signature,
        });
      }
    } else if (event === 'payment.failed' && entity?.order_id) {
      await markPaymentFailedConditionalMongo({ providerOrderId: entity.order_id });
    } else if (event === 'refund.created' && entity?.order_id) {
      const payment = await findPaymentByOrderIdMongo(entity.order_id);
      if (payment && payment.status === 'captured') {
        await refundCapturedPayment(payment.id, 'Refunded via Razorpay webhook', {
          skipGatewayApi: true,
          source: 'webhook',
          requestedBy: null,
        });
      }
    }

    return res.json({ received: true });
  } catch (error) {
    return sendFinanceError(res, error, 'Webhook processing error.');
  }
});

// GET /api/payments/receipt/:paymentId
router.get('/receipt/:paymentId', requireAuth, async (req: AuthRequest, res) => {
  try {
    const paymentId = Number(req.params.paymentId);
    if (!Number.isInteger(paymentId) || paymentId <= 0) {
      return res.status(400).json({ error: 'Invalid payment receipt ID.' });
    }

    const payment = await findPaymentByIdMongo(paymentId);
    if (!payment) return res.status(404).json({ error: 'Receipt not found.' });
    if (payment.userId !== req.user!.id && req.user!.role !== 'admin') {
      return res.status(403).json({ error: 'Unauthorized.' });
    }
    const [content, buyer] = await Promise.all([
      resolveContentForPayment(payment.contentId),
      resolveBuyerForReceipt(payment.userId),
    ]);
    if (!content || !buyer) return res.status(404).json({ error: 'Receipt not found.' });

    return res.json({
      receipt: {
        receiptNumber: payment.receiptNumber,
        orderId: payment.providerOrderId,
        providerPaymentId: payment.providerPaymentId,
        mode: payment.mode,
        status: payment.status,
        amountInr: paiseToInrString(payment.amountPaise),
        currency: payment.currency,
        issuedAt: payment.createdAt,
        contentTitle: content.title,
        contentType: content.contentType,
        contentSlug: content.slug,
        buyerName: buyer.name,
        buyerEmail: buyer.email,
        refundReason: payment.refundReason,
      },
    });
  } catch (error) {
    return sendFinanceError(res, error, 'Unable to load receipt.');
  }
});

export default router;
