import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  ALL_MONGO_COLLECTION_NAMES,
  applyMongoValidators,
  assertPositiveIntId,
  assertSafeString,
  checkMongoHealth,
  classifyMongoError,
  closeMongoClient,
  ensureMongoIndexes,
  escapeMongoRegex,
  getMongoConfig,
  getMongoConnectionState,
  getMongoDb,
  initializeMongoDatabase,
  inrToPaise,
  isMongoConnected,
  MONGO_COLLECTIONS,
  MONGO_COLLECTION_METADATA,
  MONGO_CONTENT_DELETE_RULES,
  MONGO_INDEX_DEFINITIONS,
  MONGO_USER_DELETE_RULES,
  MONGO_VALIDATORS,
  MongoConfigError,
  paiseToInrNumber,
  paiseToInrString,
  redactMongoSecrets,
  validateMongoUri,
  withMongoTransaction,
} from './index.ts';

function createFakeClient(options?: {
  connectError?: Error;
  pingError?: Error;
  transactionError?: Error;
  onDbName?: (name: string) => void;
}) {
  let connectCalls = 0;
  let closeCalls = 0;
  let pingCalls = 0;
  let sessionStartCalls = 0;
  let sessionEndCalls = 0;
  let txCalls = 0;
  let inTx = false;

  const fakeDb = {
    databaseName: '',
    command: async (cmd: Record<string, unknown>) => {
      if (cmd.ping) {
        pingCalls += 1;
        if (options?.pingError) throw options.pingError;
        return { ok: 1 };
      }
      return { ok: 1 };
    },
    collection: () => ({}),
  } as unknown as Db;

  const fakeSession = {
    inTransaction: () => inTx,
    withTransaction: async (fn: () => Promise<void>) => {
      txCalls += 1;
      inTx = true;
      try {
        await fn();
        if (options?.transactionError) throw options.transactionError;
      } finally {
        inTx = false;
      }
    },
    endSession: async () => {
      sessionEndCalls += 1;
    },
  } as unknown as ClientSession;

  const fakeClient = {
    connect: async () => {
      connectCalls += 1;
      if (options?.connectError) throw options.connectError;
      return fakeClient;
    },
    close: async () => {
      closeCalls += 1;
    },
    db: (name: string) => {
      (fakeDb as { databaseName: string }).databaseName = name;
      options?.onDbName?.(name);
      return fakeDb;
    },
    startSession: () => {
      sessionStartCalls += 1;
      return fakeSession;
    },
  } as unknown as MongoClient;

  return {
    fakeClient,
    fakeDb,
    fakeSession,
    stats: () => ({
      connectCalls,
      closeCalls,
      pingCalls,
      sessionStartCalls,
      sessionEndCalls,
      txCalls,
    }),
  };
}

const TEST_FAKE_URI = 'mongodb+srv://dummy_user:s3cr3t_test_pass@example-cluster.invalid/scholarpress?retryWrites=true&w=majority';

