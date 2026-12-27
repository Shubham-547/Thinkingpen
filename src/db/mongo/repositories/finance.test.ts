import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { getFinanceDbBackend } from '../mode.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MONGO_VALIDATORS } from '../validators.ts';
import {
  ensureMongoIndexes,
  FinanceUniqueIndexPreflightError,
  MONGO_INDEX_DEFINITIONS,
  preflightFinanceUniqueIndexes,
} from '../indexes.ts';
import {
  applyPaymentDeleteCascades,
  applyPurchaseDeleteCascades,
  applyWithdrawalDeleteCascades,
  MONGO_PAYMENT_DELETE_RULES,
  MONGO_PURCHASE_DELETE_RULES,
  MONGO_WITHDRAWAL_DELETE_RULES,
} from '../cascades.ts';
import { MongoConfigError } from '../config.ts';
import { paiseToInrString } from '../types.ts';
import {
  calculateCommissionSplitPaise,
  claimRefundLeaseMongo,
  clampCommissionBps,
  createPaymentOrderMongo,
  ensureCreatorWalletMongo,
  finalizeRefundMongo,
  FinanceConflictError,
  FinanceValidationError,
  getAdminFinanceOverviewAggMongo,
  hasActivePurchaseMongo,
  hasFinancialReferencesForContentMongo,
  isMongoFinanceUnavailableError,
  markPaymentFailedConditionalMongo,
  matchRazorpayRefundCandidates,
  persistGatewayRefundedMongo,
  reconcilePendingFinanceSideEffectsMongo,
  requestWithdrawalMongo,
  settleVerifiedPaymentMongo,
  sumCapturedSpentByUsersMongo,
  transitionWithdrawalMongo,
  type FinanceReconcilerPgAdapter,
} from './finance.ts';
import { getRazorpayPaymentRefunds } from '../../../lib/payments.ts';

/**
 * MOCKED Unit Tests — MongoDB Finance & Commerce Repository (STEP 4 — Sub-Phase 4B, Option A)
 *
 * IMPORTANT: Uses an in-memory mock Db/MongoClient with dot-path updates, conditional filters,
 * simulated unique indexes, and session/transaction wrappers. Does NOT connect to live
 * MongoDB Atlas, PostgreSQL, or Razorpay.
 */

type Doc = Record<string, any>;

function getByPath(obj: Doc, path: string): any {
  const parts = path.split('.');
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

function setByPath(obj: Doc, path: string, val: any): void {
  const parts = path.split('.');
  let cur: any = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    if (cur[p] == null || typeof cur[p] !== 'object') {
      cur[p] = {};
    }
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = structuredClone(val);
}

function incByPath(obj: Doc, path: string, delta: number): void {
  const current = Number(getByPath(obj, path) ?? 0);
  setByPath(obj, path, current + delta);
}

function matchesFilter(doc: Doc, filter: Doc): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(cond) || !cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = key.includes('.') ? getByPath(doc, key) : doc[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond) {
        if (!Array.isArray(cond.$in) || !cond.$in.includes(val)) return false;
      }
      if ('$nin' in cond) {
        if (Array.isArray(cond.$nin) && cond.$nin.includes(val)) return false;
      }
      if ('$gte' in cond) {
        if (typeof val !== 'number' || val < cond.$gte) return false;
      }
      if ('$lte' in cond) {
        if (cond.$lte instanceof Date) {
          if (!(val instanceof Date) || val.getTime() > cond.$lte.getTime()) return false;
        } else if (typeof val === 'string' && typeof cond.$lte === 'string') {
          if (val > cond.$lte) return false;
        } else if (typeof val !== 'number' || val > cond.$lte) return false;
      }
      if ('$exists' in cond) {
        const exists = val !== undefined;
        if (exists !== Boolean(cond.$exists)) return false;
      }
    } else if (cond instanceof Date) {
      if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function projectDoc(doc: Doc, projection?: Record<string, number>): Doc {
  if (!projection) return structuredClone(doc);
  const includes = Object.entries(projection).filter(([k, v]) => k !== '_id' && v === 1);
  if (includes.length === 0) {
    const copy = structuredClone(doc);
    if (projection._id === 0) delete copy._id;
    return copy;
  }
  const out: Doc = {};
  for (const [k] of includes) {
    const v = getByPath(doc, k);
    if (v !== undefined) setByPath(out, k, v);
  }
  return out;
}

function applyUpdate(doc: Doc, update: Doc, isInsert: boolean): void {
  if (update.$setOnInsert && isInsert) {
    for (const [k, v] of Object.entries(update.$setOnInsert)) {
      setByPath(doc, k, v);
    }
  }
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      setByPath(doc, k, v);
    }
  }
  if (update.$inc) {
    for (const [k, v] of Object.entries(update.$inc)) {
      incByPath(doc, k, Number(v));
    }
  }
}

