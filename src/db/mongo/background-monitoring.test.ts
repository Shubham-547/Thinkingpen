import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Db } from 'mongodb';
import { MONGO_COLLECTIONS } from './collections.ts';
import {
  evaluateAlertRulesMongo,
  getSnapshotTelemetryContextMongo,
  recordSystemSnapshotMongo,
  runMonitoringRetentionCleanupMongo,
  upsertTelemetryRollupMongo,
  upsertUserDailyUsageMongo,
} from './repositories/monitoring.ts';
import { buildFreshStagingVerificationPlan } from './migrations/fresh-staging-verify.ts';
import {
  captureAndPersistSnapshot,
  flushRollupBuffers,
  flushUserDailyBuffers,
  runMonitoringRetentionCleanup,
  stopMonitoringCollector,
} from '../../lib/monitoring.ts';

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    const val = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$gte' in cond) {
        const tv = val instanceof Date ? val.getTime() : typeof val === 'string' ? val : Number(val);
        const tc = cond.$gte instanceof Date ? cond.$gte.getTime() : typeof cond.$gte === 'string' ? cond.$gte : Number(cond.$gte);
        if (tv < tc) return false;
      }
      if ('$lt' in cond) {
        const tv = val instanceof Date ? val.getTime() : typeof val === 'string' ? val : Number(val);
        const tc = cond.$lt instanceof Date ? cond.$lt.getTime() : typeof cond.$lt === 'string' ? cond.$lt : Number(cond.$lt);
        if (tv >= tc) return false;
      }
      if ('$in' in cond && Array.isArray(cond.$in)) {
        if (!cond.$in.includes(val)) return false;
      }
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (cond instanceof Date) {
      if (!(val instanceof Date) || val.getTime() !== cond.getTime()) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function createFakeBgMonitoringDb(opts?: { dbStatsBytes?: number; failDbStats?: boolean }) {
  const stores = new Map<string, Array<Record<string, any>>>();
  const counters = new Map<string, number>();

  const getArr = (name: string) => {
    if (!stores.has(name)) stores.set(name, []);
    return stores.get(name)!;
  };

  const applyProjection = (doc: Record<string, any>, projection?: Record<string, number>) => {
    if (!projection || Object.keys(projection).length === 0) return structuredClone(doc);
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(projection)) {
      if (v === 1 && k in doc) out[k] = structuredClone(doc[k]);
    }
    return out;
  };

  const db = {
    async command(cmd: Record<string, unknown>) {
      if (cmd.dbStats) {
        if (opts?.failDbStats) throw new Error('unauthorized');
        return { dataSize: opts?.dbStatsBytes ?? 12345, indexSize: 6789, collections: 47 };
      }
      return { ok: 1 };
    },
    collection(name: string) {
      return {
        async countDocuments(filter: Record<string, any> = {}) {
          return getArr(name).filter((d) => matchesFilter(d, filter)).length;
        },
        find(filter: Record<string, any> = {}, findOpts?: { projection?: Record<string, number> }) {
          let rows = getArr(name).filter((d) => matchesFilter(d, filter));
          const cursor: any = {
            sort(spec: Record<string, number>) {
              const entries = Object.entries(spec);
              rows = rows.slice().sort((a, b) => {
                for (const [f, dir] of entries) {
                  const av = a[f] instanceof Date ? a[f].getTime() : a[f] ?? 0;
                  const bv = b[f] instanceof Date ? b[f].getTime() : b[f] ?? 0;
                  if (av < bv) return dir < 0 ? 1 : -1;
                  if (av > bv) return dir < 0 ? -1 : 1;
                }
                return 0;
              });
              return cursor;
            },
            limit(n: number) {
              rows = rows.slice(0, n);
              return cursor;
            },
            async toArray() {
              return rows.map((r) => applyProjection(r, findOpts?.projection));
            },
          };
          return cursor;
        },
        async findOne(filter: Record<string, any> = {}, findOpts?: { projection?: Record<string, number> }) {
          const hit = getArr(name).find((d) => matchesFilter(d, filter));
          return hit ? applyProjection(hit, findOpts?.projection) : null;
        },
        async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>) {
          if (name === MONGO_COLLECTIONS.counters) {
            const key = String(filter._id);
            const next = (counters.get(key) || 0) + Number(update.$inc?.seq || 1);
            counters.set(key, next);
            return { _id: key, seq: next };
          }
          return null;
        },
        async insertOne(doc: Record<string, any>) {
          getArr(name).push(structuredClone(doc));
          return { insertedId: doc.id };
        },
        async updateOne(
          filter: Record<string, any>,
          update: Record<string, any>,
          updateOpts?: { upsert?: boolean }
        ) {
          const arr = getArr(name);
          let target = arr.find((d) => matchesFilter(d, filter));
          if (!target) {
            if (!updateOpts?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            target = {};
            if (update.$setOnInsert) Object.assign(target, structuredClone(update.$setOnInsert));
            arr.push(target);
          }
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              target[k] = Number(target[k] ?? 0) + Number(v);
            }
          }
          if (update.$max) {
            for (const [k, v] of Object.entries(update.$max)) {
              target[k] = Math.max(Number(target[k] ?? 0), Number(v));
            }
          }
          if (update.$set) {
            Object.assign(target, structuredClone(update.$set));
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
        async deleteMany(filter: Record<string, any>) {
          const arr = getArr(name);
          const before = arr.length;
          const kept = arr.filter((d) => !matchesFilter(d, filter));
          stores.set(name, kept);
          return { deletedCount: before - kept.length };
        },
      };
    },
  } as unknown as Db;

  return { db, stores };
}

