import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import type { Db } from 'mongodb';
import {
  bootstrapFreshMongoDatabase,
  DEFAULT_MONGO_ALERT_RULES,
  DEFAULT_MONGO_CURRICULUM_TAXONOMY,
  DEFAULT_MONGO_SETTINGS,
} from './bootstrap.ts';
import { ALL_MONGO_COLLECTION_NAMES, MONGO_COLLECTIONS } from './collections.ts';
import { MONGO_INDEX_DEFINITIONS } from './indexes.ts';
import { MONGO_VALIDATORS } from './validators.ts';
import {
  acknowledgeMonitoringAlertMongo,
  getMonitoringCapacityStatsMongo,
  getMonitoringNetworkMongo,
  getMonitoringOverviewMongo,
  getMonitoringPerformanceMongo,
  getMonitoringResourcesMongo,
  getMonitoringServicesSummaryMongo,
  getMonitoringStorageStatsMongo,
  getMonitoringUsersMongo,
  listMonitoringAlertsMongo,
  resolveMonitoringAlertMongo,
  updateMonitoringAlertRuleMongo,
} from './repositories/monitoring.ts';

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
      if ('$lte' in cond) {
        const tv = val instanceof Date ? val.getTime() : typeof val === 'string' ? val : Number(val);
        const tc = cond.$lte instanceof Date ? cond.$lte.getTime() : typeof cond.$lte === 'string' ? cond.$lte : Number(cond.$lte);
        if (tv > tc) return false;
      }
      if ('$in' in cond && Array.isArray(cond.$in)) {
        if (!cond.$in.includes(val)) return false;
      }
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function applyProjection(doc: Record<string, any>, projection?: Record<string, number>) {
  if (!projection || Object.keys(projection).length === 0) return structuredClone(doc);
  const keys = Object.keys(projection);
  const isExclusion = keys.every((k) => projection[k] === 0);
  if (isExclusion) {
    const copy = structuredClone(doc);
    for (const k of keys) delete copy[k];
    return copy;
  }
  const out: Record<string, any> = {};
  for (const k of keys) {
    if (projection[k] === 1 && k in doc) {
      out[k] = structuredClone(doc[k]);
    }
  }
  return out;
}