describe('MongoDB Foundation (STEP 2)', () => {
  afterEach(async () => {
    await closeMongoClient();
  });

  it('1. validates MongoDB configuration safely and applies bounded pool defaults', () => {
    const cfg = getMongoConfig({
      MONGODB_URI: TEST_FAKE_URI,
      MONGODB_DB_NAME: 'scholarpress_unit',
      MONGODB_MAX_POOL_SIZE: '999',
      MONGODB_MIN_POOL_SIZE: '25',
      MONGODB_SERVER_SELECTION_TIMEOUT_MS: '500',
    });
    assert.equal(cfg.dbName, 'scholarpress_unit');
    assert.equal(cfg.maxPoolSize, 50);
    assert.equal(cfg.minPoolSize, 20);
    assert.equal(cfg.serverSelectionTimeoutMS, 1000);
    assert.equal(cfg.retryWrites, true);

    const cfgNoRetry = getMongoConfig({
      MONGODB_URI:
        'mongodb+srv://dummy_user:s3cr3t_test_pass@example-cluster.invalid/scholarpress_staging?retryWrites=false&w=majority',
      MONGODB_DB_NAME: 'scholarpress_staging',
    });
    assert.equal(cfgNoRetry.dbName, 'scholarpress_staging');
    assert.equal(cfgNoRetry.retryWrites, false);
  });

  it('2. rejects missing MONGODB_URI with NOT_CONFIGURED', () => {
    assert.throws(
      () => getMongoConfig({}),
      (err: unknown) => err instanceof MongoConfigError && err.category === 'NOT_CONFIGURED'
    );
  });

  it('3. rejects invalid connection strings without leaking secrets', () => {
    assert.equal(validateMongoUri('').valid, false);
    assert.equal(validateMongoUri('postgres://user:pass@localhost/db').valid, false);
    assert.equal(validateMongoUri('mongodb+srv://user:<pass>@host.invalid/db').valid, false);
    assert.equal(validateMongoUri('mongodb+srv://user:pass@host.invalid:27017/db').valid, false);
    assert.equal(validateMongoUri('mongodb+srv://user:pass@host1,host2/db').valid, false);
    assert.throws(
      () => getMongoConfig({ MONGODB_URI: 'http://user:TOP_SECRET@example.com' }),
      (err: unknown) =>
        err instanceof MongoConfigError &&
        err.category === 'INVALID_URI' &&
        !err.message.includes('TOP_SECRET')
    );
  });

  it('4. connects successfully via client factory and selects scholarpress DB', async () => {
    let selectedDb = '';
    const mock = createFakeClient({ onDbName: (name) => { selectedDb = name; } });

    const db = await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
      clientFactory: () => mock.fakeClient,
    });

    assert.equal(db, mock.fakeDb);
    assert.equal(selectedDb, 'scholarpress_unit');
    assert.equal(isMongoConnected(), true);
    assert.equal(mock.stats().connectCalls, 1);
    assert.equal(mock.stats().pingCalls, 1);
  });

  it('5. handles connection failures cleanly, closes client, and redacts URI secrets', async () => {
    const mock = createFakeClient({
      connectError: new Error(`connect failed for ${TEST_FAKE_URI}`),
    });

    await assert.rejects(
      () =>
        initializeMongoDatabase({
          env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
          clientFactory: () => mock.fakeClient,
        }),
      (err: unknown) =>
        err instanceof MongoConfigError &&
        !err.message.includes('s3cr3t_test_pass') &&
        !err.message.includes('dummy_user')
    );

    assert.equal(mock.stats().closeCalls, 1);
    assert.equal(isMongoConnected(), false);
  });

  it('6. reuses the singleton MongoClient and database handle across calls', async () => {
    const mock = createFakeClient();
    let factoryCalls = 0;
    const factory = () => {
      factoryCalls += 1;
      return mock.fakeClient;
    };

    const db1 = await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
      clientFactory: factory,
    });
    const db2 = await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
      clientFactory: factory,
    });

    assert.equal(db1, db2);
    assert.equal(getMongoDb(), db1);
    assert.equal(factoryCalls, 1);
    assert.equal(mock.stats().connectCalls, 1);
  });

  it('7. selects custom MONGODB_DB_NAME when configured and validates db name characters', async () => {
    const mock = createFakeClient();
    await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_test' },
      clientFactory: () => mock.fakeClient,
    });
    assert.equal(getMongoConnectionState().databaseName, 'scholarpress_test');
    assert.throws(
      () => getMongoConfig({ MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'bad name/with$chars' }),
      (err: unknown) => err instanceof MongoConfigError && err.category === 'INVALID_URI'
    );
  });

  it('8. closes connection gracefully and is idempotent', async () => {
    const mock = createFakeClient();
    await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
      clientFactory: () => mock.fakeClient,
    });
    await closeMongoClient();
    await closeMongoClient();
    assert.equal(mock.stats().closeCalls, 1);
    assert.equal(isMongoConnected(), false);
    assert.throws(
      () => getMongoDb(),
      (err: unknown) => err instanceof MongoConfigError && err.category === 'NOT_CONNECTED'
    );
  });

  it('9. maintains complete collection schemas, metadata, cascades, and exact paise money helpers', async () => {
    assert.equal(ALL_MONGO_COLLECTION_NAMES.length, 47);
    const pgMapped = ALL_MONGO_COLLECTION_NAMES.filter(
      (n) => MONGO_COLLECTION_METADATA[n].pgSourceTable !== null
    );
    assert.equal(pgMapped.length, 45);
    assert.ok(MONGO_VALIDATORS.length >= 7);
    for (const v of MONGO_VALIDATORS) {
      assert.ok(v.validator.$jsonSchema);
      assert.ok(ALL_MONGO_COLLECTION_NAMES.includes(v.collection));
    }
    const dryValidators = await applyMongoValidators({} as Db, { dryRun: true });
    assert.equal(dryValidators.dryRun, true);
    assert.equal(dryValidators.applied.length, MONGO_VALIDATORS.length);

    assert.equal(inrToPaise('199.99'), 19999);
    assert.equal(inrToPaise(0.1 + 0.2), 30);
    assert.equal(paiseToInrString(19999), '199.99');
    assert.equal(paiseToInrNumber(19999), 199.99);
    assert.equal(assertSafeString('hello', 'x'), 'hello');
    assert.equal(assertPositiveIntId('42'), 42);
    assert.equal(escapeMongoRegex('a+b*c?'), 'a\\+b\\*c\\?');
    assert.throws(() => assertSafeString({ $gt: '' }, 'email'));
    assert.throws(() => assertPositiveIntId(-5));
    assert.ok(MONGO_USER_DELETE_RULES.length >= 30);
    assert.ok(MONGO_CONTENT_DELETE_RULES.length >= 18);
  });

  it('10. enforces consistent, unique, non-duplicate index definitions across all collections', async () => {
    const names = new Set<string>();
    const keySignatures = new Set<string>();
    const validCols = new Set<string>(ALL_MONGO_COLLECTION_NAMES);

    for (const idx of MONGO_INDEX_DEFINITIONS) {
      assert.ok(validCols.has(idx.collection), `Unknown collection ${idx.collection}`);
      assert.ok(!names.has(idx.name), `Duplicate index name ${idx.name}`);
      names.add(idx.name);

      const sig = `${idx.collection}::${JSON.stringify(idx.keys)}::${JSON.stringify(idx.partialFilterExpression || {})}`;
      assert.ok(!keySignatures.has(sig), `Duplicate index keys ${sig}`);
      keySignatures.add(sig);

      if (typeof idx.expireAfterSeconds === 'number') {
        assert.ok(idx.expireAfterSeconds > 0);
      }
      assert.ok(idx.reason.length > 5);
    }

    const dryIndexes = await ensureMongoIndexes({} as Db, { dryRun: true });
    assert.equal(dryIndexes.dryRun, true);
    assert.equal(dryIndexes.created.length, MONGO_INDEX_DEFINITIONS.length);
  });

  it('11. manages transaction sessions safely and prevents nested transaction misuse', async () => {
    await assert.rejects(
      () => withMongoTransaction(async () => 123),
      (err: unknown) => err instanceof MongoConfigError && err.category === 'NOT_CONNECTED'
    );

    const mock = createFakeClient();
    const out = await withMongoTransaction(
      async (session) => {
        assert.equal(session.inTransaction(), true);
        // Reusing an active session joins instead of nesting
        return withMongoTransaction(async (inner) => inner === session, {
          existingSession: session,
        });
      },
      { client: mock.fakeClient }
    );
    assert.equal(out, true);
    assert.equal(mock.stats().sessionStartCalls, 1);
    assert.equal(mock.stats().sessionEndCalls, 1);
    assert.equal(mock.stats().txCalls, 1);

    // Reject inactive existingSession
    await assert.rejects(
      () => withMongoTransaction(async () => 1, { existingSession: mock.fakeSession }),
      (err: unknown) => err instanceof MongoConfigError && err.category === 'TRANSACTION_ERROR'
    );

    // Abort/error still closes session
    const failing = createFakeClient({ transactionError: new Error('Transaction aborted') });
    await assert.rejects(
      () => withMongoTransaction(async () => 1, { client: failing.fakeClient }),
      (err: unknown) => err instanceof MongoConfigError && err.category === 'TRANSACTION_ERROR'
    );
    assert.equal(failing.stats().sessionEndCalls, 1);
  });

  it('12. redacts secrets in logs, errors, and isolated health reports', async () => {
    const redacted = redactMongoSecrets(
      `Failed ${TEST_FAKE_URI} password=my_secret_pw api_key=abc123`
    );
    assert.ok(!redacted.includes('s3cr3t_test_pass'));
    assert.ok(!redacted.includes('dummy_user'));
    assert.ok(!redacted.includes('my_secret_pw'));
    assert.ok(!redacted.includes('abc123'));

    const classified = classifyMongoError(new Error(`bad auth on ${TEST_FAKE_URI}`));
    assert.equal(classified.category, 'AUTH_FAILED');
    assert.ok(!classified.safeMessage.includes('s3cr3t_test_pass'));

    const unconfiguredHealth = await checkMongoHealth({ env: {} });
    assert.equal(unconfiguredHealth.configured, false);
    assert.equal(unconfiguredHealth.reachable, false);
    assert.equal(unconfiguredHealth.errorCategory, 'NOT_CONFIGURED');

    const mock = createFakeClient();
    await initializeMongoDatabase({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
      clientFactory: () => mock.fakeClient,
    });
    const okHealth = await checkMongoHealth({
      env: { MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
    });
    assert.equal(okHealth.configured, true);
    assert.equal(okHealth.connected, true);
    assert.equal(okHealth.reachable, true);
    assert.equal(okHealth.databaseName, 'scholarpress_unit');
    assert.ok(!JSON.stringify(okHealth).includes('s3cr3t_test_pass'));

    assert.ok(MONGO_COLLECTIONS.users === 'users');
  });
});
