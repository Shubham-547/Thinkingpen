import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { AnyBulkWriteOperation, Db } from 'mongodb';
import {
  assertReadOnlySqlStatement,
  buildExact45TableCountSql,
  buildProductionBackupRunbook,
  EXPECTED_STAGING_MONGO_DB,
  exportConsistentReadOnlySnapshot,
  FileCheckpointStore,
  FileMigrationLedger,
  getMonitoringParitySummary,
  KNOWN_PROD_PG_DB_ID,
  MONGO_MAX_BSON_BYTES,
  PG_TO_MONGO_MAPPINGS,
  runGatedStagingMigration,
  verifyBackupBundle,
  type MigrationDataset,
  type ReadOnlyPgClientLike,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'scholarpress-engine-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * Pure in-memory fake MongoDB Db for offline migration engine tests.
 * Never opens a socket or touches any real database.
 */
function createInMemoryFakeDb(databaseName = EXPECTED_STAGING_MONGO_DB) {
  const collections = new Map<string, Array<Record<string, unknown>>>();
  const writeOrder: Array<{ collection: string; ids: Array<unknown> }> = [];
  const counters = new Map<string, number>();

  const db = {
    databaseName,
    collection: (name: string) => ({
      bulkWrite: async (ops: AnyBulkWriteOperation<Record<string, unknown>>[]) => {
        const store = collections.get(name) ?? [];
        const batchIds: unknown[] = [];
        for (const op of ops) {
          if ('replaceOne' in op && op.replaceOne) {
            const filterId = (op.replaceOne.filter as Record<string, unknown>).id;
            const replacement = structuredClone(op.replaceOne.replacement as Record<string, unknown>);
            const idx = store.findIndex((d) => d.id === filterId);
            if (idx >= 0) store[idx] = replacement;
            else store.push(replacement);
            batchIds.push(filterId);
          }
        }
        collections.set(name, store);
        writeOrder.push({ collection: name, ids: batchIds });
        return { ok: 1 };
      },
      updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
        if (name === 'counters' && '$max' in update) {
          const id = String(filter._id);
          const next = Number((update.$max as Record<string, unknown>).seq ?? 0);
          counters.set(id, Math.max(counters.get(id) ?? 0, next));
        }
        return { ok: 1 };
      },
      find: () => ({
        toArray: async () => structuredClone(collections.get(name) ?? []),
      }),
    }),
  } as unknown as Db;

  return { db, collections, writeOrder, counters };
}

