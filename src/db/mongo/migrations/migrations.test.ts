import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildBatchIdempotencyKey,
  buildExecutionOrder,
  computeExpectedCounterFloor,
  computeResumePlan,
  createBatchCheckpoint,
  decimalToBpsExact,
  decimalToHundredthsExact,
  decimalToPaiseExact,
  executeLiveMigrationDisabled,
  generateMigrationReport,
  INFRASTRUCTURE_ONLY_COLLECTIONS,
  InMemoryCheckpointStore,
  InMemoryMigrationLedger,
  MAPPING_BY_PG_TABLE,
  MigrationLedgerConflictError,
  MigrationSafetyError,
  normalizeSqlDate,
  normalizeTimestampUtc,
  orderCommentsParentsBeforeReplies,
  PG_TO_MONGO_MAPPINGS,
  reconcileMigrationDatasets,
  redactMigrationText,
  runOfflineDryRun,
  transformRowForCollection,
  validateJsonbForBson,
  validateMappingRegistry,
  validateMigrationEnvironment,
  validatePositiveIntId,
} from './index.ts';
import type { MigrationDataset } from './types.ts';

function buildValidSyntheticDataset(): MigrationDataset {
  return {
    tables: {
      users: [
        {
          id: 1,
          username: 'AliceCreator',
          usernameLower: 'alicecreator',
          email: 'ALICE@EXAMPLE.COM',
          publicUid: 'UID-1',
          passwordHash: 'hash_alice',
          createdAt: '2026-01-01T10:00:00.000Z',
          deletedAt: null,
        },
        {
          id: 2,
          username: 'BobReader',
          usernameLower: 'bobreader',
          email: 'bob@example.com',
          publicUid: 'UID-2',
          passwordHash: 'hash_bob',
          createdAt: '2026-01-02T10:00:00.000Z',
          deletedAt: '2026-02-01T00:00:00.000Z',
        },
      ],
      creator_profiles: [{ id: 1, userId: 1, totalSales: 1 }],
      categories: [{ id: 10, slug: 'Physics' }],
      subjects: [{ id: 20, categoryId: 10, slug: 'Quantum' }],
      contents: [
        {
          id: 100,
          creatorId: 1,
          categoryId: 10,
          subjectId: 20,
          slug: 'quantum-notes',
          price: '199.99',
          avgRating: '4.75',
          viewsCount: 42,
          purchasesCount: 1,
          deletedAt: null,
        },
      ],
      payments: [
        {
          id: 500,
          userId: 2,
          contentId: 100,
          providerOrderId: 'order_500',
          providerPaymentId: 'pay_500',
          status: 'captured',
          amount: '199.99',
          amountPaise: 19999,
          createdAt: '2026-01-03T12:00:00.000Z',
        },
      ],
      purchases: [
        {
          id: 600,
          userId: 2,
          contentId: 100,
          paymentId: 500,
          pricePaid: '199.99',
          createdAt: '2026-01-03T12:00:01.000Z',
        },
      ],
      commission_records: [
        {
          id: 700,
          paymentId: 500,
          creatorId: 1,
          contentId: 100,
          grossAmount: '199.99',
          commissionRate: '10.50',
          platformFee: '20.99',
          creatorShare: '179.00',
        },
      ],
      creator_wallets: [
        {
          id: 800,
          creatorId: 1,
          availableBalance: '179.00',
          totalEarned: '179.00',
          totalWithdrawn: '0.00',
        },
      ],
      comments: [
        { id: 902, userId: 2, contentId: 100, parentId: 901, body: 'Reply' },
        { id: 901, userId: 1, contentId: 100, parentId: null, body: 'Root comment' },
      ],
      user_daily_visits: [
        { id: 1000, userId: 2, visitDate: '2026-01-03', pageViews: 5, totalSeconds: 120 },
      ],
    },
  };
}