describe('Background Monitoring MongoDB Parity (offline fake Db)', () => {
  it('merges hourly route rollups, latency histograms, max latency, and vitals atomically', async () => {
    const fake = createFakeBgMonitoringDb();
    const bucketHour = new Date('2026-12-24T12:00:00.000Z');

    const first = await upsertTelemetryRollupMongo(
      {
        environment: 'preview',
        bucketHour,
        kind: 'api',
        routeKey: '/api/catalog',
        method: 'GET',
        hitCount: 10,
        error4xx: 1,
        error5xx: 0,
        timeoutCount: 0,
        latencySumMs: 400,
        latencyMaxMs: 90,
        latencyBuckets: [2, 5, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        bytesIn: 1000,
        bytesOut: 25000,
        vitalsTtfbSamples: 0,
        vitalsTtfbSumMs: 0,
        vitalsFcpSamples: 0,
        vitalsFcpSumMs: 0,
        vitalsLcpSamples: 0,
        vitalsLcpSumMs: 0,
        vitalsInpSamples: 0,
        vitalsInpSumMs: 0,
        vitalsLoadSamples: 0,
        vitalsLoadSumMs: 0,
      },
      { db: fake.db }
    );
    assert.equal(first.merged, false);

    const second = await upsertTelemetryRollupMongo(
      {
        environment: 'preview',
        bucketHour,
        kind: 'api',
        routeKey: '/api/catalog',
        method: 'GET',
        hitCount: 5,
        error4xx: 0,
        error5xx: 1,
        timeoutCount: 0,
        latencySumMs: 600,
        latencyMaxMs: 220,
        latencyBuckets: [1, 1, 2, 0, 1, 0, 0, 0, 0, 0, 0, 0],
        bytesIn: 500,
        bytesOut: 12000,
        vitalsTtfbSamples: 2,
        vitalsTtfbSumMs: 140,
        vitalsFcpSamples: 0,
        vitalsFcpSumMs: 0,
        vitalsLcpSamples: 0,
        vitalsLcpSumMs: 0,
        vitalsInpSamples: 0,
        vitalsInpSumMs: 0,
        vitalsLoadSamples: 0,
        vitalsLoadSumMs: 0,
      },
      { db: fake.db }
    );
    assert.equal(second.merged, true);

    const rows = fake.stores.get(MONGO_COLLECTIONS.monitoringTelemetryRollups)!;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hitCount, 15);
    assert.equal(rows[0].error4xx, 1);
    assert.equal(rows[0].error5xx, 1);
    assert.equal(rows[0].latencySumMs, 1000);
    assert.equal(rows[0].latencyMaxMs, 220);
    assert.deepEqual(rows[0].latencyBuckets.slice(0, 5), [3, 6, 5, 0, 1]);
    assert.equal(rows[0].bytesIn, 1500);
    assert.equal(rows[0].bytesOut, 37000);
    assert.equal(rows[0].vitalsTtfbSamples, 2);
    assert.equal(rows[0].vitalsTtfbSumMs, 140);
  });

  it('accumulates daily user usage per environment, userId, and IST date', async () => {
    const fake = createFakeBgMonitoringDb();
    const r1 = await upsertUserDailyUsageMongo(
      {
        environment: 'preview',
        userId: 7,
        usageDate: '2026-12-24',
        apiRequests: 10,
        errorRequests: 1,
        bytesIn: 200,
        bytesOut: 4000,
        handlerDurationMs: 150,
      },
      { db: fake.db }
    );
    const r2 = await upsertUserDailyUsageMongo(
      {
        environment: 'preview',
        userId: 7,
        usageDate: '2026-12-24',
        apiRequests: 5,
        errorRequests: 0,
        bytesIn: 100,
        bytesOut: 1500,
        handlerDurationMs: 75,
      },
      { db: fake.db }
    );
    assert.equal(r1.merged, false);
    assert.equal(r2.merged, true);

    const rows = fake.stores.get(MONGO_COLLECTIONS.monitoringUserDailyUsage)!;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].apiRequests, 15);
    assert.equal(rows[0].errorRequests, 1);
    assert.equal(rows[0].bytesIn, 300);
    assert.equal(rows[0].bytesOut, 5500);
    assert.equal(rows[0].handlerDurationMs, 225);
  });

  it('collects snapshot context with Primary Super Admin shield and handles restricted dbStats gracefully', async () => {
    const fake = createFakeBgMonitoringDb({ failDbStats: true });
    const now = new Date();
    await fake.db.collection(MONGO_COLLECTIONS.users).insertOne({
      id: 1,
      email: 'personal.shubham1872@gmail.com',
    });
    await fake.db.collection(MONGO_COLLECTIONS.users).insertOne({
      id: 2,
      email: 'student@example.com',
    });
    await fake.db.collection(MONGO_COLLECTIONS.userActivitySessions).insertOne({
      id: 1,
      userId: 1,
      lastSeenAt: now,
    });
    await fake.db.collection(MONGO_COLLECTIONS.userActivitySessions).insertOne({
      id: 2,
      userId: 2,
      lastSeenAt: now,
    });
    await fake.db.collection(MONGO_COLLECTIONS.contentFiles).insertOne({
      id: 1,
      storageProvider: 's3',
      sizeBytes: 4096,
    });
    await fake.db.collection(MONGO_COLLECTIONS.contentFiles).insertOne({
      id: 2,
      storageProvider: 'local',
      sizeBytes: 9999,
    });

    const ctx = await getSnapshotTelemetryContextMongo(
      { superAdminEmails: ['personal.shubham1872@gmail.com'], now },
      { db: fake.db }
    );
    assert.equal(ctx.activeUsersCount, 1);
    assert.equal(ctx.dbSizeBytes, null);
    assert.equal(ctx.dbActiveConns, null);
    assert.equal(ctx.tigrisTrackedBytes, 4096);

    const saved = await recordSystemSnapshotMongo(
      {
        environment: 'preview',
        recordedAt: now,
        processCpuPct: 12.3,
        processRssBytes: 100_000,
        processHeapUsedBytes: 50_000,
        processHeapTotalBytes: 80_000,
        processHeapLimitBytes: 512_000,
        eventLoopP95Ms: 4.5,
        containerMemUsedBytes: null,
        containerMemLimitBytes: null,
        activeUsersCount: ctx.activeUsersCount,
        apiReqPerMin: 20,
        apiAvgMs: 30,
        apiP95Ms: 85,
        apiErrorCount: 0,
        apiBytesIn: 1000,
        apiBytesOut: 9000,
        originStaticBytesOut: 0,
        dbSizeBytes: ctx.dbSizeBytes,
        dbActiveConns: ctx.dbActiveConns,
        tigrisTrackedBytes: ctx.tigrisTrackedBytes,
        tigrisLatencyMs: null,
      },
      { db: fake.db }
    );
    assert.equal(saved.id, 1);
  });

  it('triggers, escalates, and auto-resolves alert rules without resolving acknowledged events', async () => {
    const fake = createFakeBgMonitoringDb();

    // 1. Trigger warning (CPU 80 >= 75)
    const r1 = await evaluateAlertRulesMongo(
      'preview',
      { process_cpu_pct: 80 },
      { db: fake.db }
    );
    assert.equal(r1.triggered.length, 1);
    assert.equal(r1.triggered[0].severity, 'warning');

    // 2. Escalate to critical (CPU 95 >= 90)
    const r2 = await evaluateAlertRulesMongo(
      'preview',
      { process_cpu_pct: 95 },
      { db: fake.db }
    );
    assert.equal(r2.escalated.length, 1);
    assert.equal(fake.stores.get(MONGO_COLLECTIONS.monitoringAlertEvents)![0].severity, 'critical');

    // 3. Auto-resolve open event when metric recovers (CPU 20 < 75)
    const r3 = await evaluateAlertRulesMongo(
      'preview',
      { process_cpu_pct: 20 },
      { db: fake.db }
    );
    assert.equal(r3.resolved.length, 1);
    assert.equal(fake.stores.get(MONGO_COLLECTIONS.monitoringAlertEvents)![0].status, 'resolved');

    // 4. Trigger again, mark acknowledged, verify recovery does NOT auto-resolve acknowledged alert
    await evaluateAlertRulesMongo('preview', { process_cpu_pct: 82 }, { db: fake.db });
    const events = fake.stores.get(MONGO_COLLECTIONS.monitoringAlertEvents)!;
    events[1].status = 'acknowledged';

    const r4 = await evaluateAlertRulesMongo(
      'preview',
      { process_cpu_pct: 10 },
      { db: fake.db }
    );
    assert.equal(r4.resolved.length, 0);
    assert.equal(events[1].status, 'acknowledged');
  });

  it('runs bounded retention pruning across all 5 monitoring collections and enforces newest-N log cap', async () => {
    const fake = createFakeBgMonitoringDb();
    const now = new Date('2026-12-24T12:00:00.000Z');
    const old8d = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
    const old15d = new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000);
    const old35d = new Date(now.getTime() - 35 * 24 * 60 * 60 * 1000);

    await fake.db.collection(MONGO_COLLECTIONS.monitoringSystemSnapshots).insertOne({ id: 1, environment: 'preview', recordedAt: old8d });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringSystemSnapshots).insertOne({ id: 2, environment: 'preview', recordedAt: now });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringTelemetryRollups).insertOne({ id: 1, environment: 'preview', bucketHour: old35d });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringTelemetryRollups).insertOne({ id: 2, environment: 'preview', bucketHour: now });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringUserDailyUsage).insertOne({ id: 1, environment: 'preview', usageDate: '2026-11-01' });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringUserDailyUsage).insertOne({ id: 2, environment: 'preview', usageDate: '2026-12-24' });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringAlertEvents).insertOne({ id: 1, environment: 'preview', status: 'resolved', resolvedAt: old35d });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringAlertEvents).insertOne({ id: 2, environment: 'preview', status: 'open', resolvedAt: null });

    // Logs: 1 expired (>14d) + 3 fresh (keep newest 2)
    await fake.db.collection(MONGO_COLLECTIONS.monitoringLogs).insertOne({ id: 1, environment: 'preview', createdAt: old15d });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringLogs).insertOne({ id: 2, environment: 'preview', createdAt: new Date(now.getTime() - 3000) });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringLogs).insertOne({ id: 3, environment: 'preview', createdAt: new Date(now.getTime() - 2000) });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringLogs).insertOne({ id: 4, environment: 'preview', createdAt: new Date(now.getTime() - 1000) });

    const res = await runMonitoringRetentionCleanupMongo(
      'preview',
      { now, maxLogsToKeep: 2 },
      { db: fake.db }
    );
    assert.deepEqual(res.deleted, {
      snapshots: 1,
      rollups: 1,
      userDaily: 1,
      alerts: 1,
      logs: 2,
    });
    assert.equal(res.totalLogs, 2);
    assert.equal(res.backlogDetected, false);
    assert.equal(res.shouldThrottleInfoLogs, false);
  });

  it('routes monitoring library snapshot, flush, and retention helpers to MongoDB without touching PostgreSQL', async () => {
    const prevEnv = process.env.MONITORING_ENV;
    process.env.MONITORING_ENV = 'preview';
    try {
      let snapshotCalled = false;
      let evalCalled = false;
      await captureAndPersistSnapshot({
        getMongoContextFn: async () => ({
          activeUsersCount: 3,
          dbSizeBytes: 50_000,
          dbActiveConns: null,
          tigrisTrackedBytes: 1024,
        }),
        recordMongoSnapshotFn: async (doc) => {
          snapshotCalled = true;
          assert.equal(doc.environment, 'preview');
          assert.equal(doc.activeUsersCount, 3);
          assert.equal(doc.dbSizeBytes, 50_000);
          return { id: 1 };
        },
        evaluateMongoRulesFn: async () => {
          evalCalled = true;
          return { triggered: [], escalated: [], resolved: [] };
        },
      });
      assert.equal(snapshotCalled, true);
      assert.equal(evalCalled, true);

      const ret = await runMonitoringRetentionCleanup({
        runMongoRetentionFn: async () => ({
          deleted: { snapshots: 2, rollups: 0, userDaily: 0, alerts: 0, logs: 1 },
          expSnapsRemaining: 0,
          totalLogs: 10,
          backlogDetected: false,
          shouldThrottleInfoLogs: false,
        }),
      });
      assert.equal(ret.skipped, false);
      assert.equal(ret.deleted.snapshots, 2);

      // Smoke check empty flushers return 0 cleanly in Mongo mode
      assert.equal(await flushRollupBuffers(), 0);
      assert.equal(await flushUserDailyBuffers(), 0);
    } finally {
      stopMonitoringCollector();
      if (prevEnv === undefined) delete process.env.MONITORING_ENV;
      else process.env.MONITORING_ENV = prevEnv;
    }
  });

  it('produces an accurate offline fresh-staging verification plan without claiming live Atlas checks', () => {
    const plan = buildFreshStagingVerificationPlan();
    assert.equal(plan.targetDatabase, 'scholarpress_staging');
    assert.equal(plan.backupStatus, 'SKIPPED_NO_FREE_BACKUP');
    assert.equal(plan.liveAtlasConnection, 'NOT_TESTED');
    assert.equal(plan.liveStagingWrites, 'NOT_EXECUTED_REQUIRES_APPROVAL');
    assert.equal(plan.offlineStructuralChecks.collectionsRegistered, 47);
    assert.equal(plan.offlineStructuralChecks.validatorsRegistered, 32);
    assert.equal(plan.offlineStructuralChecks.indexesRegistered, 163);
    assert.equal(plan.offlineStructuralChecks.pgOnlyMonitoringReturnsRemaining, 0);
    assert.equal(plan.offlineStructuralChecks.allChecksPass, true);
    assert.equal(plan.checklist.length, 12);
  });
});