function buildValid45TableDataset(): MigrationDataset {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  for (const m of PG_TO_MONGO_MAPPINGS) {
    tables[m.pgTable] = [];
  }
  const now = '2026-12-24T00:00:00.000Z';
  tables.users = [
    {
      id: 1,
      username: 'Alice',
      usernameLower: 'alice',
      email: 'alice@example.com',
      publicUid: 'SP-001',
      passwordHash: 'hash_1',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
    {
      id: 2,
      username: 'Bob',
      usernameLower: 'bob',
      email: 'bob@example.com',
      publicUid: 'SP-002',
      passwordHash: 'hash_2',
      createdAt: now,
      updatedAt: now,
      deletedAt: now,
    },
  ];
  tables.user_profiles = [{ id: 1, userId: 1, updatedAt: now }];
  tables.creator_profiles = [{ id: 1, userId: 1, totalSales: 7, approvedAt: now, createdAt: now }];
  tables.categories = [{ id: 1, slug: 'physics', createdAt: now }];
  tables.subjects = [{ id: 1, categoryId: 1, slug: 'optics', createdAt: now }];
  tables.contents = [
    {
      id: 10,
      creatorId: 1,
      categoryId: 1,
      subjectId: 1,
      slug: 'wave-optics-notes',
      price: '149.50',
      avgRating: '4.75',
      viewsCount: 100,
      purchasesCount: 1,
      publishedAt: now,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
  ];
  tables.payments = [
    {
      id: 100,
      userId: 2,
      contentId: 10,
      amount: '149.50',
      refundAmount: '0.00',
      status: 'captured',
      providerOrderId: 'order_100',
      providerPaymentId: 'pay_100',
      createdAt: now,
      updatedAt: now,
      capturedAt: now,
      refundedAt: null,
    },
  ];
  tables.purchases = [
    { id: 200, userId: 2, contentId: 10, paymentId: 100, pricePaid: '149.50', createdAt: now },
  ];
  tables.commission_records = [
    {
      id: 300,
      paymentId: 100,
      creatorId: 1,
      contentId: 10,
      grossAmount: '149.50',
      commissionRate: '10.00',
      platformFee: '14.95',
      creatorShare: '134.55',
      createdAt: now,
    },
  ];
  tables.creator_wallets = [
    {
      id: 400,
      creatorId: 1,
      availableBalance: '134.55',
      totalEarned: '134.55',
      totalWithdrawn: '0.00',
      updatedAt: now,
    },
  ];
  tables.transactions = [
    { id: 500, userId: 1, paymentId: 100, withdrawalId: null, amount: '134.55', metadata: { kind: 'credit' }, createdAt: now },
  ];
  // Intentionally place reply (id=2) BEFORE parent (id=1) to verify parent-before-reply sorting
  tables.comments = [
    { id: 2, userId: 2, contentId: 10, parentId: 1, body: 'reply', createdAt: now, updatedAt: now },
    { id: 1, userId: 1, contentId: 10, parentId: null, body: 'parent', createdAt: now, updatedAt: now },
    { id: 3, userId: 2, contentId: 10, parentId: 2, body: 'nested reply', createdAt: now, updatedAt: now },
  ];
  return { tables };
}

const VALID_STAGING_ENV: NodeJS.ProcessEnv = {
  NODE_ENV: 'staging',
  MONITORING_ENV: 'preview',
  MIGRATION_TARGET_MONGO_URI:
    'mongodb+srv://scholarpress_staging_user:DUMMY_FAKE_PASS_999@cluster.xx1q0mc.mongodb.net/scholarpress_staging?retryWrites=true&w=majority',
  MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
  DB_AUTH_BACKEND: 'postgres',
  DB_FINANCE_BACKEND: 'postgres',
  DB_MONITORING_BACKEND: 'postgres',
};

describe('Production PostgreSQL Read-Only Backup Preparation', () => {
  it('enforces read-only SQL guard and generates 45-table row count SQL and runbook', () => {
    assert.doesNotThrow(() => assertReadOnlySqlStatement('SELECT * FROM "users"'));
    assert.doesNotThrow(() => assertReadOnlySqlStatement('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'));
    for (const forbidden of [
      'INSERT INTO users VALUES (1)',
      'UPDATE users SET email = $1',
      'DELETE FROM users',
      'ALTER TABLE users ADD COLUMN x int',
      'DROP TABLE users',
      'TRUNCATE users',
    ]) {
      assert.throws(() => assertReadOnlySqlStatement(forbidden));
    }

    const sql = buildExact45TableCountSql();
    for (const m of PG_TO_MONGO_MAPPINGS) {
      assert.ok(sql.includes(`"${m.pgTable}"`), `Missing table ${m.pgTable} in row-count SQL`);
    }

    const runbook = buildProductionBackupRunbook();
    assert.match(runbook.commands.customArchiveDump, /pg_dump -Fc/);
    assert.ok(runbook.restoreInstructions.length >= 4);
    assert.ok(runbook.failureRecoveryInstructions.length >= 3);
  });

  it('exports REPEATABLE READ snapshot, manifest, and SHA-256, and verifies tamper detection', async () => {
    const outDir = makeTempDir('scholarpress-backup-');
    const dataset = buildValid45TableDataset();
    const executedSql: string[] = [];

    const mockClient: ReadOnlyPgClientLike = {
      query: async (sqlText: string) => {
        executedSql.push(sqlText);
        if (sqlText.startsWith('SELECT version()')) {
          return { rows: [{ version: 'PostgreSQL 16.4', timezone: 'UTC' }] };
        }
        if (sqlText.includes('pg_sequences')) {
          return { rows: [{ sequencename: 'users_id_seq', last_value: 2 }] };
        }
        const tableMatch = sqlText.match(/FROM "([^"]+)"/);
        if (tableMatch) {
          return { rows: dataset.tables[tableMatch[1]] ?? [] };
        }
        return { rows: [] };
      },
    };

    // Refuses without explicit operator confirmation
    await assert.rejects(() =>
      exportConsistentReadOnlySnapshot({
        client: mockClient,
        outputDir: outDir,
        schemaVersion: 'drizzle-v1',
        operatorConfirmedExportWindow: false,
        readOnlyCredentialConfirmed: true,
      })
    );

    // Refuses Production PG ID without explicit production export flag
    await assert.rejects(() =>
      exportConsistentReadOnlySnapshot({
        client: mockClient,
        outputDir: outDir,
        schemaVersion: 'drizzle-v1',
        operatorConfirmedExportWindow: true,
        readOnlyCredentialConfirmed: true,
        sourcePgUrlForSafetyCheck: `postgres://ro:pw@host/${KNOWN_PROD_PG_DB_ID}`,
      })
    );

    const exported = await exportConsistentReadOnlySnapshot({
      client: mockClient,
      outputDir: outDir,
      fileBaseName: 'test.snapshot.json',
      schemaVersion: 'drizzle-v1',
      operatorConfirmedExportWindow: true,
      readOnlyCredentialConfirmed: true,
    });

    assert.ok(executedSql[0].includes('REPEATABLE READ READ ONLY'));
    assert.equal(exported.verification.status, 'PASS');
    assert.equal(exported.manifest.expectedTableCount, 45);
    assert.equal(exported.manifest.exportedTableCount, 45);
    assert.equal(exported.manifest.readOnlyTransactionUsed, true);
    assert.equal(exported.manifest.redacted, true);

    // Tampering snapshot file fails verification
    fs.appendFileSync(exported.snapshotPath, ' ');
    const tampered = verifyBackupBundle({
      snapshotFilePath: exported.snapshotPath,
      manifestFilePath: exported.manifestPath,
      checksumFilePath: exported.checksumPath,
    });
    assert.equal(tampered.status, 'BLOCKER');
    assert.equal(tampered.checksumVerified, false);
  });
});

describe('Gated Resumable MongoDB Migration Engine (Offline In-Memory Fake Db)', () => {
  it('migrates all 45 tables in dependency order with parent-before-reply comments, exact paise, counters, and 0-paise diff', async () => {
    const fake = createInMemoryFakeDb();
    const dataset = buildValid45TableDataset();

    const result = await runGatedStagingMigration({
      migrationId: 'mig-full-test-1',
      env: VALID_STAGING_ENV,
      targetDb: fake.db,
      sourceDataset: dataset,
      sourceKind: 'verified-snapshot-file',
      snapshotVerified: true,
      explicitStagingMigrationApproval: true,
      batchSize: 2,
    });

    assert.equal(result.status, 'COMPLETED', result.error ?? 'expected COMPLETED');
    assert.equal(result.tablesProcessed, 45);
    assert.equal(result.reconciliation?.overallStatus, 'PASS');
    assert.equal(result.reconciliation?.financialDiffs.grossCapturedPaiseDiff, 0);
    assert.equal(result.reconciliation?.financialDiffs.commissionTotalPaiseDiff, 0);
    assert.equal(result.reconciliation?.financialDiffs.walletAvailableTotalPaiseDiff, 0);
    assert.equal(result.reconciliation?.financialDiffs.creatorSalesCounterMismatchCount, 0);

    // Verify comment parent (1) written before reply (2) and nested reply (3)
    const commentIds = fake.writeOrder
      .filter((w) => w.collection === 'comments')
      .flatMap((w) => w.ids);
    assert.deepEqual(commentIds, [1, 2, 3]);

    // Verify counters seeded >= MAX(id)
    assert.equal(fake.counters.get('users'), 2);
    assert.equal(fake.counters.get('payments'), 100);
    assert.equal(fake.counters.get('transactions'), 500);

    // Verify exact integer paise conversion persisted
    const storedPayments = fake.collections.get('payments') ?? [];
    assert.equal(storedPayments[0].amountPaise, 14950);
    const storedComms = fake.collections.get('commission_records') ?? [];
    assert.equal(storedComms[0].commissionBps, 1000);
    assert.equal(storedComms[0].platformFeePaise, 1495);
    assert.equal(storedComms[0].creatorSharePaise, 13455);
    // Creator totalSales preserved verbatim (7, NOT recomputed from 1 commission record)
    const storedCreators = fake.collections.get('creator_profiles') ?? [];
    assert.equal(storedCreators[0].totalSales, 7);
    // Soft-deleted user preserved
    const storedUsers = fake.collections.get('users') ?? [];
    assert.ok(storedUsers.find((u) => u.id === 2)?.deletedAt instanceof Date);
  });

  it('persists durable checkpoints/ledger, resumes after interruption, skips completed batches, and rejects mixed-source fingerprint', async () => {
    const dir = makeTempDir('scholarpress-resume-');
    const cpFile = path.join(dir, 'checkpoints.json');
    const ledgerFile = path.join(dir, 'ledger.json');
    const fake = createInMemoryFakeDb();
    const dataset = buildValid45TableDataset();

    // First run fails on comments batch 2
    const first = await runGatedStagingMigration({
      migrationId: 'mig-resume-1',
      env: VALID_STAGING_ENV,
      targetDb: fake.db,
      sourceDataset: dataset,
      sourceKind: 'verified-snapshot-file',
      snapshotVerified: true,
      explicitStagingMigrationApproval: true,
      batchSize: 1,
      checkpointStore: new FileCheckpointStore(cpFile),
      ledger: new FileMigrationLedger(ledgerFile),
      simulateFailure: ({ table, batchNumber }) =>
        table === 'comments' && batchNumber === 2
          ? new Error('Simulated network hiccup mongodb+srv://u:SECRET_PW@cluster/db')
          : null,
    });

    assert.equal(first.status, 'FAILED');
    assert.doesNotMatch(first.error ?? '', /SECRET_PW/);
    assert.ok(fs.existsSync(cpFile));
    assert.ok(fs.existsSync(ledgerFile));

    // Resume from durable files — completed batches must be skipped
    const resumed = await runGatedStagingMigration({
      migrationId: 'mig-resume-1',
      env: VALID_STAGING_ENV,
      targetDb: fake.db,
      sourceDataset: dataset,
      sourceKind: 'verified-snapshot-file',
      snapshotVerified: true,
      explicitStagingMigrationApproval: true,
      batchSize: 1,
      checkpointStore: new FileCheckpointStore(cpFile),
      ledger: new FileMigrationLedger(ledgerFile),
    });

    assert.equal(resumed.status, 'COMPLETED', resumed.error ?? 'expected resume COMPLETED');
    assert.ok(resumed.totalBatchesSkippedOnResume > 0);
    assert.equal(resumed.reconciliation?.overallStatus, 'PASS');

    // Mutating source dataset with same migrationId must be rejected by fingerprint lock
    const mutated = buildValid45TableDataset();
    mutated.tables.users.push({
      id: 99,
      username: 'Eve',
      usernameLower: 'eve',
      email: 'eve@example.com',
      publicUid: 'SP-099',
      passwordHash: 'hash_99',
    });
    const conflict = await runGatedStagingMigration({
      migrationId: 'mig-resume-1',
      env: VALID_STAGING_ENV,
      targetDb: fake.db,
      sourceDataset: mutated,
      sourceKind: 'verified-snapshot-file',
      snapshotVerified: true,
      explicitStagingMigrationApproval: true,
      batchSize: 1,
      checkpointStore: new FileCheckpointStore(cpFile),
      ledger: new FileMigrationLedger(ledgerFile),
    });
    assert.equal(conflict.status, 'FAILED');
    assert.match(conflict.error ?? '', /fingerprint/i);
  });

  it('blocks unsafe environments, runtime URI reuse, incomplete snapshots, collisions, invalid finance, orphans, and oversized BSON', async () => {
    const baseDataset = buildValid45TableDataset();
    const fake = createInMemoryFakeDb();

    const failCases: Array<{
      label: string;
      env?: NodeJS.ProcessEnv;
      db?: Db;
      dataset?: MigrationDataset;
      sourceKind?: 'verified-snapshot-file' | 'staging-postgres-ro';
      sourcePgUrl?: string;
      snapshotVerified?: boolean;
      approved?: boolean;
    }> = [
      { label: 'unapproved', approved: false },
      { label: 'unverified snapshot', snapshotVerified: false },
      { label: 'prod NODE_ENV', env: { ...VALID_STAGING_ENV, NODE_ENV: 'production' } },
      { label: 'RENDER=true', env: { ...VALID_STAGING_ENV, RENDER: 'true' } },
      { label: 'non-postgres backend flag', env: { ...VALID_STAGING_ENV, DB_FINANCE_BACKEND: 'mongodb' } },
      { label: 'missing dedicated URI', env: { ...VALID_STAGING_ENV, MIGRATION_TARGET_MONGO_URI: '' } },
      { label: 'placeholder URI', env: { ...VALID_STAGING_ENV, MIGRATION_TARGET_MONGO_URI: 'mongodb+srv://u:<PW>@c/scholarpress_staging' } },
      { label: 'runtime MONGODB_URI reuse', env: { ...VALID_STAGING_ENV, MONGODB_URI: VALID_STAGING_ENV.MIGRATION_TARGET_MONGO_URI } },
      { label: 'wrong target DB env', env: { ...VALID_STAGING_ENV, MIGRATION_TARGET_MONGO_DB: 'scholarpress_prod' } },
      { label: 'wrong connected DB handle', db: createInMemoryFakeDb('scholarpress_prod').db },
      {
        label: 'prod PG source URL',
        sourceKind: 'staging-postgres-ro',
        sourcePgUrl: `postgres://ro:pw@h/${KNOWN_PROD_PG_DB_ID}`,
      },
      {
        label: 'runtime DATABASE_URL reuse',
        sourceKind: 'staging-postgres-ro',
        env: { ...VALID_STAGING_ENV, DATABASE_URL: 'postgres://u:pw@stg/db', MIGRATION_SOURCE_PG_URL: 'postgres://u:pw@stg/db' },
      },
      {
        label: 'missing table',
        dataset: (() => {
          const d = buildValid45TableDataset();
          delete d.tables.notifications;
          return d;
        })(),
      },
      {
        label: 'unexpected table',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.unknown_table = [{ id: 1 }];
          return d;
        })(),
      },
      {
        label: 'duplicate primary id',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.categories.push({ id: 1, slug: 'chemistry' });
          return d;
        })(),
      },
      {
        label: 'unique key collision',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.categories.push({ id: 2, slug: 'PHYSICS' });
          return d;
        })(),
      },
      {
        label: 'orphan FK',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.user_profiles.push({ id: 2, userId: 9999 });
          return d;
        })(),
      },
      {
        label: 'comment cycle',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.comments = [
            { id: 1, userId: 1, contentId: 10, parentId: 2, body: 'a' },
            { id: 2, userId: 2, contentId: 10, parentId: 1, body: 'b' },
          ];
          return d;
        })(),
      },
      {
        label: 'invalid empty financial string',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.payments[0].amount = '';
          return d;
        })(),
      },
      {
        label: 'oversized BSON document',
        dataset: (() => {
          const d = buildValid45TableDataset();
          d.tables.contact_messages = [{ id: 1, message: 'x'.repeat(MONGO_MAX_BSON_BYTES) }];
          return d;
        })(),
      },
    ];

    for (const tc of failCases) {
      const res = await runGatedStagingMigration({
        migrationId: `mig-fail-${tc.label.replace(/\s+/g, '-')}`,
        env: tc.env ?? VALID_STAGING_ENV,
        targetDb: tc.db ?? fake.db,
        sourceDataset: tc.dataset ?? baseDataset,
        sourceKind: tc.sourceKind ?? 'verified-snapshot-file',
        sourcePgUrl: tc.sourcePgUrl,
        snapshotVerified: tc.snapshotVerified ?? true,
        explicitStagingMigrationApproval: tc.approved ?? true,
      });
      assert.equal(res.status, 'FAILED', `Expected failure for case: ${tc.label}`);
      assert.doesNotMatch(JSON.stringify(res), /DUMMY_FAKE_PASS_999/, `Credential leak in case: ${tc.label}`);
    }
  });
});

describe('Monitoring Parity Plan (All 12 Remaining PG-Only Endpoints)', () => {
  it('covers all 12 PG-only endpoints matching src/routes/monitoring.ts', () => {
    const summary = getMonitoringParitySummary();
    assert.equal(summary.totalAdminEndpoints, 14);
    assert.equal(summary.mongoReadyCount, 2);
    assert.equal(summary.pgOnlyCount, 12);

    const routeSource = fs.readFileSync(path.resolve(process.cwd(), 'src/routes/monitoring.ts'), 'utf8');
    const seen = new Set<string>();
    for (const ep of summary.endpoints) {
      const key = `${ep.method} ${ep.path}`;
      assert.ok(!seen.has(key), `Duplicate monitoring spec: ${key}`);
      seen.add(key);
      assert.ok(ep.mongoCollections.length > 0);
      assert.ok(ep.requiredTests.length > 0);
      const localPath = ep.path.replace('/api/admin/monitoring', '');
      assert.ok(routeSource.includes(`'${localPath}'`), `Route ${localPath} missing from src/routes/monitoring.ts`);
    }
  });
});