describe('Phase 5B — Mapping Registry & Dependency Order', () => {
  it('1. covers all 45 PG tables -> 45 domain collections + 2 infrastructure-only = 47 total', () => {
    const check = validateMappingRegistry();
    assert.equal(check.ok, true);
    assert.equal(check.mappedDomainTables, 45);
    assert.deepEqual(check.infrastructureOnlyCollections, ['counters', 'signup_locks']);
    assert.equal(check.totalRegisteredCollections, 47);
    assert.equal(check.missingMappings.length, 0);
    assert.equal(check.duplicatePgTables.length, 0);
    assert.equal(check.duplicateMongoCollections.length, 0);
  });

  it('2. detects unknown tables and unknown collections during dry-run', () => {
    const res = runOfflineDryRun({
      dataset: { tables: { legacy_mystery_table: [{ id: 1 }] } },
      knownMongoCollections: [...PG_TO_MONGO_MAPPINGS.map((m) => m.mongoCollection), ...INFRASTRUCTURE_ONLY_COLLECTIONS, 'mystery_col'],
    });
    assert.equal(res.overallStatus, 'BLOCKER');
    assert.deepEqual(res.unknownTables, ['legacy_mystery_table']);
    assert.deepEqual(res.unknownCollections, ['mystery_col']);
  });

  it('3. builds valid topological execution order covering all 45 tables (parents before children)', () => {
    const order = buildExecutionOrder();
    assert.equal(order.length, 45);
    assert.ok(order.indexOf('users') < order.indexOf('creator_profiles'));
    assert.ok(order.indexOf('categories') < order.indexOf('subjects'));
    assert.ok(order.indexOf('contents') < order.indexOf('payments'));
    assert.ok(order.indexOf('payments') < order.indexOf('purchases'));
    assert.ok(order.indexOf('payments') < order.indexOf('commission_records'));
    assert.ok(order.indexOf('creator_wallets') < order.indexOf('withdrawals'));
    assert.ok(order.indexOf('withdrawals') < order.indexOf('transactions'));
  });
});

describe('Phase 5B — Exact Transformation Engine', () => {
  it('4. preserves integer IDs and FKs and rejects invalid/non-safe integers', () => {
    assert.deepEqual(validatePositiveIntId(42), { ok: true, value: 42 });
    assert.deepEqual(validatePositiveIntId('77'), { ok: true, value: 77 });
    assert.equal(validatePositiveIntId(0).ok, false);
    assert.equal(validatePositiveIntId(-3).ok, false);
    assert.equal(validatePositiveIntId(12.5).ok, false);
    assert.equal(validatePositiveIntId(Number.MAX_SAFE_INTEGER + 1).ok, false);
    assert.equal(validatePositiveIntId(2_200_000_000, { checkInt32: true }).ok, false);
  });

  it('5. converts decimal INR strings to exact integer paise without parseFloat rounding', () => {
    assert.deepEqual(decimalToPaiseExact('199.99'), { ok: true, value: 19999 });
    assert.deepEqual(decimalToPaiseExact('19.99'), { ok: true, value: 1999 });
    assert.deepEqual(decimalToPaiseExact('0.10'), { ok: true, value: 10 });
    assert.deepEqual(decimalToPaiseExact('100'), { ok: true, value: 10000 });
    assert.deepEqual(decimalToPaiseExact('10.5000'), { ok: true, value: 1050 });
    assert.equal(decimalToPaiseExact('10.555').ok, false);
    assert.equal(decimalToPaiseExact('-5.00').ok, false);
    assert.equal(decimalToPaiseExact('').ok, false);
    assert.equal(decimalToPaiseExact('abc').ok, false);
    assert.equal(decimalToPaiseExact(null).ok, false);
  });

  it('6. converts commission rates to exact basis points and ratings to hundredths', () => {
    assert.deepEqual(decimalToBpsExact('10.50'), { ok: true, value: 1050 });
    assert.deepEqual(decimalToBpsExact('100.00'), { ok: true, value: 10000 });
    assert.equal(decimalToBpsExact('101.00').ok, false);
    assert.deepEqual(decimalToHundredthsExact('4.75'), { ok: true, value: 475 });
    assert.equal(decimalToHundredthsExact('5.50').ok, false);
  });

  it('7. preserves UTC timestamps and YYYY-MM-DD SQL dates accurately', () => {
    const ts = normalizeTimestampUtc('2026-01-03T18:30:00.000Z');
    assert.equal(ts.ok, true);
    if (ts.ok) assert.equal(ts.value?.toISOString(), '2026-01-03T18:30:00.000Z');
    assert.equal(normalizeTimestampUtc('not-a-date').ok, false);

    assert.deepEqual(normalizeSqlDate('2026-01-03'), { ok: true, value: '2026-01-03' });
    assert.deepEqual(normalizeSqlDate('2026-01-03T23:59:59.000Z'), { ok: true, value: '2026-01-03' });
    assert.equal(normalizeSqlDate('2026-02-30').ok, false);
    assert.equal(normalizeSqlDate('03/01/2026').ok, false);
  });

  it('8. validates JSONB structures for safe BSON storage (rejects $ and . keys)', () => {
    assert.equal(validateJsonbForBson({ ok: true, nested: [1, 'two', null] }).ok, true);
    assert.equal(validateJsonbForBson({ $where: '1==1' }).ok, false);
    assert.equal(validateJsonbForBson({ 'a.b': 1 }).ok, false);
    assert.equal(validateJsonbForBson({ bad: Number.POSITIVE_INFINITY }).ok, false);
  });

  it('9. refuses silent coercion of empty/null/missing sensitive finance fields', () => {
    const paymentsMap = MAPPING_BY_PG_TABLE.get('payments')!;
    const emptyMoney = transformRowForCollection(paymentsMap, {
      id: 1,
      userId: 1,
      contentId: 1,
      amount: '',
    });
    assert.equal(emptyMoney.ok, false);
    assert.ok(emptyMoney.issues.some((i) => i.code === 'EMPTY_MONEY_STRING'));

    const missingSensitive = transformRowForCollection(paymentsMap, {
      id: 2,
      userId: 1,
      contentId: 1,
      amount: '50.00',
      providerPaymentId: undefined,
    });
    assert.equal(missingSensitive.ok, true);
    assert.ok(missingSensitive.issues.some((i) => i.code === 'MISSING_SENSITIVE_FIELD'));
  });
});