function createFullFakeMongoDb(options?: { collModError?: Error & { code?: number } }) {
  const stores = new Map<string, Array<Record<string, any>>>();
  const createdCollections = new Set<string>();
  const validatorsApplied = new Map<string, Record<string, unknown>>();
  const validatorOptions = new Map<
    string,
    { validator?: Record<string, unknown>; validationLevel?: string; validationAction?: string }
  >();
  const collModCalls: string[] = [];
  const indexesCreated = new Map<string, Array<{ keys: Record<string, unknown>; options?: Record<string, unknown> }>>();

  const getArr = (name: string) => {
    if (!stores.has(name)) stores.set(name, []);
    return stores.get(name)!;
  };

  const getCounterDoc = (id: string) => {
    const arr = getArr(MONGO_COLLECTIONS.counters);
    let doc = arr.find((d) => d._id === id);
    if (!doc) {
      doc = { _id: id, seq: 0, updatedAt: new Date() };
      arr.push(doc);
    }
    return doc;
  };

  const db = {
    listCollections(_filter?: Record<string, unknown>, opts?: { nameOnly?: boolean }) {
      return {
        async toArray() {
          return Array.from(createdCollections).map((name) =>
            opts?.nameOnly
              ? { name }
              : { name, options: structuredClone(validatorOptions.get(name) ?? {}) }
          );
        },
      };
    },
    async createCollection(
      name: string,
      opts?: { validator?: Record<string, unknown>; validationLevel?: string; validationAction?: string }
    ) {
      createdCollections.add(name);
      getArr(name);
      if (opts?.validator) {
        validatorsApplied.set(name, opts.validator);
        validatorOptions.set(name, {
          validator: structuredClone(opts.validator),
          validationLevel: opts.validationLevel ?? 'strict',
          validationAction: opts.validationAction ?? 'error',
        });
      }
    },
    async command(cmd: Record<string, unknown>) {
      if (typeof cmd.collMod === 'string' && cmd.validator) {
        collModCalls.push(cmd.collMod);
        if (options?.collModError) {
          throw options.collModError;
        }
        validatorsApplied.set(cmd.collMod, cmd.validator as Record<string, unknown>);
        validatorOptions.set(cmd.collMod, {
          validator: structuredClone(cmd.validator as Record<string, unknown>),
          validationLevel: (cmd.validationLevel as string) ?? 'strict',
          validationAction: (cmd.validationAction as string) ?? 'error',
        });
      }
      return { ok: 1 };
    },
    collection(name: string) {
      return {
        async createIndex(keys: Record<string, unknown>, options?: Record<string, unknown>) {
          const list = indexesCreated.get(name) ?? [];
          list.push({ keys, options });
          indexesCreated.set(name, list);
          return String(options?.name || 'idx');
        },
        aggregate() {
          return {
            async toArray() {
              // Preflight duplicate check returns empty on fresh/unique data
              return [];
            },
          };
        },
        async countDocuments(filter: Record<string, any> = {}) {
          return getArr(name).filter((d) => matchesFilter(d, filter)).length;
        },
        find(filter: Record<string, any> = {}, opts?: { projection?: Record<string, number> }) {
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
              return rows.map((r) => applyProjection(r, opts?.projection));
            },
          };
          return cursor;
        },
        async findOne(filter: Record<string, any> = {}, opts?: { projection?: Record<string, number> }) {
          const hit = getArr(name).find((d) => matchesFilter(d, filter));
          return hit ? applyProjection(hit, opts?.projection) : null;
        },
        async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>) {
          if (name === MONGO_COLLECTIONS.counters) {
            const doc = getCounterDoc(String(filter._id));
            doc.seq = Number(doc.seq || 0) + Number(update.$inc?.seq || 1);
            doc.updatedAt = update.$set?.updatedAt ?? new Date();
            return structuredClone(doc);
          }
          return null;
        },
        async insertOne(doc: Record<string, any>) {
          getArr(name).push(structuredClone(doc));
          return { insertedId: doc.id ?? doc._id };
        },
        async updateOne(
          filter: Record<string, any>,
          update: Record<string, any>,
          opts?: { upsert?: boolean }
        ) {
          const arr = getArr(name);
          const idx = arr.findIndex((d) => matchesFilter(d, filter));
          if (idx === -1) {
            if (!opts?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            const created: Record<string, any> = {};
            if (filter._id !== undefined) created._id = filter._id;
            if (filter.key !== undefined) created.key = filter.key;
            if (update.$setOnInsert) Object.assign(created, structuredClone(update.$setOnInsert));
            if (update.$set) Object.assign(created, structuredClone(update.$set));
            arr.push(created);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
          }
          const target = arr[idx];
          if (update.$set) Object.assign(target, structuredClone(update.$set));
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    },
  } as unknown as Db;

  return { db, stores, createdCollections, validatorsApplied, validatorOptions, collModCalls, indexesCreated };
}

