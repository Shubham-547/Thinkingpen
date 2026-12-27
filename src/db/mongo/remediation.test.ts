import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Db, MongoClient } from 'mongodb';
import { closeMongoClient } from './client.ts';
import { MONGO_COLLECTIONS } from './collections.ts';
import {
  AllUniqueIndexPreflightError,
  ensureMongoIndexes,
  preflightAllUniqueIndexes,
} from './indexes.ts';
import { initializeMongoForStartup, shutdownDatabaseResources } from './startup.ts';
import {
  flushPendingViews,
  getJobQueueStats,
  isViewFlushTimerActive,
  queueContentView,
  startViewFlushTimer,
  stopViewFlushTimer,
} from '../../lib/jobs.ts';
import { isLoadTestMailMockEnabled } from '../../lib/mailer.ts';
import { updateContentFileThumbMetadata } from '../../lib/media.ts';
import {
  flushMonitoringBuffers,
  flushPendingLogs,
  isMonitoringCollectorActive,
  recordMonitoringLog,
  startMonitoringCollector,
  stopMonitoringCollector,
} from '../../lib/monitoring.ts';
import {
  buildRedactedMongoDatabaseDiagnostics,
  handleMongoMonitoringLogsQuery,
} from '../../routes/monitoring.ts';

const TEST_FAKE_URI = 'mongodb://testuser:supersecretpassword@127.0.0.1:27017/scholarpress_test';

function createMockMongoClient(options?: { connectError?: Error; pingError?: Error }) {
  let connectCalls = 0;
  let closeCalls = 0;
  const fakeDb = {
    databaseName: 'scholarpress_test',
    command: async () => {
      if (options?.pingError) throw options.pingError;
      return { ok: 1 };
    },
    collection: () => ({}),
  } as unknown as Db;

  const client = {
    connect: async () => {
      connectCalls += 1;
      if (options?.connectError) throw options.connectError;
      return client;
    },
    db: () => fakeDb,
    close: async () => {
      closeCalls += 1;
    },
  } as unknown as MongoClient;

  return {
    client,
    getConnectCalls: () => connectCalls,
    getCloseCalls: () => closeCalls,
  };
}

function createInMemoryPreflightDb(seed: Record<string, Array<Record<string, unknown>>>) {
  const store = new Map<string, Array<Record<string, unknown>>>();
  for (const [k, v] of Object.entries(seed)) {
    store.set(k, v.map((d) => ({ ...d })));
  }
  const indexCalls: Array<{ collection: string; name: string }> = [];

  const db = {
    collection: (name: string) => ({
      find: (_filter: Record<string, unknown>, _opts?: Record<string, unknown>) => ({
        toArray: async () => (store.get(name) ?? []).map((d) => ({ ...d })),
        limit: (n: number) => ({
          toArray: async () =>
            (store.get(name) ?? [])
              .filter((d) => d.providerPaymentId === '')
              .slice(0, n)
              .map((d) => ({ ...d })),
        }),
      }),
      aggregate: () => ({
        toArray: async () => [],
      }),
      createIndex: async (_keys: Record<string, unknown>, spec: { name: string }) => {
        indexCalls.push({ collection: name, name: spec.name });
        return spec.name;
      },
    }),
  } as unknown as Db;

  return { db, indexCalls };
}

function createViewFlushMockDb(options?: { failEventInsert?: boolean }) {
  const incOps: Array<{ id: number; inc: number }> = [];
  const insertedEvents: Array<Record<string, unknown>> = [];
  let seq = 100;

  const db = {
    collection: (name: string) => {
      if (name === MONGO_COLLECTIONS.contents) {
        return {
          updateOne: async (filter: { id: number }, update: { $inc: { viewsCount: number } }) => {
            incOps.push({ id: filter.id, inc: update.$inc.viewsCount });
            return { matchedCount: 1, modifiedCount: 1 };
          },
        };
      }
      if (name === MONGO_COLLECTIONS.contentViewEvents) {
        return {
          insertMany: async (docs: Array<Record<string, unknown>>) => {
            if (options?.failEventInsert) {
              throw new Error('simulated Mongo write failure on content_view_events');
            }
            insertedEvents.push(...docs);
            return { insertedCount: docs.length };
          },
        };
      }
      if (name === MONGO_COLLECTIONS.counters) {
        return {
          findOneAndUpdate: async (_filter: unknown, update: { $inc?: { seq?: number } }) => {
            const step = update.$inc?.seq ?? 1;
            seq += step;
            return { seq };
          },
        };
      }
      return {};
    },
  } as unknown as Db;

  return { db, incOps, insertedEvents };
}