describe('Phase 5B — Dry-Run Validation, Ordering & Counter Floors', () => {
  it('10. reports SOURCE DATA NOT AVAILABLE when no source dataset is supplied', () => {
    const res = runOfflineDryRun({ dataset: null });
    assert.equal(res.writesPerformed, false);
    assert.equal(res.sourceAvailable, false);
    assert.equal(res.overallStatus, 'SOURCE DATA NOT AVAILABLE');
    assert.equal(res.mappingCount, 45);
  });

  it('11. succeeds cleanly with zero writes on valid synthetic dataset', () => {
    const res = runOfflineDryRun({ dataset: buildValidSyntheticDataset(), batchSize: 2 });
    assert.equal(res.writesPerformed, false);
    assert.equal(res.sourceAvailable, true);
    assert.equal(res.overallStatus, 'PASS');
    assert.equal(res.totalInvalidRows, 0);
    assert.equal(res.financialSummary.grossCapturedPaise, 19999);
    assert.equal(res.financialSummary.platformFeeTotalPaise, 2099);
    assert.equal(res.financialSummary.creatorShareTotalPaise, 17900);
    assert.equal(res.financialSummary.discrepancies.length, 0);
    assert.equal(res.counterPlan.users, 2);
    assert.equal(res.counterPlan.payments, 500);
    assert.equal(res.counterPlan.user_daily_visits, 1000);
  });

  it('12. detects duplicate primary IDs', () => {
    const ds = buildValidSyntheticDataset();
    ds.tables.categories.push({ id: 10, slug: 'Chemistry' });
    const res = runOfflineDryRun({ dataset: ds });
    assert.equal(res.overallStatus, 'BLOCKER');
    const cat = res.tableSummaries.find((t) => t.pgTable === 'categories')!;
    assert.equal(cat.duplicateIdCount, 1);
  });

  it('13. detects unique key conflicts including case-insensitive usernames and empty providerPaymentId', () => {
    const ds = buildValidSyntheticDataset();
    ds.tables.users.push({ id: 3, username: 'alicecreator', email: 'other@example.com', publicUid: 'UID-3' });
    ds.tables.payments.push({ id: 501, userId: 2, contentId: 100, providerPaymentId: '', status: 'pending', amount: '10.00' });
    const res = runOfflineDryRun({ dataset: ds });
    assert.equal(res.overallStatus, 'BLOCKER');
    assert.ok(res.tableSummaries.find((t) => t.pgTable === 'users')!.uniqueConflictCount > 0);
    assert.ok(res.tableSummaries.find((t) => t.pgTable === 'payments')!.uniqueConflictCount > 0);
  });

  it('14. detects foreign key orphans', () => {
    const ds = buildValidSyntheticDataset();
    ds.tables.purchases.push({ id: 601, userId: 9999, contentId: 100, paymentId: 500, pricePaid: '199.99' });
    const res = runOfflineDryRun({ dataset: ds });
    assert.equal(res.overallStatus, 'BLOCKER');
    assert.ok(res.tableSummaries.find((t) => t.pgTable === 'purchases')!.orphanFkCount >= 1);
  });

  it('15. orders self-referential comments parents before replies and flags orphan replies', () => {
    const result = orderCommentsParentsBeforeReplies([
      { id: 3, parentId: 2, body: 'grandchild' },
      { id: 2, parentId: 1, body: 'child' },
      { id: 1, parentId: null, body: 'root' },
      { id: 4, parentId: 999, body: 'orphan' },
    ]);
    const ids = result.ordered.map((r) => r.id);
    assert.ok(ids.indexOf(1) < ids.indexOf(2));
    assert.ok(ids.indexOf(2) < ids.indexOf(3));
    assert.deepEqual(result.orphanReplyIds, [4]);
  });

  it('16. computes expected counter floor MAX(id) accurately', () => {
    assert.equal(computeExpectedCounterFloor([]), 0);
    assert.equal(computeExpectedCounterFloor([{ id: 5 }, { id: 19 }, { id: 2 }]), 19);
  });
});