function createMockFinanceEnv(options?: {
  uniqueKeys?: Record<string, string[][]>;
  preflightAggResults?: Record<string, Doc[]>;
}) {
  const stores = new Map<string, Doc[]>();
  const uniqueKeys: Record<string, string[][]> = options?.uniqueKeys ?? {
    [MONGO_COLLECTIONS.payments]: [['idempotencyKey'], ['providerOrderId']],
    [MONGO_COLLECTIONS.purchases]: [['userId', 'contentId']],
    [MONGO_COLLECTIONS.commissionRecords]: [['paymentId']],
    [MONGO_COLLECTIONS.creatorWallets]: [['creatorId']],
  };

  const getStore = (name: string): Doc[] => {
    let s = stores.get(name);
    if (!s) {
      s = [];
      stores.set(name, s);
    }
    return s;
  };

  const checkUnique = (name: string, doc: Doc, excludeIndex = -1) => {
    const rules = uniqueKeys[name] || [];
    const s = getStore(name);
    for (const fields of rules) {
      const hasNull = fields.some((f) => doc[f] === null || doc[f] === undefined);
      if (hasNull) continue;
      for (let i = 0; i < s.length; i += 1) {
        if (i === excludeIndex) continue;
        if (fields.every((f) => s[i][f] === doc[f])) {
          const err = new Error(`E11000 duplicate key error on ${name}.${fields.join(',')}`);
          (err as any).code = 11000;
          throw err;
        }
      }
    }
    // Partial unique index on payments.providerPaymentId when string
    if (name === MONGO_COLLECTIONS.payments && typeof doc.providerPaymentId === 'string') {
      for (let i = 0; i < s.length; i += 1) {
        if (i === excludeIndex) continue;
        if (s[i].providerPaymentId === doc.providerPaymentId) {
          const err = new Error('E11000 duplicate key error on uq_payments_provider_payment_id');
          (err as any).code = 11000;
          throw err;
        }
      }
    }
  };

  const makeCollection = (name: string) => ({
    async findOne(filter: Doc, opts?: { projection?: Record<string, number> }) {
      const found = getStore(name).find((d) => matchesFilter(d, filter));
      return found ? projectDoc(found, opts?.projection) : null;
    },
    find(filter: Doc, opts?: { projection?: Record<string, number> }) {
      let docs = getStore(name).filter((d) => matchesFilter(d, filter)).map((d) => projectDoc(d, opts?.projection));
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          const entries = Object.entries(spec);
          docs = [...docs].sort((a, b) => {
            for (const [k, dir] of entries) {
              const av = a[k] instanceof Date ? a[k].getTime() : a[k];
              const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
              if (av < bv) return -dir;
              if (av > bv) return dir;
            }
            return 0;
          });
          return cursor;
        },
        limit(n: number) {
          docs = docs.slice(0, n);
          return cursor;
        },
        async toArray() {
          return docs;
        },
      };
      return cursor;
    },
    async countDocuments(filter: Doc) {
      return getStore(name).filter((d) => matchesFilter(d, filter)).length;
    },
    async insertOne(doc: Doc) {
      const copy = structuredClone(doc);
      checkUnique(name, copy);
      getStore(name).push(copy);
      return { insertedId: copy._id ?? copy.id };
    },
    async insertMany(docs: Doc[]) {
      for (const d of docs) {
        const copy = structuredClone(d);
        checkUnique(name, copy);
        getStore(name).push(copy);
      }
      return { insertedCount: docs.length };
    },
    async updateOne(filter: Doc, update: Doc, opts?: { upsert?: boolean }) {
      const s = getStore(name);
      const idx = s.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) {
        if (!opts?.upsert) return { matchedCount: 0, modifiedCount: 0 };
        const newDoc: Doc = {};
        for (const [fk, fv] of Object.entries(filter)) {
          if (!fk.startsWith('$') && (fv === null || typeof fv !== 'object' || fv instanceof Date)) {
            setByPath(newDoc, fk, fv);
          }
        }
        applyUpdate(newDoc, update, true);
        checkUnique(name, newDoc);
        s.push(newDoc);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      const next = structuredClone(s[idx]);
      applyUpdate(next, update, false);
      checkUnique(name, next, idx);
      s[idx] = next;
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(filter: Doc, update: Doc) {
      const s = getStore(name);
      let count = 0;
      for (let i = 0; i < s.length; i += 1) {
        if (matchesFilter(s[i], filter)) {
          const next = structuredClone(s[i]);
          applyUpdate(next, update, false);
          s[i] = next;
          count += 1;
        }
      }
      return { matchedCount: count, modifiedCount: count };
    },
    async findOneAndUpdate(filter: Doc, update: Doc, opts?: { upsert?: boolean; returnDocument?: 'before' | 'after' }) {
      const s = getStore(name);
      const idx = s.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) {
        if (!opts?.upsert) return null;
        const newDoc: Doc = {};
        for (const [fk, fv] of Object.entries(filter)) {
          if (!fk.startsWith('$') && (fv === null || typeof fv !== 'object' || fv instanceof Date)) {
            setByPath(newDoc, fk, fv);
          }
        }
        applyUpdate(newDoc, update, true);
        checkUnique(name, newDoc);
        s.push(newDoc);
        return opts?.returnDocument === 'before' ? null : structuredClone(newDoc);
      }
      const before = structuredClone(s[idx]);
      const next = structuredClone(s[idx]);
      applyUpdate(next, update, false);
      checkUnique(name, next, idx);
      s[idx] = next;
      return opts?.returnDocument === 'before' ? before : structuredClone(next);
    },
    async deleteMany(filter: Doc) {
      const s = getStore(name);
      const kept = s.filter((d) => !matchesFilter(d, filter));
      const deletedCount = s.length - kept.length;
      stores.set(name, kept);
      return { deletedCount };
    },
    aggregate(pipeline: Doc[]) {
      return {
        async toArray() {
          if (options?.preflightAggResults?.[name]) {
            return options.preflightAggResults[name];
          }
          // Minimal support for preflight duplicate aggregation
          const s = getStore(name);
          const groupStage = pipeline.find((st) => st.$group)?.$group;
          const groupIdSpec = groupStage?._id;
          if (!groupIdSpec || typeof groupIdSpec !== 'object') return [];
          const fields = Object.keys(groupIdSpec);
          const match = pipeline[0]?.$match || {};
          const groups = new Map<string, { key: Doc; ids: Array<number | string> }>();
          for (const d of s) {
            if (!matchesFilter(d, match)) continue;
            const keyObj: Doc = {};
            for (const f of fields) keyObj[f] = d[f];
            const k = JSON.stringify(keyObj);
            const g = groups.get(k) ?? { key: keyObj, ids: [] };
            g.ids.push(d.id);
            groups.set(k, g);
          }
          return Array.from(groups.values())
            .filter((g) => g.ids.length > 1)
            .map((g) => ({ _id: g.key, count: g.ids.length, ids: g.ids }));
        },
      };
    },
  });

  const db = {
    collection: (name: string) => makeCollection(name),
    async listCollections() {
      return { async toArray() { return []; } };
    },
  } as unknown as Db;

  const client = {
    startSession() {
      let inTx = false;
      const session = {
        inTransaction: () => inTx,
        async withTransaction(fn: () => Promise<void>) {
          inTx = true;
          try {
            await fn();
          } finally {
            inTx = false;
          }
        },
        async endSession() {
          inTx = false;
        },
      } as unknown as ClientSession;
      return session;
    },
  } as unknown as MongoClient;

  return { db, client, getStore, seed: (name: string, docs: Doc[]) => stores.set(name, structuredClone(docs)) };
}

