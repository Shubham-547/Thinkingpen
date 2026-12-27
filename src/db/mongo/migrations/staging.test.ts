import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { Db, MongoClient } from 'mongodb';
import {
  analyzeStagingCapacity,
  assertMigrationAllowed,
  buildBackupAndRollbackPlan,
  EXPECTED_STAGING_MONGO_DB,
  inspectMongoStagingReadOnly,
  KNOWN_PROD_PG_DB_ID,
  loadStagingEnvFileIfPresent,
  MigrationSafetyError,
  MONGO_MAX_BSON_BYTES,
  MONGO_WARN_BSON_BYTES,
  PG_TO_MONGO_MAPPINGS,
  redactMigrationText,
  runOfflineDryRun,
  validateMigrationEnvironment,
  validateSourceSnapshotFile,
  validateStagingIsolation,
  validateStagingMongoTargetConnection,
} from './index.ts';

const tempFiles: string[] = [];

function createTempFile(name: string, content: string | Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scholarpress-5c-'));
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  tempFiles.push(dir);
  return filePath;
}

afterEach(() => {
  while (tempFiles.length > 0) {
    const dir = tempFiles.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function buildFull45TableSnapshot(overrides?: {
  metadata?: Record<string, unknown>;
  omitTable?: string;
  extraTable?: string;
  userEmail?: string;
}) {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  for (const m of PG_TO_MONGO_MAPPINGS) {
    if (m.pgTable === overrides?.omitTable) continue;
    tables[m.pgTable] = [];
  }
  tables.users = [
    {
      id: 1,
      username: 'Alice',
      usernameLower: 'alice',
      email: overrides?.userEmail ?? 'private.alice@example.com',
      publicUid: 'UID-100',
      passwordHash: 'hashed_pw',
    },
  ];
  if (overrides?.omitTable !== 'payments') {
    tables.payments = [
      {
        id: 10,
        userId: 1,
        contentId: 1,
        amount: '199.99',
        amountPaise: 19999,
        status: 'captured',
        providerPaymentId: 'pay_abc',
      },
    ];
  }
  if (overrides?.extraTable) {
    tables[overrides.extraTable] = [{ id: 1 }];
  }
  return {
    metadata: overrides?.metadata ?? {
      postgresVersion: '16.4',
      schemaVersion: 'drizzle-v1',
      timezone: 'UTC',
      exportedAt: '2026-12-24T00:00:00.000Z',
      exportComplete: true,
      isSanitizedOrSynthetic: true,
    },
    tables,
  };
}

describe('Phase 5C — Staging Isolation & Production Protection', () => {
  it('passes only when dedicated isolated staging vars are configured and distinct from runtime/prod', () => {
    const result = validateStagingIsolation({
      env: {
        NODE_ENV: 'staging',
        MONITORING_ENV: 'preview',
        MIGRATION_SOURCE_PG_URL: 'postgres://ro_user:pw@staging-pg.internal:5432/scholarpress_staging_ro',
        MIGRATION_TARGET_MONGO_URI: 'mongodb://stg_user:pw@staging-mongo.internal:27017/scholarpress_staging',
        MIGRATION_TARGET_MONGO_DB: 'scholarpress_staging',
        DATABASE_URL: 'postgres://app_user:pw@app-pg.internal:5432/scholarpress_app',
        MONGODB_URI: 'mongodb://app_user:pw@app-mongo.internal:27017/scholarpress_app',
        MONGODB_DB_NAME: 'scholarpress_app',
      },
      knownProdPgUrl: 'postgres://prod_user:pw@prod-pg.example.com:5432/scholarpress_main',
      knownProdMongoUri: 'mongodb+srv://prod-cluster.example.net/scholarpress_prod',
      knownProdMongoDbName: 'scholarpress_prod',
    });
    assert.equal(result.isolated, true);
    assert.equal(result.status, 'PASS');
  });

  it('refuses runtime credential reuse, matching prod hosts, prod DB names, Render prod, and non-pg flags', () => {
    const reused = validateStagingIsolation({
      env: {
        NODE_ENV: 'staging',
        MIGRATION_SOURCE_PG_URL: 'postgres://u:p@same-host:5432/scholarpress_staging',
        DATABASE_URL: 'postgres://u:p@same-host:5432/scholarpress_staging',
        MIGRATION_TARGET_MONGO_URI: 'mongodb://u:p@mongo-a:27017/scholarpress_staging',
        MIGRATION_TARGET_MONGO_DB: 'scholarpress_staging',
      },
    });
    assert.equal(reused.isolated, false);
    assert.equal(reused.checks.distinctFromAppRuntimeUrls, false);

    const sameProdHost = validateStagingIsolation({
      env: {
        NODE_ENV: 'staging',
        MIGRATION_SOURCE_PG_URL: 'postgres://u:p@prod-db.example.com:5432/scholarpress_staging',
        MIGRATION_TARGET_MONGO_URI: 'mongodb://u:p@mongo-a:27017/scholarpress_staging',
        MIGRATION_TARGET_MONGO_DB: 'scholarpress_staging',
      },
      knownProdPgUrl: 'postgres://p:p@prod-db.example.com:5432/prod_db',
    });
    assert.equal(sameProdHost.isolated, false);

    const prodFlag = validateStagingIsolation({
      env: {
        NODE_ENV: 'production',
        RENDER: 'true',
        MONITORING_ENV: 'production',
        DB_FINANCE_BACKEND: 'mongodb',
        MIGRATION_SOURCE_PG_URL: 'postgres://u:p@h/dpg-dbuogom7bikc73aipjkg',
        MIGRATION_TARGET_MONGO_URI: 'mongodb://u:p@h/scholarpress_live',
        MIGRATION_TARGET_MONGO_DB: 'scholarpress_live',
      },
    });
    assert.equal(prodFlag.isolated, false);
    assert.equal(prodFlag.checks.noProductionNodeEnv, false);
    assert.equal(prodFlag.checks.noRenderProductionFlag, false);
    assert.equal(prodFlag.checks.noKnownProdPgId, false);
    assert.equal(prodFlag.checks.noProdOrLiveDbName, false);
    assert.equal(prodFlag.checks.allAppBackendsDefaultPostgres, false);
  });

  it('blocks when dedicated migration vars are missing or still placeholders', () => {
    const res = validateStagingIsolation({
      env: {
        NODE_ENV: 'staging',
        MIGRATION_SOURCE_PG_URL: 'STAGING_POSTGRES_READ_ONLY_URL',
        MIGRATION_TARGET_MONGO_URI: 'STAGING_MONGODB_URI',
        MIGRATION_TARGET_MONGO_DB: 'scholarpress_staging',
      },
    });
    assert.equal(res.isolated, false);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.checks.dedicatedSourcePgConfigured, false);
    assert.equal(res.checks.dedicatedTargetMongoConfigured, false);
  });
});

describe('Phase 5C — Source Snapshot Validation & Aggregate Volume Inventory', () => {
  it('returns SOURCE_DATA_NOT_AVAILABLE when no snapshot path is provided', () => {
    const report = validateSourceSnapshotFile({ filePath: null });
    assert.equal(report.available, false);
    assert.equal(report.status, 'SOURCE_DATA_NOT_AVAILABLE');
    assert.equal(report.piiExposed, false);
  });

  it('validates complete 45-table JSON snapshot, verifies SHA-256, and exposes zero PII', () => {
    const snap = buildFull45TableSnapshot({ userEmail: 'ultra.secret.user@example.com' });
    const raw = JSON.stringify(snap);
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    const fp = createTempFile('valid.json', raw);

    const report = validateSourceSnapshotFile({ filePath: fp, expectedSha256: sha });
    assert.equal(report.available, true);
    assert.equal(report.status, 'PASS');
    assert.equal(report.checksumMatched, true);
    assert.equal(report.presentTableCount, 45);
    assert.equal(report.missingTables.length, 0);
    assert.equal(report.totalRowCount, 2);
    assert.equal(report.zeroRowTables.length, 43);
    assert.equal(report.piiExposed, false);
    const { dataset: _omit, ...safe } = report;
    assert.doesNotMatch(JSON.stringify(safe), /ultra\.secret\.user@example\.com/);
    assert.doesNotMatch(JSON.stringify(safe), /hashed_pw/);
  });

  it('blocks on checksum mismatch, corrupt file, missing table, and unexpected table', () => {
    const snap = buildFull45TableSnapshot({ omitTable: 'payments', extraTable: 'unknown_tbl' });
    const fp = createTempFile('bad.json', JSON.stringify(snap));
    const badCheck = validateSourceSnapshotFile({ filePath: fp, expectedSha256: 'deadbeef' });
    assert.equal(badCheck.status, 'BLOCKER');
    assert.equal(badCheck.checksumMatched, false);
    assert.ok(badCheck.missingTables.includes('payments'));
    assert.ok(badCheck.unexpectedTables.includes('unknown_tbl'));

    const corruptFp = createTempFile('corrupt.bin', 'not-json-not-pgdmp');
    const corrupt = validateSourceSnapshotFile({ filePath: corruptFp });
    assert.equal(corrupt.status, 'BLOCKER');
    assert.equal(corrupt.format, 'unsupported');
  });

  it('detects pg_dump -Fc PGDMP header and reports archive limitations safely', () => {
    const header = Buffer.concat([Buffer.from('PGDMP', 'ascii'), Buffer.from([1, 14, 0, 0, 0])]);
    const fp = createTempFile('export.dump', header);
    const report = validateSourceSnapshotFile({ filePath: fp });
    assert.equal(report.format, 'pg-custom-dump');
    assert.equal(report.available, true);
    assert.equal(report.status, 'WARNING');
    assert.equal(report.schemaInspectionSupported, false);
    assert.ok(report.limitations.some((l) => l.includes('pg_restore')));
  });
});

describe('Phase 5C — Read-Only Mongo Compatibility, Capacity, No-Write Guarantees & Rollback', () => {
  it('runs strictly read-only MongoDB metadata checks and marks write transactions NOT TESTED', async () => {
    const commands: string[] = [];
    const mockDb = {
      databaseName: 'scholarpress_staging',
      command: async (cmd: Record<string, unknown>) => {
        const key = Object.keys(cmd)[0];
        commands.push(key);
        if (key === 'ping') return { ok: 1 };
        if (key === 'buildInfo') return { version: '7.0.14' };
        if (key === 'hello') return { setName: 'atlas-staging-rs0', logicalSessionTimeoutMinutes: 30 };
        return { ok: 1 };
      },
      listCollections: () => ({
        toArray: async () => [{ name: 'users' }, { name: 'payments' }],
      }),
    } as unknown as Db;

    const compat = await inspectMongoStagingReadOnly({ db: mockDb });
    assert.equal(compat.status, 'PASS');
    assert.equal(compat.readOnlyGuaranteed, true);
    assert.equal(compat.writesPerformed, false);
    assert.equal(compat.totalCollectionsRegistered, 47);
    assert.equal(compat.mappedDomainCollections, 45);
    assert.equal(compat.validatorCount, 32);
    assert.equal(compat.totalIndexes, 163);
    assert.equal(compat.serverVersion, '7.0.14');
    assert.equal(compat.topology, 'replica-set:atlas-staging-rs0');
    assert.equal(compat.transactionCapability, 'READ_ONLY_METADATA_CHECKED');
    assert.equal(compat.writeTransactionTestStatus, 'NOT TESTED');
    assert.deepEqual(commands, ['ping', 'buildInfo', 'hello']);
  });

  it('flags BSON 16 MiB limits and insufficient staging cluster storage capacity', () => {
    const dryRun = runOfflineDryRun({
      dataset: {
        tables: {
          users: [{ id: 1, username: 'u1', usernameLower: 'u1', email: 'u1@example.com', publicUid: '1', passwordHash: 'h' }],
        },
      },
    });
    assert.equal(dryRun.writesPerformed, false);
    assert.equal(dryRun.sourceModified, false);
    assert.equal(dryRun.destinationModified, false);
    assert.equal(dryRun.actualMigrationExecuted, false);

    const warnCap = analyzeStagingCapacity(dryRun, {
      largestRowBytesByTable: { contents: MONGO_WARN_BSON_BYTES + 10 },
      clusterStorageCapacityBytes: 512 * 1024 * 1024,
    });
    assert.equal(warnCap.status, 'WARNING');
    assert.equal(warnCap.documentsApproachingBsonLimit.length, 1);

    const blockCap = analyzeStagingCapacity(dryRun, {
      largestRowBytesByTable: { content_embeddings: MONGO_MAX_BSON_BYTES + 1 },
      clusterStorageCapacityBytes: 100,
    });
    assert.equal(blockCap.status, 'BLOCKER');
    assert.equal(blockCap.documentsExceedingBsonLimit.length, 1);
    assert.equal(blockCap.storageSufficient, false);
  });

  it('documents backup/rollback stages explicitly without claiming automatic reverse sync', () => {
    const plan = buildBackupAndRollbackPlan();
    assert.equal(plan.automaticReverseSyncExists, false);
    assert.match(plan.rollbackStages.afterFutureCutover, /does NOT exist/i);
    assert.match(plan.stagingMongoBackupPlan.notes.join(' '), /M0/i);
  });
});

describe('Staging Atlas Read-Only Connection Validator', () => {
  const DUMMY_URI =
    'mongodb+srv://scholarpress_staging_user:DUMMY_FAKE_PASS_999@cluster.xx1q0mc.mongodb.net/scholarpress_staging?retryWrites=true&w=majority';

  it('blocks safely when MIGRATION_TARGET_MONGO_URI is missing and never falls back to MONGODB_URI', async () => {
    let factoryCalled = false;
    const result = await validateStagingMongoTargetConnection({
      env: {
        NODE_ENV: 'staging',
        MONGODB_URI: DUMMY_URI,
        MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
      },
      clientFactory: () => {
        factoryCalled = true;
        throw new Error('should not be called');
      },
    });
    assert.equal(factoryCalled, false);
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.errorCategory, 'NOT_CONFIGURED');
    assert.equal(result.connected, false);
    assert.equal(result.writesPerformed, false);
    assert.doesNotMatch(JSON.stringify(result), /DUMMY_FAKE_PASS_999/);
  });

  it('blocks placeholder password URIs without attempting a connection or leaking URI details', async () => {
    const placeholderUri =
      'mongodb+srv://scholarpress_staging_user:<ROTATED_STAGING_PASSWORD>@cluster.xx1q0mc.mongodb.net/scholarpress_staging?retryWrites=true&w=majority';
    let factoryCalled = false;
    const result = await validateStagingMongoTargetConnection({
      env: {
        NODE_ENV: 'staging',
        MIGRATION_TARGET_MONGO_URI: placeholderUri,
        MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
      },
      clientFactory: () => {
        factoryCalled = true;
        throw new Error('should not be called');
      },
    });
    assert.equal(factoryCalled, false);
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.errorCategory, 'INVALID_URI');
    assert.doesNotMatch(JSON.stringify(result), /ROTATED_STAGING_PASSWORD/);
  });

  it('blocks production indicators, non-postgres flags, runtime URI reuse, and wrong DB names', async () => {
    const cases: Array<Record<string, string>> = [
      { NODE_ENV: 'production', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MONITORING_ENV: 'production', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', RENDER: 'true', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', DB_AUTH_BACKEND: 'mongodb', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', DB_BACKEND: 'mongodb', DB_AUTH_BACKEND: 'postgres', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', DB_BACKEND: 'mongo', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', DB_BACKEND: 'invalid', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MONGODB_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: 'scholarpress_prod' },
      { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_URI: DUMMY_URI, MIGRATION_TARGET_MONGO_DB: 'other_db' },
    ];

    for (const env of cases) {
      let factoryCalled = false;
      const result = await validateStagingMongoTargetConnection({
        env,
        clientFactory: () => {
          factoryCalled = true;
          throw new Error('should not be called');
        },
      });
      assert.equal(factoryCalled, false);
      assert.equal(result.status, 'BLOCKED');
      assert.equal(result.errorCategory, 'SAFETY_GATE_BLOCKED');
      assert.equal(result.writesPerformed, false);
      assert.doesNotMatch(JSON.stringify(result), /DUMMY_FAKE_PASS_999/);
    }
  });

  it('executes strictly read-only commands, disables retryWrites, closes client, and accepts least-privilege roles', async () => {
    const commands: Array<Record<string, unknown>> = [];
    let closed = false;
    let capturedRetryWrites: boolean | undefined;

    const result = await validateStagingMongoTargetConnection({
      env: {
        NODE_ENV: 'staging',
        MONITORING_ENV: 'preview',
        MIGRATION_TARGET_MONGO_URI: DUMMY_URI,
        MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
      },
      clientFactory: (_uri, opts) => {
        capturedRetryWrites = opts.retryWrites;
        return {
          connect: async () => undefined,
          close: async () => {
            closed = true;
          },
          db: (name: string) => ({
            databaseName: name,
            command: async (cmd: Record<string, unknown>) => {
              commands.push(cmd);
              if ('ping' in cmd) return { ok: 1 };
              if ('buildInfo' in cmd) return { version: '8.0.4' };
              if ('hello' in cmd) return { setName: 'atlas-staging-shard-0', logicalSessionTimeoutMinutes: 30 };
              if ('connectionStatus' in cmd) {
                return {
                  authInfo: {
                    authenticatedUserRoles: [{ role: 'readWrite', db: EXPECTED_STAGING_MONGO_DB }],
                  },
                };
              }
              return { ok: 1 };
            },
            listCollections: () => ({
              toArray: async () => [{ name: 'users' }],
            }),
          }),
        } as unknown as MongoClient;
      },
    });

    assert.equal(result.status, 'VERIFIED');
    assert.equal(result.connected, true);
    assert.equal(result.readOnlyGuaranteed, true);
    assert.equal(result.writesPerformed, false);
    assert.equal(capturedRetryWrites, false);
    assert.equal(closed, true);
    assert.equal(result.targetHost, 'cluster.xx1q0mc.mongodb.net');
    assert.equal(result.targetDatabase, EXPECTED_STAGING_MONGO_DB);
    assert.equal(result.serverVersion, '8.0.4');
    assert.equal(result.visibleCollectionsCount, 1);
    assert.equal(result.transactionMetadataReady, true);
    assert.equal(result.roleWarnings.length, 0);
    assert.deepEqual(
      commands.map((c) => Object.keys(c)[0]),
      ['ping', 'buildInfo', 'hello', 'connectionStatus']
    );
    assert.equal(commands[3].showPrivileges, false);
    assert.doesNotMatch(JSON.stringify(result), /DUMMY_FAKE_PASS_999/);
  });

  it('warns on overly broad admin roles or unexpected database scopes', async () => {
    let closed = false;
    const result = await validateStagingMongoTargetConnection({
      env: {
        NODE_ENV: 'staging',
        MIGRATION_TARGET_MONGO_URI: DUMMY_URI,
        MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
      },
      clientFactory: () =>
        ({
          connect: async () => undefined,
          close: async () => {
            closed = true;
          },
          db: (name: string) => ({
            databaseName: name,
            command: async (cmd: Record<string, unknown>) => {
              if ('ping' in cmd) return { ok: 1 };
              if ('buildInfo' in cmd) return { version: '8.0.4' };
              if ('hello' in cmd) return { setName: 'atlas-staging-shard-0', logicalSessionTimeoutMinutes: 30 };
              if ('connectionStatus' in cmd) {
                return {
                  authInfo: {
                    authenticatedUserRoles: [
                      { role: 'readWriteAnyDatabase', db: 'admin' },
                      { role: 'read', db: 'unexpected_db' },
                    ],
                  },
                };
              }
              return { ok: 1 };
            },
            listCollections: () => ({ toArray: async () => [] }),
          }),
        } as unknown as MongoClient),
    });

    assert.equal(result.status, 'VERIFIED');
    assert.equal(closed, true);
    assert.ok(result.roleWarnings.some((w) => w.includes('readWriteAnyDatabase')));
    assert.ok(result.roleWarnings.some((w) => w.includes('unexpected_db')));
  });

  it('closes client and redacts credentials if connection fails', async () => {
    let closed = false;
    const result = await validateStagingMongoTargetConnection({
      env: {
        NODE_ENV: 'staging',
        MIGRATION_TARGET_MONGO_URI: DUMMY_URI,
        MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
      },
      clientFactory: () =>
        ({
          connect: async () => {
            throw new Error(`Authentication failed for ${DUMMY_URI}`);
          },
          close: async () => {
            closed = true;
          },
          db: () => {
            throw new Error('should not access db');
          },
        } as unknown as MongoClient),
    });

    assert.equal(result.status, 'FAILED');
    assert.equal(result.connected, false);
    assert.equal(result.writesPerformed, false);
    assert.equal(closed, true);
    assert.doesNotMatch(JSON.stringify(result), /DUMMY_FAKE_PASS_999/);
    assert.doesNotMatch(JSON.stringify(result), /scholarpress_staging_user:/);
  });
});

describe('Staging Env Loader & Strict Read-Only Validation Gate', () => {
  const DUMMY_SRV_URI =
    'mongodb+srv://scholarpress_staging_user:DUMMY_FAKE_PASS_999@cluster.xx1q0mc.mongodb.net/scholarpress_staging?retryWrites=true&w=majority';

  it('loads optional .env.staging.local without overwriting already-set shell variables', () => {
    const envPath = createTempFile(
      '.env.staging.local',
      [
        'NODE_ENV=staging',
        'MONITORING_ENV=preview',
        `MIGRATION_TARGET_MONGO_URI=${DUMMY_SRV_URI}`,
        `MIGRATION_TARGET_MONGO_DB=${EXPECTED_STAGING_MONGO_DB}`,
        'DB_AUTH_BACKEND=postgres',
      ].join('\n')
    );

    const freshEnv: NodeJS.ProcessEnv = {};
    const res1 = loadStagingEnvFileIfPresent({ filePath: envPath, env: freshEnv });
    assert.equal(res1.loaded, true);
    assert.equal(res1.keysLoadedCount, 5);
    assert.equal(freshEnv.NODE_ENV, 'staging');
    assert.equal(freshEnv.MIGRATION_TARGET_MONGO_DB, EXPECTED_STAGING_MONGO_DB);

    const presetEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      MIGRATION_TARGET_MONGO_DB: 'already_set_db',
    };
    const res2 = loadStagingEnvFileIfPresent({ filePath: envPath, env: presetEnv });
    assert.equal(res2.loaded, true);
    assert.equal(res2.keysLoadedCount, 3);
    assert.equal(presetEnv.NODE_ENV, 'production');
    assert.equal(presetEnv.MIGRATION_TARGET_MONGO_DB, 'already_set_db');
    assert.equal(presetEnv.DB_AUTH_BACKEND, 'postgres');

    const missing = loadStagingEnvFileIfPresent({
      filePath: path.join(os.tmpdir(), 'does-not-exist-scholarpress.env'),
      env: {},
    });
    assert.deepEqual(missing, { loaded: false, keysLoadedCount: 0 });
  });

  it('permits NODE_ENV=staging with mongodb+srv:// strictly for staging-readonly-validate on scholarpress_staging', () => {
    const allowed = validateMigrationEnvironment({
      targetMode: 'staging-readonly-validate',
      env: {
        NODE_ENV: 'staging',
        MONITORING_ENV: 'preview',
        MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI,
        MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
        MONGODB_URI: 'mongodb+srv://app_user:OTHER@runtime.example.net/scholarpress',
        MONGODB_DB_NAME: 'scholarpress',
      },
    });
    assert.equal(allowed.allowed, true);
  });

  it('rejects prod targets, non-staging NODE_ENV, runtime URI reuse, and wrong DB names in staging-readonly-validate', () => {
    const blockedEnvs: Array<NodeJS.ProcessEnv> = [
      { NODE_ENV: 'production', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'prod', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'live', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'development', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MONITORING_ENV: 'production', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', RENDER: 'true', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MONGODB_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MONGODB_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MONGODB_DB_NAME: EXPECTED_STAGING_MONGO_DB, MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: 'scholarpress_prod' },
      { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: 'SCHOLARPRESS_STAGING' },
      { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: 'other_db' },
      { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI },
      { NODE_ENV: 'staging', DATABASE_URL: `postgres://u:p@h/${KNOWN_PROD_PG_DB_ID}`, MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
      { NODE_ENV: 'staging', MIGRATION_SOURCE_PG_URL: 'postgres://u:p@prod.example.com/app', MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI, MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
    ];

    for (const env of blockedEnvs) {
      const check = validateMigrationEnvironment({ targetMode: 'staging-readonly-validate', env });
      assert.equal(check.allowed, false);
      assert.equal(check.mode, 'production-blocked');
      assert.doesNotMatch(JSON.stringify(check), /DUMMY_FAKE_PASS_999/);
    }
  });

  it('keeps dry-run and live-write commands hard-blocked even under NODE_ENV=staging', () => {
    const stagingEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'staging',
      MONITORING_ENV: 'preview',
      MIGRATION_TARGET_MONGO_URI: DUMMY_SRV_URI,
      MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB,
    };

    const dryRunCheck = validateMigrationEnvironment({ targetMode: 'dry-run', env: stagingEnv });
    assert.equal(dryRunCheck.allowed, false);
    assert.equal(dryRunCheck.mode, 'production-blocked');

    const liveWriteCheck = validateMigrationEnvironment({
      targetMode: 'live-write',
      env: { NODE_ENV: 'staging', MIGRATION_TARGET_MONGO_DB: EXPECTED_STAGING_MONGO_DB },
    });
    assert.equal(liveWriteCheck.allowed, false);
    assert.equal(liveWriteCheck.mode, 'isolated-staging-blocked');

    assert.throws(
      () => assertMigrationAllowed({ targetMode: 'dry-run', env: stagingEnv }),
      (err: unknown) => {
        assert.ok(err instanceof MigrationSafetyError);
        assert.doesNotMatch(redactMigrationText(err), /DUMMY_FAKE_PASS_999/);
        return true;
      }
    );
  });
});