describe('Phase 5B — Checkpoints, Resume, Ledger & Idempotency', () => {
  it('17. creates deterministic checkpoints and stores redacted errors only', () => {
    const cp = createBatchCheckpoint({
      migrationId: 'mig-1',
      sourceTable: 'users',
      destinationCollection: 'users',
      batchNumber: 2,
      startKey: 501,
      endKey: 1000,
      processedCount: 500,
      successCount: 499,
      failureCount: 1,
      status: 'failed',
      error: new Error('failed connecting to mongodb+srv://admin:topsecret@cluster.example.net/prod'),
    });
    assert.equal(cp.checkpoint, 'users:b2:k1000');
    assert.doesNotMatch(String(cp.redactedErrorSummary), /topsecret/);
  });

  it('18. computes deterministic resume plan across completed and failed batches', () => {
    const store = new InMemoryCheckpointStore();
    store.save(createBatchCheckpoint({ migrationId: 'm1', sourceTable: 'users', destinationCollection: 'users', batchNumber: 1, startKey: 1, endKey: 100, processedCount: 100, successCount: 100, failureCount: 0, status: 'completed' }));
    store.save(createBatchCheckpoint({ migrationId: 'm1', sourceTable: 'users', destinationCollection: 'users', batchNumber: 2, startKey: 101, endKey: 200, processedCount: 100, successCount: 100, failureCount: 0, status: 'completed' }));
    store.save(createBatchCheckpoint({ migrationId: 'm1', sourceTable: 'users', destinationCollection: 'users', batchNumber: 3, startKey: 201, endKey: 300, processedCount: 50, successCount: 49, failureCount: 1, status: 'failed' }));

    const plan = computeResumePlan('m1', 'users', store.list('m1', 'users'));
    assert.deepEqual(plan.completedBatches, [1, 2]);
    assert.equal(plan.resumeAfterBatch, 2);
    assert.equal(plan.resumeAfterKey, 200);
    assert.deepEqual(plan.failedBatchesToRetry, [3]);
  });

  it('19. enforces ledger idempotency and rejects conflicting run fingerprints', () => {
    const ledger = new InMemoryMigrationLedger();
    const key = buildBatchIdempotencyKey('m1', 'payments', 1);
    const first = ledger.recordBatch({
      migrationId: 'm1',
      runFingerprint: 'fp-aaa',
      sourceTable: 'payments',
      destinationCollection: 'payments',
      batchNumber: 1,
      idempotencyKey: key,
      status: 'completed',
      recordCount: 50,
      summary: 'batch ok',
    });
    assert.equal(first.recorded, true);
    assert.equal(first.duplicateSkipped, false);

    const dup = ledger.recordBatch({
      migrationId: 'm1',
      runFingerprint: 'fp-aaa',
      sourceTable: 'payments',
      destinationCollection: 'payments',
      batchNumber: 1,
      idempotencyKey: key,
      status: 'completed',
      recordCount: 50,
      summary: 'retry ok',
    });
    assert.equal(dup.recorded, false);
    assert.equal(dup.duplicateSkipped, true);

    assert.throws(
      () =>
        ledger.recordBatch({
          migrationId: 'm1',
          runFingerprint: 'fp-DIFFERENT',
          sourceTable: 'payments',
          destinationCollection: 'payments',
          batchNumber: 2,
          idempotencyKey: buildBatchIdempotencyKey('m1', 'payments', 2),
          status: 'completed',
          recordCount: 10,
          summary: 'bad mix',
        }),
      MigrationLedgerConflictError
    );
  });
});