afterEach(async () => {
  stopViewFlushTimer();
  stopMonitoringCollector();
  await closeMongoClient();
});

describe('Phase 5A.1 — MongoDB Startup Initialization & Shutdown', () => {
  it('rejects startup when DB_BACKEND is missing or set to postgres', async () => {
    const mock = createMockMongoClient();
    await assert.rejects(
      () =>
        initializeMongoForStartup({
          env: {},
          clientFactory: () => mock.client,
        }),
      /DB_BACKEND is required/
    );
    await assert.rejects(
      () =>
        initializeMongoForStartup({
          env: { DB_BACKEND: 'postgres', MONGODB_URI: TEST_FAKE_URI },
          clientFactory: () => mock.client,
        }),
      /unsupported/i
    );
    assert.equal(mock.getConnectCalls(), 0);
  });

  it('initializes MongoDB when DB_BACKEND=mongodb and reuses existing connection', async () => {
    const mock = createMockMongoClient();
    const env = { DB_BACKEND: 'mongodb', MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' };

    const first = await initializeMongoForStartup({
      env,
      clientFactory: () => mock.client,
    });
    assert.equal(first.enabled, true);
    assert.equal(first.initialized, true);
    assert.equal(first.reused, false);
    assert.ok(first.mongoModules.includes('content'));
    assert.equal(mock.getConnectCalls(), 1);

    const second = await initializeMongoForStartup({
      env,
      clientFactory: () => mock.client,
    });
    assert.equal(second.reused, true);
    assert.equal(mock.getConnectCalls(), 1);
  });

  it('fails startup safely without leaking secrets when MongoDB is unavailable (zero silent PG fallback)', async () => {
    const mock = createMockMongoClient({
      connectError: new Error(`Failed connecting to ${TEST_FAKE_URI}`),
    });
    await assert.rejects(
      () =>
        initializeMongoForStartup({
          env: { DB_BACKEND: 'mongodb', MONGODB_URI: TEST_FAKE_URI, MONGODB_DB_NAME: 'scholarpress_unit' },
          clientFactory: () => mock.client,
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /MongoDB startup initialization failed/);
        assert.doesNotMatch(msg, /supersecretpassword/);
        assert.doesNotMatch(msg, /testuser:supersecretpassword/);
        return true;
      }
    );
  });

  it('rejects startup when DB_BACKEND=mongodb without MONGODB_URI', async () => {
    await assert.rejects(
      () => initializeMongoForStartup({ env: { DB_BACKEND: 'mongodb' } }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        return true;
      }
    );
  });

  it('shuts down MongoDB resources idempotently without throwing', async () => {
    let mongoCloseCalls = 0;

    const first = await shutdownDatabaseResources({
      closeMongo: async () => {
        mongoCloseCalls += 1;
      },
    });
    assert.deepEqual(first, { mongoClosed: true });

    const second = await shutdownDatabaseResources({
      closeMongo: async () => {
        mongoCloseCalls += 1;
        throw new Error('already closed');
      },
    });
    assert.deepEqual(second, { mongoClosed: false });
    assert.equal(mongoCloseCalls, 2);
  });
});

describe('Phase 5A.1 — Timer Lifecycle & View Flush Routing', () => {
  it('manages view flush timer as a clean singleton', () => {
    stopViewFlushTimer();
    assert.equal(isViewFlushTimerActive(), false);
    startViewFlushTimer();
    assert.equal(isViewFlushTimerActive(), true);
    startViewFlushTimer();
    assert.equal(isViewFlushTimerActive(), true);
    stopViewFlushTimer();
    assert.equal(isViewFlushTimerActive(), false);
  });

  it('routes view counters and view events strictly to MongoDB', async () => {
    const mockDb = createViewFlushMockDb();
    queueContentView(777, { userId: 42, referrerSource: 'search' });
    queueContentView(777, { userId: 43, referrerSource: 'direct' });

    const flushed = await flushPendingViews({
      mongoDb: mockDb.db,
    });
    assert.equal(flushed, 1);
    assert.deepEqual(mockDb.incOps, [{ id: 777, inc: 2 }]);
    assert.equal(mockDb.insertedEvents.length, 2);
  });

  it('re-queues only view events on partial failure so views are not double-counted on retry', async () => {
    const failingDb = createViewFlushMockDb({ failEventInsert: true });
    queueContentView(888, { referrerSource: 'direct' });

    const firstAttempt = await flushPendingViews({
      mongoDb: failingDb.db,
    });
    assert.equal(firstAttempt, 0);
    assert.equal(failingDb.incOps.length, 1);

    const statsAfterFailure = getJobQueueStats();
    assert.equal(statsAfterFailure.pendingViewTargets, 0);
    assert.equal(statsAfterFailure.pendingViewEvents, 1);

    const recoveryDb = createViewFlushMockDb();
    const retryAttempt = await flushPendingViews({
      mongoDb: recoveryDb.db,
    });
    assert.equal(retryAttempt, 0);
    assert.equal(recoveryDb.incOps.length, 0);
    assert.equal(recoveryDb.insertedEvents.length, 1);
  });
});

describe('Phase 5A.1 — Media Thumbnail Metadata Routing', () => {
  it('routes thumbnail metadata updates strictly to MongoDB', async () => {
    let mongoCalled = '';
    const backend = await updateContentFileThumbMetadata(15, '/unsafe/path/thumb_15.webp', {
      mongoUpdate: async (id, thumb) => {
        mongoCalled = `${id}:${thumb}`;
        return true;
      },
    });
    assert.equal(backend, 'mongodb');
    assert.equal(mongoCalled, '15:thumb_15.webp');
  });
});

describe('Phase 5A.1 — Mail Mock Production Safety Guard', () => {
  const baseMockEnv = {
    ENABLE_LOAD_TEST_MAIL_MOCK: '1',
    OTP_TEST_MODE: 'mock',
    NODE_ENV: 'development',
    MONITORING_ENV: 'preview',
  };

  it('allows mock mode only in explicit isolated non-production environments', () => {
    assert.equal(isLoadTestMailMockEnabled(baseMockEnv), true);
    assert.equal(isLoadTestMailMockEnabled({ ...baseMockEnv, ENABLE_LOAD_TEST_MAIL_MOCK: '0' }), false);
    assert.equal(isLoadTestMailMockEnabled({ ...baseMockEnv, OTP_TEST_MODE: 'live' }), false);
  });

  it('blocks mock mode across production NODE_ENV, MONITORING_ENV, RENDER, SRV Mongo, and prod DB name', () => {
    assert.equal(isLoadTestMailMockEnabled({ ...baseMockEnv, NODE_ENV: 'production' }), false);
    assert.equal(isLoadTestMailMockEnabled({ ...baseMockEnv, MONITORING_ENV: 'production' }), false);
    assert.equal(isLoadTestMailMockEnabled({ ...baseMockEnv, MONITORING_ENV: 'prod' }), false);
    assert.equal(isLoadTestMailMockEnabled({ ...baseMockEnv, RENDER: 'true' }), false);
    assert.equal(
      isLoadTestMailMockEnabled({
        ...baseMockEnv,
        MONGODB_URI: 'mongodb+srv://cluster.example.net/staging',
      }),
      false
    );
    assert.equal(
      isLoadTestMailMockEnabled({
        ...baseMockEnv,
        MONGODB_DB_NAME: 'scholarpress_prod',
      }),
      false
    );
    assert.equal(
      isLoadTestMailMockEnabled({
        ...baseMockEnv,
        MONGODB_DB_NAME: 'scholarpress_live_mirror',
      }),
      false
    );
    assert.equal(
      isLoadTestMailMockEnabled({
        ...baseMockEnv,
        NODE_ENV: 'test',
        MONGODB_URI: 'mongodb+srv://cluster.example.net/test',
        MONGODB_DB_NAME: 'scholarpress_test',
      }),
      true
    );
  });
});

describe('Phase 5A.1 — Monitoring Collector, Log Routing & Redacted Mongo Diagnostics', () => {
  it('clears all collector timers including initTimer and prevents duplicate timers', async () => {
    const prevEnv = process.env.MONITORING_ENV;
    const prevBackend = process.env.DB_MONITORING_BACKEND;
    process.env.MONITORING_ENV = 'preview';
    process.env.DB_MONITORING_BACKEND = 'mongodb';
    try {
      startMonitoringCollector();
      assert.equal(isMonitoringCollectorActive(), true);
      startMonitoringCollector();
      assert.equal(isMonitoringCollectorActive(), true);
      await flushMonitoringBuffers();
      assert.equal(isMonitoringCollectorActive(), false);
    } finally {
      if (prevEnv === undefined) delete process.env.MONITORING_ENV;
      else process.env.MONITORING_ENV = prevEnv;
      if (prevBackend === undefined) delete process.env.DB_MONITORING_BACKEND;
      else process.env.DB_MONITORING_BACKEND = prevBackend;
    }
  });

  it('flushes queued monitoring logs to MongoDB and re-queues unflushed entries on failure', async () => {
    const prevEnv = process.env.MONITORING_ENV;
    process.env.MONITORING_ENV = 'preview';
    try {
      recordMonitoringLog({
        severity: 'warn',
        service: 'test-svc',
        category: 'remediation',
        message: 'first mongo log',
      });
      recordMonitoringLog({
        severity: 'error',
        service: 'test-svc',
        category: 'remediation',
        message: 'second mongo log',
      });

      const persisted: string[] = [];
      let failedOnce = false;
      const firstFlushed = await flushPendingLogs({
        insertMongoLog: async (entry) => {
          if (entry.message === 'second mongo log' && !failedOnce) {
            failedOnce = true;
            throw new Error('temporary mongo failure');
          }
          persisted.push(entry.message);
          return { id: persisted.length };
        },
      });
      assert.ok(firstFlushed >= 1);
      assert.ok(persisted.includes('first mongo log'));
      assert.ok(!persisted.includes('second mongo log'));

      const retryPersisted: string[] = [];
      const secondFlushed = await flushPendingLogs({
        insertMongoLog: async (entry) => {
          retryPersisted.push(entry.message);
          return { id: 99 };
        },
      });
      assert.ok(secondFlushed >= 1);
      assert.ok(retryPersisted.includes('second mongo log'));
    } finally {
      if (prevEnv === undefined) delete process.env.MONITORING_ENV;
      else process.env.MONITORING_ENV = prevEnv;
    }
  });

  it('filters, paginates, and redacts MongoDB monitoring logs and database diagnostics', async () => {
    const payload = await handleMongoMonitoringLogsQuery({
      query: { severity: 'error', q: 'timeout', page: '1', pageSize: '10' },
      envState: {
        valid: true,
        environment: 'preview',
        rawValue: 'preview',
        label: 'Preview',
        warning: null,
      },
      listLogsFn: async () => [
        {
          id: 1,
          environment: 'preview',
          severity: 'error',
          service: 'api',
          category: 'db',
          code: 'TIMEOUT',
          message: 'timeout while connecting with password=secretvalue',
          metaJson: null,
          createdAt: new Date('2026-01-10T10:00:00.000Z'),
        },
        {
          id: 2,
          environment: 'production',
          severity: 'error',
          service: 'api',
          category: 'db',
          code: 'TIMEOUT',
          message: 'production timeout should be filtered out',
          metaJson: null,
          createdAt: new Date('2026-01-10T10:05:00.000Z'),
        },
      ],
    });
    assert.equal(payload.source, 'MongoDB allowlisted diagnostic logs (redacted)');
    assert.equal(payload.pagination.totalItems, 1);
    assert.doesNotMatch(payload.logs[0].message, /secretvalue/);

    const diag = buildRedactedMongoDatabaseDiagnostics({
      configured: true,
      connected: false,
      reachable: false,
      databaseName: 'scholarpress_test',
      latencyMs: 12,
      errorCategory: 'TIMEOUT',
      message: 'connection timed out for bearer=mysecrettoken',
    });
    assert.equal(diag.backend, 'mongodb');
    assert.equal(diag.errorCategory, 'TIMEOUT');
    assert.doesNotMatch(String(diag.message || ''), /mysecrettoken/);
  });
});

describe('Phase 5A.1 — Extended Unique Index Preflight (4 Audit Targets)', () => {
  it('detects duplicates, empty strings, null vs missing counts, and case-insensitive username collisions without exposing PII', async () => {
    const { db } = createInMemoryPreflightDb({
      [MONGO_COLLECTIONS.payments]: [
        { id: 1, providerPaymentId: 'pay_dup' },
        { id: 2, providerPaymentId: 'pay_dup' },
        { id: 3, providerPaymentId: '' },
        { id: 4, providerPaymentId: null },
        { id: 5 },
      ],
      [MONGO_COLLECTIONS.commissionRecords]: [
        { id: 10, paymentId: 100 },
        { id: 11, paymentId: 100 },
        { id: 12, paymentId: null },
      ],
      [MONGO_COLLECTIONS.users]: [
        { id: 20, publicUid: 'UID1', username: 'Alice', usernameLower: 'alice', email: 'alice@example.com' },
        { id: 21, publicUid: 'UID1', username: 'alice', email: 'alice2@example.com' },
        { id: 22, publicUid: '', username: 'Bob', usernameLower: 'bob', email: 'bob@example.com' },
      ],
    });

    const report = await preflightAllUniqueIndexes(db);
    assert.equal(report.ok, false);
    assert.equal(report.checkedTargets.length, 4);
    assert.equal(report.blockedTargets.length, 4);

    const serialized = JSON.stringify(report);
    assert.doesNotMatch(serialized, /alice@example\.com/);
    assert.doesNotMatch(serialized, /bob@example\.com/);

    const paymentsEntry = report.details.find((d) => d.field === 'providerPaymentId')!;
    assert.equal(paymentsEntry.duplicateGroupCount, 1);
    assert.equal(paymentsEntry.emptyStringCount, 1);
    assert.equal(paymentsEntry.nullCount, 1);
    assert.equal(paymentsEntry.missingCount, 1);

    const commEntry = report.details.find((d) => d.collection === MONGO_COLLECTIONS.commissionRecords)!;
    assert.equal(commEntry.duplicateGroupCount, 1);
    assert.equal(commEntry.nullCount, 1);

    const publicUidEntry = report.details.find((d) => d.field === 'publicUid')!;
    assert.equal(publicUidEntry.duplicateGroupCount, 1);
    assert.equal(publicUidEntry.emptyStringCount, 1);

    const usernameEntry = report.details.find((d) => d.field === 'usernameLower')!;
    assert.equal(usernameEntry.caseInsensitiveCollisionCount, 1);
    assert.equal(usernameEntry.missingCount, 1);
    assert.deepEqual(usernameEntry.sampleCaseCollisionIds, [20, 21]);
  });

  it('blocks ensureMongoIndexes for users when case-insensitive username collision exists', async () => {
    const { db, indexCalls } = createInMemoryPreflightDb({
      [MONGO_COLLECTIONS.users]: [
        { id: 1, publicUid: 'u1', username: 'Scholar', usernameLower: 'scholar' },
        { id: 2, publicUid: 'u2', username: 'SCHOLAR', usernameLower: 'scholar' },
      ],
    });

    await assert.rejects(
      () => ensureMongoIndexes(db, { dryRun: false, onlyCollections: [MONGO_COLLECTIONS.users] }),
      AllUniqueIndexPreflightError
    );
    assert.equal(indexCalls.length, 0);
  });
});