describe('Finance & Commerce Sub-Phase 4B (MOCKED)', () => {
  it('enforces MongoDB-only finance backend mode', () => {
    assert.throws(() => getFinanceDbBackend({}));
    assert.equal(getFinanceDbBackend({ DB_BACKEND: 'mongodb' }), 'mongodb');
    assert.equal(getFinanceDbBackend({ DB_BACKEND: 'mongodb', DB_FINANCE_BACKEND: 'mongodb' }), 'mongodb');
    assert.throws(() => getFinanceDbBackend({ DB_BACKEND: 'postgres' }));
    assert.throws(() => getFinanceDbBackend({ DB_BACKEND: 'mongodb', DB_FINANCE_BACKEND: 'postgres' }));
  });

  it('registers 32 strict validators (all 6 finance collections), unique indexes, and non-destructive preflight', async () => {
    assert.equal(MONGO_VALIDATORS.length, 32);
    const finCols = [
      'payments',
      'purchases',
      'commission_records',
      'creator_wallets',
      'withdrawals',
      'transactions',
    ];
    for (const name of finCols) {
      const def = MONGO_VALIDATORS.find((v) => v.collection === name);
      assert.ok(def, `Missing validator for ${name}`);
      assert.equal(def!.validationLevel, 'strict');
      assert.equal(def!.validationAction, 'error');
    }

    const indexNames = new Set(MONGO_INDEX_DEFINITIONS.map((i) => i.name));
    assert.ok(indexNames.has('uq_payments_provider_payment_id'));
    assert.ok(indexNames.has('uq_commission_payment'));
    assert.ok(indexNames.has('idx_purchases_payment'));
    assert.ok(indexNames.has('idx_transactions_payment'));

    // Preflight detects empty-string providerPaymentId without deleting data
    const envEmpty = createMockFinanceEnv();
    envEmpty.seed(MONGO_COLLECTIONS.payments, [{ id: 1, providerPaymentId: '' }]);
    const emptyReport = await preflightFinanceUniqueIndexes(envEmpty.db);
    assert.equal(emptyReport.ok, false);
    assert.ok(
      emptyReport.blockedIndexes.some(
        (b) => b.collection === MONGO_COLLECTIONS.payments && b.emptyStringAnomalyCount === 1
      )
    );
    await assert.rejects(
      () => ensureMongoIndexes(envEmpty.db, { dryRun: false, onlyCollections: [MONGO_COLLECTIONS.payments] }),
      (err: unknown) => err instanceof FinanceUniqueIndexPreflightError
    );
    assert.equal(envEmpty.getStore(MONGO_COLLECTIONS.payments).length, 1);

    // Preflight detects duplicate commission_records.paymentId without mutating records
    const envDup = createMockFinanceEnv({
      uniqueKeys: {},
      preflightAggResults: {
        [MONGO_COLLECTIONS.commissionRecords]: [{ _id: { paymentId: 42 }, count: 2, ids: [1, 2] }],
      },
    });
    const dupReport = await preflightFinanceUniqueIndexes(envDup.db);
    assert.equal(dupReport.ok, false);
    assert.ok(
      dupReport.blockedIndexes.some(
        (b) =>
          b.collection === MONGO_COLLECTIONS.commissionRecords &&
          b.indexName === 'uq_commission_payment' &&
          b.duplicateGroupCount === 1
      )
    );
    await assert.rejects(
      () =>
        ensureMongoIndexes(envDup.db, {
          dryRun: false,
          onlyCollections: [MONGO_COLLECTIONS.commissionRecords],
        }),
      (err: unknown) => err instanceof FinanceUniqueIndexPreflightError
    );
  });

  it('keeps financial cascade registries strictly isolated and executes payment/purchase/withdrawal rules', async () => {
    assert.equal(MONGO_PAYMENT_DELETE_RULES.length, 3);
    assert.equal(MONGO_PURCHASE_DELETE_RULES.length, 1);
    assert.equal(MONGO_WITHDRAWAL_DELETE_RULES.length, 1);

    const env = createMockFinanceEnv();
    env.seed(MONGO_COLLECTIONS.purchases, [{ id: 1, paymentId: 10 }]);
    env.seed(MONGO_COLLECTIONS.commissionRecords, [{ id: 2, paymentId: 10, purchaseId: 1 }]);
    env.seed(MONGO_COLLECTIONS.transactions, [{ id: 3, paymentId: 10, withdrawalId: 20 }]);

    await applyPaymentDeleteCascades(10, { db: env.db });
    assert.equal(env.getStore(MONGO_COLLECTIONS.purchases)[0].paymentId, null);
    assert.equal(env.getStore(MONGO_COLLECTIONS.commissionRecords).length, 0);
    assert.equal(env.getStore(MONGO_COLLECTIONS.transactions)[0].paymentId, null);

    env.seed(MONGO_COLLECTIONS.commissionRecords, [{ id: 4, paymentId: 11, purchaseId: 1 }]);
    await applyPurchaseDeleteCascades(1, { db: env.db });
    assert.equal(env.getStore(MONGO_COLLECTIONS.commissionRecords)[0].purchaseId, null);

    await applyWithdrawalDeleteCascades(20, { db: env.db });
    assert.equal(env.getStore(MONGO_COLLECTIONS.transactions)[0].withdrawalId, null);
  });

  it('computes integer paise commission splits with INR parity', () => {
    assert.equal(clampCommissionBps(200), 500);
    assert.equal(clampCommissionBps(5000), 2000);
    const split = calculateCommissionSplitPaise(49900, 1250);
    assert.equal(split.platformCommissionPaise, 6238);
    assert.equal(split.creatorEarningsPaise, 43662);
    assert.equal(split.platformCommissionPaise + split.creatorEarningsPaise, split.grossPaise);
    assert.equal(paiseToInrString(split.creatorEarningsPaise), '436.62');
  });

  it('replays duplicate order creation by idempotencyKey and protects captured payments from /fail', async () => {
    const env = createMockFinanceEnv();
    const first = await createPaymentOrderMongo(
      {
        userId: 5,
        contentId: 9,
        mode: 'sandbox',
        providerOrderId: 'order_1',
        amountPaise: 29900,
        idempotencyKey: 'idem_abc',
        receiptNumber: 'SP-001',
      },
      { db: env.db, client: env.client }
    );
    assert.equal(first.replayed, false);

    const second = await createPaymentOrderMongo(
      {
        userId: 5,
        contentId: 9,
        mode: 'sandbox',
        providerOrderId: 'order_2',
        amountPaise: 29900,
        idempotencyKey: 'idem_abc',
        receiptNumber: 'SP-002',
      },
      { db: env.db, client: env.client }
    );
    assert.equal(second.replayed, true);
    assert.equal(second.payment.id, first.payment.id);
    assert.equal(second.payment.providerOrderId, 'order_1');

    // Mark captured directly then attempt fail
    env.getStore(MONGO_COLLECTIONS.payments)[0].status = 'captured';
    const failRes = await markPaymentFailedConditionalMongo(
      { paymentId: first.payment.id, reason: 'cancelled' },
      { db: env.db, client: env.client }
    );
    assert.equal(failRes.updated, false);
    assert.equal(failRes.payment?.status, 'captured');
  });

  it('settles idempotently in aligned mode and supports buy -> refund -> buy counter parity', async () => {
    const env = createMockFinanceEnv();
    env.seed(MONGO_COLLECTIONS.contents, [
      { id: 10, creatorId: 2, title: 'Quantum Notes', slug: 'quantum-notes', purchasesCount: 0 },
    ]);
    env.seed(MONGO_COLLECTIONS.creatorProfiles, [{ id: 1, userId: 2, totalSales: 0 }]);

    const order1 = await createPaymentOrderMongo(
      {
        userId: 7,
        contentId: 10,
        mode: 'sandbox',
        providerOrderId: 'order_s1',
        amountPaise: 50000,
        idempotencyKey: 'idem_s1',
        receiptNumber: 'SP-101',
      },
      { db: env.db, client: env.client }
    );

    const s1 = await settleVerifiedPaymentMongo(
      {
        paymentId: order1.payment.id,
        providerPaymentId: 'pay_1',
        providerSignature: 'sig_1',
        authAligned: true,
        contentAligned: true,
        communityAligned: true,
        resolveContent: async () => ({ id: 10, creatorId: 2, title: 'Quantum Notes', slug: 'quantum-notes' }),
        resolveCommissionRate: async () => ({ rate: 10, source: 'platform' }),
      },
      { db: env.db, client: env.client }
    );
    assert.equal(s1.alreadySettled, false);
    assert.equal(s1.sideEffectsPending, false);
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].purchasesCount, 1);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorProfiles)[0].totalSales, 1);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 45000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.commissionRecords)[0].creatorProfileExistedAtSettlement, true);
    assert.equal(env.getStore(MONGO_COLLECTIONS.transactions).length, 3);
    assert.equal(env.getStore(MONGO_COLLECTIONS.notifications).length, 2);

    // Replay settlement -> no double credit
    const replay = await settleVerifiedPaymentMongo(
      {
        paymentId: order1.payment.id,
        providerPaymentId: 'pay_1',
        providerSignature: 'sig_1',
        authAligned: true,
        contentAligned: true,
        communityAligned: true,
        resolveContent: async () => ({ id: 10, creatorId: 2, title: 'Quantum Notes', slug: 'quantum-notes' }),
        resolveCommissionRate: async () => ({ rate: 10, source: 'platform' }),
      },
      { db: env.db, client: env.client }
    );
    assert.equal(replay.alreadySettled, true);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 45000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].purchasesCount, 1);

    // Refund payment 1
    const claim = await claimRefundLeaseMongo(
      { paymentId: order1.payment.id, reason: 'Buyer request', source: 'admin', requestedBy: 1 },
      { db: env.db, client: env.client }
    );
    assert.equal(claim.status, 'claimed');
    await persistGatewayRefundedMongo(
      { paymentId: order1.payment.id, attemptId: claim.attemptId, gatewayRefundId: 'rfnd_1' },
      { db: env.db, client: env.client }
    );
    const fin = await finalizeRefundMongo(
      {
        paymentId: order1.payment.id,
        attemptId: claim.attemptId,
        reason: 'Buyer request',
        gatewayRefundId: 'rfnd_1',
        requestedBy: 1,
        communityAligned: true,
        adminAligned: true,
      },
      { db: env.db, client: env.client }
    );
    assert.equal(fin.refunded, true);
    assert.equal(fin.shortfall, null);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 0);
    // Refunds never decrement purchasesCount / totalSales
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].purchasesCount, 1);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorProfiles)[0].totalSales, 1);

    // Buy again after refund -> 1 purchase row (upserted), 2 commissions, purchasesCount = 2
    const order2 = await createPaymentOrderMongo(
      {
        userId: 7,
        contentId: 10,
        mode: 'sandbox',
        providerOrderId: 'order_s2',
        amountPaise: 50000,
        idempotencyKey: 'idem_s2',
        receiptNumber: 'SP-102',
      },
      { db: env.db, client: env.client }
    );
    await settleVerifiedPaymentMongo(
      {
        paymentId: order2.payment.id,
        providerPaymentId: 'pay_2',
        providerSignature: 'sig_2',
        authAligned: true,
        contentAligned: true,
        communityAligned: true,
        resolveContent: async () => ({ id: 10, creatorId: 2, title: 'Quantum Notes', slug: 'quantum-notes' }),
        resolveCommissionRate: async () => ({ rate: 10, source: 'platform' }),
      },
      { db: env.db, client: env.client }
    );
    assert.equal(env.getStore(MONGO_COLLECTIONS.purchases).length, 1);
    assert.equal(env.getStore(MONGO_COLLECTIONS.purchases)[0].status, 'active');
    assert.equal(env.getStore(MONGO_COLLECTIONS.commissionRecords).length, 2);
    assert.equal(env.getStore(MONGO_COLLECTIONS.contents)[0].purchasesCount, 2);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorProfiles)[0].totalSales, 2);
  });

  it('enforces 3-phase refund lease fencing, expired-lease reconciliation, and Tier 1-3 matching', async () => {
    // Tier 1 exact ID
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'rfnd_exact', amount: 50000, currency: 'INR', status: 'processed' }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
        expectedGatewayRefundId: 'rfnd_exact',
      }).outcome,
      'confirmed'
    );

    // Tier 2 unique attemptId match (ignores failed refund)
    const t2 = matchRazorpayRefundCandidates({
      items: [
        { id: 'rfnd_fail', amount: 50000, currency: 'INR', status: 'failed', notes: { attemptId: 'a1' } },
        { id: 'rfnd_ok', amount: 50000, currency: 'INR', status: 'processed', notes: { attemptId: 'a1' } },
      ],
      paginationComplete: true,
      expectedAmountPaise: 50000,
      receiptNumber: 'SP-1',
      knownAttemptIds: ['a1'],
    });
    assert.equal(t2.outcome, 'confirmed');
    assert.equal(t2.matchedRefundId, 'rfnd_ok');

    // Tier 2 multiple matches -> ambiguous_multiple
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [
          { id: 'r1', amount: 50000, currency: 'INR', status: 'processed', notes: { receipt: 'SP-1' } },
          { id: 'r2', amount: 50000, currency: 'INR', status: 'pending', notes: { receipt: 'SP-1' } },
        ],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
      }).outcome,
      'ambiguous_multiple'
    );

    // Tier 3 unattributed same amount -> ambiguous_unattributed
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'r_unknown', amount: 50000, currency: 'INR', status: 'processed', notes: {} }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
      }).outcome,
      'ambiguous_unattributed'
    );

    // Incomplete pagination -> blocks POST
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [],
        paginationComplete: false,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
      }).outcome,
      'incomplete_pagination'
    );

    // Active lease blocks concurrent worker; expired lease requires GET reconciliation first; stale worker fenced
    const env = createMockFinanceEnv();
    env.seed(MONGO_COLLECTIONS.payments, [
      {
        id: 1,
        userId: 5,
        contentId: 10,
        provider: 'razorpay',
        mode: 'live',
        providerOrderId: 'order_r1',
        providerPaymentId: 'pay_r1',
        providerSignature: 'sig',
        amountPaise: 30000,
        currency: 'INR',
        status: 'captured',
        idempotencyKey: 'idem_r1',
        receiptNumber: 'SP-R1',
        refundReason: null,
        metadata: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const t0 = new Date('2026-01-01T00:00:00Z');
    const c1 = await claimRefundLeaseMongo(
      { paymentId: 1, reason: 'r', source: 'admin', requestedBy: 1, now: t0, leaseMs: 120_000 },
      { db: env.db, client: env.client }
    );
    assert.equal(c1.status, 'claimed');
    assert.equal(c1.mustReconcileGatewayFirst, false);

    // Concurrent claim while lease active -> 409
    await assert.rejects(
      () =>
        claimRefundLeaseMongo(
          { paymentId: 1, reason: 'r', source: 'admin', requestedBy: 1, now: new Date(t0.getTime() + 10_000) },
          { db: env.db, client: env.client }
        ),
      (err: unknown) => err instanceof FinanceConflictError && err.code === 'REFUND_IN_PROGRESS'
    );

    // Takeover after expiry -> mustReconcileGatewayFirst = true and keeps old attemptId
    const c2 = await claimRefundLeaseMongo(
      { paymentId: 1, reason: 'r', source: 'admin', requestedBy: 1, now: new Date(t0.getTime() + 125_000) },
      { db: env.db, client: env.client }
    );
    assert.equal(c2.status, 'claimed');
    assert.equal(c2.mustReconcileGatewayFirst, true);
    assert.ok(c2.knownAttemptIds.includes(c1.attemptId));

    // Stale worker 1 cannot overwrite attempt 2
    const staleWrite = await persistGatewayRefundedMongo(
      { paymentId: 1, attemptId: c1.attemptId, gatewayRefundId: 'rfnd_stale' },
      { db: env.db, client: env.client }
    );
    assert.equal(staleWrite.updated, false);
    assert.equal(staleWrite.reason, 'stale_owner');
  });

  it('clamps creator wallet non-negatively on refund shortfall and records durable deficit separately from buyer refund', async () => {
    const env = createMockFinanceEnv();
    env.seed(MONGO_COLLECTIONS.payments, [
      {
        id: 50,
        userId: 7,
        contentId: 10,
        provider: 'razorpay',
        mode: 'sandbox',
        providerOrderId: 'order_sf',
        providerPaymentId: 'pay_sf',
        providerSignature: 'sig',
        amountPaise: 100000,
        currency: 'INR',
        status: 'captured',
        idempotencyKey: 'idem_sf',
        receiptNumber: 'SP-SF',
        refundReason: null,
        metadata: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    env.seed(MONGO_COLLECTIONS.purchases, [{ id: 1, userId: 7, contentId: 10, paymentId: 50, pricePaidPaise: 100000, status: 'active', purchasedAt: new Date() }]);
    env.seed(MONGO_COLLECTIONS.commissionRecords, [
      {
        id: 1,
        paymentId: 50,
        purchaseId: 1,
        contentId: 10,
        creatorId: 2,
        grossAmountPaise: 100000,
        commissionRateBps: 1000,
        commissionSource: 'platform',
        platformCommissionPaise: 10000,
        creatorEarningsPaise: 90000,
        status: 'credited',
        createdAt: new Date(),
      },
    ]);
    // Creator already withdrew ₹700, leaving only ₹200 available
    env.seed(MONGO_COLLECTIONS.creatorWallets, [
      {
        id: 1,
        creatorId: 2,
        totalEarningsPaise: 90000,
        pendingEarningsPaise: 0,
        availableBalancePaise: 20000,
        withdrawnAmountPaise: 70000,
        updatedAt: new Date(),
      },
    ]);

    const claim = await claimRefundLeaseMongo(
      { paymentId: 50, reason: 'dispute', source: 'admin', requestedBy: 1 },
      { db: env.db, client: env.client }
    );
    assert.equal(claim.status, 'claimed');
    const fin = await finalizeRefundMongo(
      {
        paymentId: 50,
        attemptId: claim.attemptId,
        reason: 'dispute',
        gatewayRefundId: 'rfnd_sf',
        requestedBy: 1,
        communityAligned: true,
        adminAligned: true,
      },
      { db: env.db, client: env.client }
    );

    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 0);
    assert.equal(fin.shortfall?.buyerRefundPaise, 100000);
    assert.equal(fin.shortfall?.creatorReversalPaise, 90000);
    assert.equal(fin.shortfall?.availableDeductedPaise, 20000);
    assert.equal(fin.shortfall?.availableShortfallPaise, 70000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.commissionRecords)[0].reversalShortfallPaise, 70000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.transactions)[0].amountPaise, 100000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.auditLogs)[0].action, 'refund_wallet_shortfall');
  });

  it('enforces atomic withdrawal balance guard and conditional state transitions', async () => {
    const env = createMockFinanceEnv();
    await ensureCreatorWalletMongo(2, { db: env.db, client: env.client });
    env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise = 50000;
    env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].totalEarningsPaise = 50000;

    // Below ₹100 rejected
    await assert.rejects(
      () =>
        requestWithdrawalMongo(
          {
            creatorId: 2,
            amountPaise: 5000,
            payoutMethod: 'upi',
            payoutDetails: { upiId: 'a@upi' },
            creatorName: 'Dr. A',
            adminUserIds: [1],
            communityAligned: true,
          },
          { db: env.db, client: env.client }
        ),
      FinanceValidationError
    );

    const w1 = await requestWithdrawalMongo(
      {
        creatorId: 2,
        amountPaise: 30000,
        payoutMethod: 'upi',
        payoutDetails: { upiId: 'a@upi' },
        creatorName: 'Dr. A',
        adminUserIds: [1],
        communityAligned: true,
      },
      { db: env.db, client: env.client }
    );
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].availableBalancePaise, 20000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].pendingEarningsPaise, 30000);

    // Over-withdrawal blocked atomically
    await assert.rejects(
      () =>
        requestWithdrawalMongo(
          {
            creatorId: 2,
            amountPaise: 30000,
            payoutMethod: 'upi',
            payoutDetails: { upiId: 'a@upi' },
            creatorName: 'Dr. A',
            adminUserIds: [1],
            communityAligned: true,
          },
          { db: env.db, client: env.client }
        ),
      /Insufficient/
    );

    // Cannot mark paid before approve
    await assert.rejects(
      () =>
        transitionWithdrawalMongo(
          {
            withdrawalId: w1.withdrawal.id,
            action: 'paid',
            adminId: 1,
            payoutReference: 'UTR123456',
            communityAligned: true,
            adminAligned: true,
          },
          { db: env.db, client: env.client }
        ),
      FinanceConflictError
    );

    // Approve -> paid with valid UTR
    await transitionWithdrawalMongo(
      {
        withdrawalId: w1.withdrawal.id,
        action: 'approve',
        adminId: 1,
        communityAligned: true,
        adminAligned: true,
      },
      { db: env.db, client: env.client }
    );
    await transitionWithdrawalMongo(
      {
        withdrawalId: w1.withdrawal.id,
        action: 'paid',
        adminId: 1,
        payoutReference: 'UTR998877',
        communityAligned: true,
        adminAligned: true,
      },
      { db: env.db, client: env.client }
    );
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].pendingEarningsPaise, 0);
    assert.equal(env.getStore(MONGO_COLLECTIONS.creatorWallets)[0].withdrawnAmountPaise, 30000);
    assert.equal(env.getStore(MONGO_COLLECTIONS.transactions)[0].status, 'completed');
  });

  it('reconciles mixed-backend pending side effects under Option A and preserves higher PG counters', async () => {
    const env = createMockFinanceEnv();
    const order = await createPaymentOrderMongo(
      {
        userId: 7,
        contentId: 10,
        mode: 'sandbox',
        providerOrderId: 'order_mix1',
        amountPaise: 20000,
        idempotencyKey: 'idem_mix1',
        receiptNumber: 'SP-M1',
      },
      { db: env.db, client: env.client }
    );
    const settled = await settleVerifiedPaymentMongo(
      {
        paymentId: order.payment.id,
        providerPaymentId: 'pay_mix1',
        providerSignature: 'sig_mix1',
        authAligned: false,
        contentAligned: false,
        communityAligned: false,
        resolveContent: async () => ({ id: 10, creatorId: 2, title: 'Mix Notes', slug: 'mix-notes' }),
        resolveCommissionRate: async () => ({ rate: 10, source: 'platform' }),
        resolveCreatorProfileExistedWhenPg: async () => true,
      },
      { db: env.db, client: env.client }
    );
    assert.equal(settled.sideEffectsPending, true);

    const insertedNotifs: string[] = [];
    const pgAdapter: FinanceReconcilerPgAdapter = {
      async reconcileContentPurchasesCounter(_id, target) {
        return {
          status: 'mismatch_higher',
          preLockValue: target + 3,
          observedPgValue: target + 3,
          computedTarget: target,
          delta: 3,
          requiresManualReview: true,
        };
      },
      async reconcileCreatorTotalSalesCounter(_id, known, _unknown) {
        return {
          status: 'repaired',
          preLockValue: 0,
          observedPgValue: 0,
          computedTarget: known,
          delta: known,
          requiresManualReview: false,
        };
      },
      async insertNotificationWithAdvisoryLock(p) {
        insertedNotifs.push(p.dedupKey);
        return { inserted: true };
      },
      async insertAuditLogWithAdvisoryLock() {
        return { inserted: true };
      },
    };

    const report = await reconcilePendingFinanceSideEffectsMongo(
      {
        pgAdapter,
        resolveContentInfo: async () => ({ title: 'Mix Notes', slug: 'mix-notes', creatorId: 2 }),
      },
      { db: env.db, client: env.client }
    );
    assert.equal(report.manualReviewMarkers, 1);
    assert.equal(report.syncedMarkers, 3);
    assert.equal(insertedNotifs.length, 2);

    const updatedPay = env.getStore(MONGO_COLLECTIONS.payments)[0];
    // Higher PG counter MUST remain pending / flagged for manual review (not cleared!)
    assert.equal(updatedPay.metadata.pendingSideEffects.contentPurchasesCount.pending, true);
    assert.equal(updatedPay.metadata.pendingSideEffects.contentPurchasesCount.status, 'mismatch_higher');
    assert.equal(updatedPay.metadata.pendingSideEffects.creatorTotalSales.pending, false);
    assert.equal(updatedPay.metadata.pendingSideEffects.buyerNotification.pending, false);
  });

  it('supports read aggregations and classifies MongoDB unavailability errors as retryable 503', async () => {
    assert.equal(isMongoFinanceUnavailableError(new MongoConfigError('NOT_CONNECTED', 'down')), true);
    assert.equal(isMongoFinanceUnavailableError(new Error('ordinary bug')), false);

    const env = createMockFinanceEnv();
    env.seed(MONGO_COLLECTIONS.payments, [
      { id: 1, userId: 7, contentId: 10, amountPaise: 50000, status: 'captured', createdAt: new Date('2026-05-01T00:00:00Z') },
    ]);
    env.seed(MONGO_COLLECTIONS.purchases, [{ id: 1, userId: 7, contentId: 10, paymentId: 1, pricePaidPaise: 50000, status: 'active' }]);
    env.seed(MONGO_COLLECTIONS.commissionRecords, [
      { id: 1, paymentId: 1, contentId: 10, creatorId: 2, grossAmountPaise: 50000, platformCommissionPaise: 5000, creatorEarningsPaise: 45000, status: 'credited', createdAt: new Date('2026-05-01T00:00:00Z') },
    ]);
    env.seed(MONGO_COLLECTIONS.withdrawals, [{ id: 1, creatorId: 2, amountPaise: 15000, status: 'pending' }]);

    assert.equal(await hasActivePurchaseMongo(7, 10, { db: env.db }), true);
    assert.equal(await hasFinancialReferencesForContentMongo(10, { db: env.db }), true);
    assert.equal((await sumCapturedSpentByUsersMongo([7], { db: env.db })).get(7), 50000);

    const agg = await getAdminFinanceOverviewAggMongo({ db: env.db });
    assert.equal(agg.totalRevenuePaise, 50000);
    assert.equal(agg.platformCommissionPaise, 5000);
    assert.equal(agg.creatorEarningsPaise, 45000);
    assert.equal(agg.pendingWithdrawalsCount, 1);
    assert.equal(agg.pendingWithdrawalsPaise, 15000);
  });

  it('4B regression: blocks malformed/partial/missing-currency/Tier-1-mismatch Razorpay refunds and fails closed on missing credentials', async () => {
    // Tier 1 amount mismatch
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'rfnd_exact', amount: 40000, currency: 'INR', status: 'processed' }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
        expectedGatewayRefundId: 'rfnd_exact',
      }).outcome,
      'partial_refund'
    );

    // Tier 1 currency mismatch
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'rfnd_exact', amount: 50000, currency: 'USD', status: 'processed' }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
        expectedGatewayRefundId: 'rfnd_exact',
      }).outcome,
      'amount_currency_mismatch'
    );

    // Missing currency must NEVER default to INR
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'rfnd_nocur', amount: 50000, status: 'processed', notes: { attemptId: 'a1' } }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
      }).outcome,
      'amount_currency_mismatch'
    );

    // Partial refund must NEVER return no_match
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'rfnd_part', amount: 25000, currency: 'INR', status: 'processed', notes: {} }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
      }).outcome,
      'partial_refund'
    );

    // Missing/invalid amount must NEVER return no_match
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [{ id: 'rfnd_badamt', amount: NaN, currency: 'INR', status: 'processed', notes: {} }],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
      }).outcome,
      'malformed_response'
    );

    // Malformed flag blocks POST
    assert.equal(
      matchRazorpayRefundCandidates({
        items: [],
        paginationComplete: true,
        expectedAmountPaise: 50000,
        receiptNumber: 'SP-1',
        knownAttemptIds: ['a1'],
        malformed: true,
      }).outcome,
      'malformed_response'
    );

    // Missing credentials on non-sandbox payment fails closed
    const prevKeyId = process.env.RAZORPAY_KEY_ID;
    const prevSecret = process.env.RAZORPAY_KEY_SECRET;
    const prevFetch = globalThis.fetch;
    try {
      delete process.env.RAZORPAY_KEY_ID;
      delete process.env.RAZORPAY_KEY_SECRET;

      const missingCreds = await getRazorpayPaymentRefunds({ providerPaymentId: 'pay_live_123' });
      assert.equal(missingCreds.credentialsMissing, true);
      assert.equal(missingCreds.paginationComplete, false);
      assert.equal(missingCreds.skipped, undefined);

      // Sandbox payment returns skipped: true, isSandbox: true, paginationComplete: false
      const sb = await getRazorpayPaymentRefunds({ providerPaymentId: 'pay_sandbox_123' });
      assert.equal(sb.skipped, true);
      assert.equal(sb.isSandbox, true);
      assert.equal(sb.paginationComplete, false);

      // Mock Razorpay credentials and test malformed HTTP 200 JSON / missing items / invalid pagination count
      process.env.RAZORPAY_KEY_ID = 'rzp_test_mock';
      process.env.RAZORPAY_KEY_SECRET = 'mock_secret';

      globalThis.fetch = async () => new Response('not-json', { status: 200 });
      const badJson = await getRazorpayPaymentRefunds({ providerPaymentId: 'pay_live_123' });
      assert.equal(badJson.malformed, true);
      assert.equal(badJson.paginationComplete, false);

      globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200 });
      const missingItems = await getRazorpayPaymentRefunds({ providerPaymentId: 'pay_live_123' });
      assert.equal(missingItems.malformed, true);
      assert.equal(missingItems.paginationComplete, false);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ items: [{ id: 'rfnd_1' }], count: 5 }), { status: 200 });
      const badCount = await getRazorpayPaymentRefunds({ providerPaymentId: 'pay_live_123' });
      assert.equal(badCount.malformed, true);
      assert.equal(badCount.paginationComplete, false);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ items: [{ id: 'rfnd_1', amount: 50000, currency: 'INR', status: 'processed' }], count: 1 }), { status: 200 });
      const goodRes = await getRazorpayPaymentRefunds({ providerPaymentId: 'pay_live_123' });
      assert.equal(goodRes.paginationComplete, true);
      assert.equal(goodRes.malformed, undefined);
      assert.equal(goodRes.items.length, 1);
    } finally {
      globalThis.fetch = prevFetch;
      if (prevKeyId === undefined) delete process.env.RAZORPAY_KEY_ID;
      else process.env.RAZORPAY_KEY_ID = prevKeyId;
      if (prevSecret === undefined) delete process.env.RAZORPAY_KEY_SECRET;
      else process.env.RAZORPAY_KEY_SECRET = prevSecret;
    }

    // Lease takeover preserves requiresManualReview=true before GET reconciliation completes
    const env = createMockFinanceEnv();
    const t0 = new Date('2026-06-01T00:00:00Z');
    env.seed(MONGO_COLLECTIONS.payments, [
      {
        id: 77,
        userId: 5,
        contentId: 10,
        provider: 'razorpay',
        mode: 'live',
        providerOrderId: 'order_mr',
        providerPaymentId: 'pay_mr',
        providerSignature: 'sig',
        amountPaise: 30000,
        currency: 'INR',
        status: 'captured',
        idempotencyKey: 'idem_mr',
        receiptNumber: 'SP-MR',
        refundReason: null,
        metadata: {
          refundWorkflow: {
            state: 'gateway_unknown',
            attemptId: 'old_att',
            attemptCount: 1,
            reason: 'test',
            source: 'admin',
            requestedBy: 1,
            claimedAt: t0.toISOString(),
            leaseExpiresAt: t0.toISOString(),
            gatewayRefundId: null,
            gatewayConfirmedAt: null,
            requiresManualReview: true,
            candidateRefundIds: ['r_ambig'],
            lastError: 'ambiguous',
            updatedAt: t0.toISOString(),
          },
        },
        createdAt: t0,
        updatedAt: t0,
      },
    ]);
    const reclaimed = await claimRefundLeaseMongo(
      { paymentId: 77, reason: 'retry', source: 'admin', requestedBy: 1, now: new Date(t0.getTime() + 5000) },
      { db: env.db, client: env.client }
    );
    assert.equal(reclaimed.status, 'claimed');
    assert.equal(reclaimed.mustReconcileGatewayFirst, true);
    assert.equal(
      (reclaimed.payment.metadata?.refundWorkflow as { requiresManualReview?: boolean } | undefined)?.requiresManualReview,
      true
    );
  });
});