describe('Phase 5B — Safety Gate, Reconciliation & Reporting', () => {
  it('20. refuses Production NODE_ENV, MONITORING_ENV, RENDER, prod PG ID, SRV Atlas URI, and prod DB name', () => {
    assert.equal(validateMigrationEnvironment({ env: { NODE_ENV: 'production' } }).allowed, false);
    assert.equal(validateMigrationEnvironment({ env: { MONITORING_ENV: 'production' } }).allowed, false);
    assert.equal(validateMigrationEnvironment({ env: { RENDER: 'true' } }).allowed, false);
    assert.equal(
      validateMigrationEnvironment({
        env: {},
        sourcePgUrl: 'postgres://u:p@host/dpg-dbuogom7bikc73aipjkg',
      }).allowed,
      false
    );
    assert.equal(
      validateMigrationEnvironment({
        env: {},
        targetMongoUri: 'mongodb+srv://cluster.example.net/staging',
      }).allowed,
      false
    );
    assert.equal(
      validateMigrationEnvironment({
        env: {},
        targetMongoDbName: 'scholarpress_prod',
      }).allowed,
      false
    );
    assert.equal(
      validateMigrationEnvironment({ env: { NODE_ENV: 'development' }, targetMode: 'dry-run' }).allowed,
      true
    );
  });

  it('21. hard-blocks live writes in Phase 5B even in development mode', async () => {
    await assert.rejects(
      () => executeLiveMigrationDisabled({ env: { NODE_ENV: 'development' } }),
      MigrationSafetyError
    );
  });

  it('22. reconciles source vs destination counts, soft-deletes, financial totals, entitlements, and creator totalSales', () => {
    const source = buildValidSyntheticDataset();
    const matchingDest = buildValidSyntheticDataset();
    // Normalize amounts to paise on destination side
    matchingDest.tables.payments = matchingDest.tables.payments.map((p) => ({ ...p, amountPaise: 19999 }));
    matchingDest.tables.commission_records = matchingDest.tables.commission_records.map((c) => ({ ...c, grossAmountPaise: 19999 }));
    matchingDest.tables.creator_wallets = matchingDest.tables.creator_wallets.map((w) => ({
      ...w,
      availableBalancePaise: 17900,
      totalEarnedPaise: 17900,
      totalWithdrawnPaise: 0,
    }));

    const okReport = reconcileMigrationDatasets(source, matchingDest);
    assert.equal(okReport.overallStatus, 'PASS');
    assert.equal(okReport.financialDiffs.grossCapturedPaiseDiff, 0);
    assert.equal(okReport.financialDiffs.purchaseEntitlementMismatchCount, 0);
    assert.equal(okReport.financialDiffs.creatorSalesCounterMismatchCount, 0);

    // Introduce 1-paise discrepancy, creator totalSales drift, and soft-delete mismatch
    const badDest = structuredClone(matchingDest);
    badDest.tables.payments[0].amountPaise = 19998;
    badDest.tables.creator_profiles[0].totalSales = 2;
    badDest.tables.users[1].deletedAt = null;

    const badReport = reconcileMigrationDatasets(source, badDest);
    assert.equal(badReport.overallStatus, 'BLOCKER');
    assert.equal(badReport.financialDiffs.grossCapturedPaiseDiff, -1);
    assert.equal(badReport.financialDiffs.creatorSalesCounterMismatchCount, 1);
    assert.equal(badReport.tables.find((t) => t.pgTable === 'users')!.softDeletedMismatchCount, 1);
  });

  it('23. generates redacted structured migration report with zero writes and no secrets', () => {
    const dryRun = runOfflineDryRun({ migrationId: 'rep-1', dataset: buildValidSyntheticDataset() });
    dryRun.unresolvedIssues.push('sample error postgres://admin:verysecret@host/db');
    const report = generateMigrationReport(dryRun);
    assert.equal(report.writesPerformed, false);
    assert.equal(report.redacted, true);
    assert.equal(report.mappingCoverage.mappedDomainTables, 45);
    assert.equal(report.mappingCoverage.totalRegisteredCollections, 47);
    assert.doesNotMatch(JSON.stringify(report), /verysecret/);
    assert.doesNotMatch(redactMigrationText('token=abc12345'), /abc12345/);
  });
});