describe('Fresh MongoDB Bootstrap (offline fake Db)', () => {
  it('defaults to dryRun: true and mutates nothing', async () => {
    const fake = createFullFakeMongoDb();
    const res = await bootstrapFreshMongoDatabase({ db: fake.db, monitoringEnv: 'preview' });

    assert.equal(res.dryRun, true);
    assert.equal(res.totalCollectionsRegistered, ALL_MONGO_COLLECTION_NAMES.length);
    assert.equal(res.validatorsApplied.length, MONGO_VALIDATORS.length);
    assert.equal(res.validatorsUnchanged.length, 0);
    assert.equal(res.indexesEnsured.length, MONGO_INDEX_DEFINITIONS.length);
    assert.equal(fake.createdCollections.size, 0);
    assert.equal(fake.validatorsApplied.size, 0);
    assert.equal(fake.indexesCreated.size, 0);
    assert.equal(fake.collModCalls.length, 0);
  });

  it('initializes all 47 collections, 32 validators, 163 indexes, counters, and baseline seeds idempotently with zero collMod calls on unchanged second run', async () => {
    const fake = createFullFakeMongoDb();
    const expectedSubjects = DEFAULT_MONGO_CURRICULUM_TAXONOMY.reduce((sum, c) => sum + c.subjects.length, 0);

    const first = await bootstrapFreshMongoDatabase({
      db: fake.db,
      dryRun: false,
      monitoringEnv: 'preview',
    });

    assert.equal(first.dryRun, false);
    assert.equal(fake.createdCollections.size, 47);
    assert.equal(fake.validatorsApplied.size, 32);
    assert.equal(first.validatorsApplied.length, 32);
    assert.equal(first.validatorsUnchanged.length, 0);
    assert.equal(fake.collModCalls.length, 0);
    assert.equal(
      Array.from(fake.indexesCreated.values()).reduce((sum, list) => sum + list.length, 0),
      163
    );
    assert.equal(first.countersInitialized, ALL_MONGO_COLLECTION_NAMES.length - 2);
    assert.equal(first.settingsSeeded, DEFAULT_MONGO_SETTINGS.length);
    assert.equal(first.categoriesCreated, 7);
    assert.equal(first.subjectsCreated, expectedSubjects);
    assert.equal(first.alertRulesCreated, DEFAULT_MONGO_ALERT_RULES.length);

    // Customize an admin setting and bump a counter to verify idempotency never clobbers data
    const settings = fake.stores.get(MONGO_COLLECTIONS.adminSettings)!;
    const siteName = settings.find((s) => s.key === 'site_name')!;
    siteName.value = 'Custom ScholarPress';

    const counters = fake.stores.get(MONGO_COLLECTIONS.counters)!;
    const usersCounter = counters.find((c) => c._id === MONGO_COLLECTIONS.users)!;
    usersCounter.seq = 42;

    const second = await bootstrapFreshMongoDatabase({
      db: fake.db,
      dryRun: false,
      monitoringEnv: 'preview',
    });

    assert.equal(fake.collModCalls.length, 0);
    assert.equal(second.validatorsUnchanged.length, 32);
    assert.equal(second.validatorsApplied.length, 0);
    assert.equal(second.categoriesCreated, 0);
    assert.equal(second.subjectsCreated, 0);
    assert.equal(second.alertRulesCreated, 0);
    assert.equal(siteName.value, 'Custom ScholarPress');
    assert.equal(usersCounter.seq, 42);
  });

  it('calls collMod when an existing validator has drifted', async () => {
    const fake = createFullFakeMongoDb();
    await bootstrapFreshMongoDatabase({
      db: fake.db,
      dryRun: false,
      monitoringEnv: 'preview',
    });

    // Simulate validator drift on one collection
    fake.validatorOptions.set(MONGO_COLLECTIONS.users, {
      validator: { $jsonSchema: { bsonType: 'object', required: ['id'] } },
      validationLevel: 'strict',
      validationAction: 'error',
    });

    const second = await bootstrapFreshMongoDatabase({
      db: fake.db,
      dryRun: false,
      monitoringEnv: 'preview',
    });

    assert.deepEqual(fake.collModCalls, [MONGO_COLLECTIONS.users]);
    assert.deepEqual(second.validatorsApplied, [MONGO_COLLECTIONS.users]);
    assert.equal(second.validatorsUnchanged.length, 31);
  });

  it('throws a clear error mentioning collection and collMod on unauthorized code 13', async () => {
    const authErr = Object.assign(new Error('not authorized on scholarpress_staging to execute command'), {
      code: 13,
    });
    const fake = createFullFakeMongoDb({ collModError: authErr });
    await bootstrapFreshMongoDatabase({
      db: fake.db,
      dryRun: false,
      monitoringEnv: 'preview',
    });

    // Simulate drift on categories so collMod is required
    fake.validatorOptions.set(MONGO_COLLECTIONS.categories, {
      validator: { $jsonSchema: { bsonType: 'object', required: ['id'] } },
      validationLevel: 'moderate',
      validationAction: 'error',
    });

    await assert.rejects(
      () =>
        bootstrapFreshMongoDatabase({
          db: fake.db,
          dryRun: false,
          monitoringEnv: 'preview',
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return msg.includes(MONGO_COLLECTIONS.categories) && msg.includes('collMod');
      }
    );
    assert.deepEqual(fake.collModCalls, [MONGO_COLLECTIONS.categories]);
  });
});

describe('MongoDB Monitoring Parity Repositories (offline fake Db)', () => {
  it('supports alert listing, rule threshold validation, acknowledge, resolve, and audit logs', async () => {
    const fake = createFullFakeMongoDb();
    const now = new Date();

    // Seed two alert events across environments
    await fake.db.collection(MONGO_COLLECTIONS.monitoringAlertEvents).insertOne({
      id: 1,
      environment: 'preview',
      ruleKey: 'process_cpu_high',
      severity: 'warning',
      status: 'open',
      metricValue: 81.2,
      thresholdValue: 75,
      message: 'High CPU',
      createdAt: now,
    });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringAlertEvents).insertOne({
      id: 2,
      environment: 'production',
      ruleKey: 'api_error_rate_high',
      severity: 'critical',
      status: 'open',
      metricValue: 25,
      thresholdValue: 20,
      message: 'High 5xx',
      createdAt: now,
    });

    const listRes = await listMonitoringAlertsMongo('preview', 'all', { db: fake.db });
    assert.equal(listRes.rules.length, 7);
    assert.equal(listRes.events.length, 1);
    assert.deepEqual(listRes.counts, { open: 1, acknowledged: 0, resolved: 0 });

    const invalidRule = await updateMonitoringAlertRuleMongo(
      { env: 'preview', ruleKey: 'process_cpu_high', warningThreshold: 95, criticalThreshold: 80, actorId: 10 },
      { db: fake.db }
    );
    assert.equal(invalidRule.ok, false);
    if (!invalidRule.ok) assert.equal(invalidRule.status, 400);

    const updatedRule = await updateMonitoringAlertRuleMongo(
      { env: 'preview', ruleKey: 'process_cpu_high', warningThreshold: 70, criticalThreshold: 85, enabled: true, actorId: 10, ipAddress: '127.0.0.1' },
      { db: fake.db }
    );
    assert.equal(updatedRule.ok, true);
    if (updatedRule.ok) {
      assert.equal(updatedRule.rule.warningThreshold, 70);
      assert.equal(updatedRule.rule.criticalThreshold, 85);
    }

    // Cross-environment isolation
    const crossEnv = await acknowledgeMonitoringAlertMongo(
      { env: 'preview', id: 2, actorId: 10 },
      { db: fake.db }
    );
    assert.equal(crossEnv.ok, false);
    if (!crossEnv.ok) assert.equal(crossEnv.status, 404);

    const acked = await acknowledgeMonitoringAlertMongo(
      { env: 'preview', id: 1, actorId: 10 },
      { db: fake.db }
    );
    assert.equal(acked.ok, true);
    if (acked.ok) assert.equal(acked.event.status, 'acknowledged');

    const resolved = await resolveMonitoringAlertMongo(
      { env: 'preview', id: 1, actorId: 10 },
      { db: fake.db }
    );
    assert.equal(resolved.ok, true);
    if (resolved.ok) assert.equal(resolved.event.status, 'resolved');

    const ackResolved = await acknowledgeMonitoringAlertMongo(
      { env: 'preview', id: 1, actorId: 10 },
      { db: fake.db }
    );
    assert.equal(ackResolved.ok, false);
    if (!ackResolved.ok) assert.equal(ackResolved.status, 400);

    const audits = fake.stores.get(MONGO_COLLECTIONS.auditLogs) ?? [];
    assert.equal(audits.length, 3);
  });

  it('computes overview, resources, users (with Super Admin shield), performance, storage (sizeBytes), network, services, and capacity', async () => {
    const fake = createFullFakeMongoDb();
    const now = new Date();
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const today = now.toISOString().slice(0, 10);

    await fake.db.collection(MONGO_COLLECTIONS.users).insertOne({
      id: 1,
      name: 'Super Admin',
      username: 'superadmin',
      email: 'personal.shubham1872@gmail.com',
      role: 'admin',
      status: 'active',
    });
    await fake.db.collection(MONGO_COLLECTIONS.users).insertOne({
      id: 2,
      name: 'Aarav Verma',
      username: 'aarav',
      email: 'aarav@example.com',
      role: 'creator',
      status: 'active',
    });
    await fake.db.collection(MONGO_COLLECTIONS.contents).insertOne({
      id: 10,
      title: 'Thermodynamics Notes',
      deletedAt: null,
    });
    await fake.db.collection(MONGO_COLLECTIONS.contentFiles).insertOne({
      id: 100,
      contentId: 10,
      sizeBytes: 2048,
      storageProvider: 'tigris',
    });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringSystemSnapshots).insertOne({
      id: 1,
      environment: 'preview',
      recordedAt: now,
      processCpuPct: 24.5,
      processRssBytes: 120_000_000,
      processHeapUsedBytes: 60_000_000,
      processHeapTotalBytes: 90_000_000,
      processHeapLimitBytes: 512_000_000,
      eventLoopP95Ms: 8.2,
      containerMemUsedBytes: null,
      containerMemLimitBytes: null,
      apiReqPerMin: 42,
      apiErrorCount: 1,
      apiAvgMs: 45,
      apiP95Ms: 120,
      activeUsersCount: 5,
      dbSizeBytes: 10_000_000,
    });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringUserDailyUsage).insertOne({
      environment: 'preview',
      usageDate: today,
      userId: 1,
      apiRequests: 999,
      errorRequests: 0,
      bytesIn: 1000,
      bytesOut: 5000,
      handlerDurationMs: 100,
    });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringUserDailyUsage).insertOne({
      environment: 'preview',
      usageDate: today,
      userId: 2,
      apiRequests: 50,
      errorRequests: 2,
      bytesIn: 400,
      bytesOut: 8000,
      handlerDurationMs: 250,
    });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringTelemetryRollups).insertOne({
      environment: 'preview',
      bucketHour: now,
      kind: 'api',
      method: 'GET',
      routeKey: '/api/catalog',
      hitCount: 100,
      error4xx: 2,
      error5xx: 1,
      timeoutCount: 0,
      latencySumMs: 4000,
      latencyMaxMs: 320,
      bytesIn: 12000,
      bytesOut: 340000,
      latencyBuckets: [20, 30, 30, 15, 5, 0, 0, 0, 0, 0, 0, 0],
    });
    await fake.db.collection(MONGO_COLLECTIONS.monitoringLogs).insertOne({
      id: 1,
      environment: 'preview',
      severity: 'error',
      service: 'express-api',
      category: 'http',
      code: 'E_FAIL',
      message: 'Sample error',
      createdAt: now,
    });

    const overview = await getMonitoringOverviewMongo('preview', since, { db: fake.db });
    assert.equal(overview.backend, 'mongodb');
    assert.equal(overview.summary.apiReqPerMin, 42);
    assert.equal(overview.summary.recentErrorCount, 1);

    const resources = await getMonitoringResourcesMongo('preview', since, { db: fake.db });
    assert.equal(resources.samples.length, 1);
    assert.equal(resources.samples[0].processCpuPct, 24.5);

    const usersRes = await getMonitoringUsersMongo(
      {
        env: 'preview',
        sinceDate: today,
        superAdminEmails: ['personal.shubham1872@gmail.com'],
      },
      { db: fake.db }
    );
    assert.equal(usersRes.users.length, 1);
    assert.equal(usersRes.users[0].userId, 2);

    const perf = await getMonitoringPerformanceMongo('preview', since, { db: fake.db });
    assert.equal(perf.apiRoutes.length, 1);
    assert.equal(perf.apiRoutes[0].avgMs, 40);
    assert.ok(perf.apiRoutes[0].p95Ms !== null && perf.apiRoutes[0].p95Ms > 0);

    const storage = await getMonitoringStorageStatsMongo({ db: fake.db });
    assert.equal(storage.totalFiles, 1);
    assert.equal(storage.totalBytes, 2048);
    assert.deepEqual(storage.byProvider.tigris, { files: 1, bytes: 2048 });

    const network = await getMonitoringNetworkMongo('preview', since, { db: fake.db });
    assert.equal(network.totalBytesIn, 12000);
    assert.equal(network.totalBytesOut, 340000);

    const services = await getMonitoringServicesSummaryMongo('preview', { db: fake.db });
    assert.equal(services.overallStatus, 'Healthy');
    assert.equal(services.services.length, 3);

    const capacity = await getMonitoringCapacityStatsMongo('preview', { db: fake.db });
    assert.equal(capacity.usersCount, 2);
    assert.equal(capacity.contentsCount, 1);
    assert.equal(capacity.trackedObjectStorageBytes, 2048);
    assert.equal(capacity.growthBytesPerDay, null);
    assert.equal(capacity.estimatedDaysToAtlasM0Cap, null);
  });

  it('removes all MONITORING_OPERATION_PG_ONLY responses from src/routes/monitoring.ts', () => {
    const src = fs.readFileSync('src/routes/monitoring.ts', 'utf8');
    assert.equal(src.includes('MONITORING_OPERATION_PG_ONLY'), false);
    assert.equal(src.includes('sendPgOnlyMonitoringError'), false);
  });
});
