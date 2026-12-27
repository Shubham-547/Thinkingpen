import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Db } from 'mongodb';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MongoConfigError } from '../config.ts';
import { getAllBackendModes, getMonitoringDbBackend } from '../mode.ts';
import {
  buildPublicHealthReport,
  isMongoMonitoringUnavailableError,
  listMonitoringLogsMongo,
  listUserActivitySessionsMongo,
  listUserDailyVisitsMongo,
  MonitoringUnavailableError,
  recordMonitoringLogMongo,
  recordUserActivityHeartbeatMongo,
} from './monitoring.ts';

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    const val = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$gte' in cond) {
        const tv = val instanceof Date ? val.getTime() : Number(val);
        const tc = cond.$gte instanceof Date ? cond.$gte.getTime() : Number(cond.$gte);
        if (tv < tc) return false;
      }
      if ('$lte' in cond) {
        const tv = val instanceof Date ? val.getTime() : Number(val);
        const tc = cond.$lte instanceof Date ? cond.$lte.getTime() : Number(cond.$lte);
        if (tv > tc) return false;
      }
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function createMockMonitoringDb() {
  const stores = new Map<string, Array<Record<string, any>>>();
  const counters = new Map<string, number>();
  const getArr = (name: string) => {
    if (!stores.has(name)) stores.set(name, []);
    return stores.get(name)!;
  };

  const db = {
    collection(name: string) {
      return {
        find(filter: Record<string, any> = {}) {
          let rows = getArr(name).filter((d) => matches(d, filter));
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
              return structuredClone(rows);
            },
          };
          return cursor;
        },
        async findOne(filter: Record<string, any> = {}) {
          const hit = getArr(name).find((d) => matches(d, filter));
          return hit ? structuredClone(hit) : null;
        },
        async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>) {
          if (name === MONGO_COLLECTIONS.counters) {
            const key = String(filter._id);
            const next = (counters.get(key) || 0) + (update.$inc?.seq || 1);
            counters.set(key, next);
            return { _id: key, seq: next };
          }
          return null;
        },
        async insertOne(doc: Record<string, any>) {
          getArr(name).push(structuredClone(doc));
          return { insertedId: doc.id };
        },
        async updateOne(filter: Record<string, any>, update: Record<string, any>, opts?: { upsert?: boolean }) {
          const arr = getArr(name);
          const idx = arr.findIndex((d) => matches(d, filter));
          if (idx === -1) {
            if (!opts?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            const created: Record<string, any> = {};
            if (update.$setOnInsert) Object.assign(created, structuredClone(update.$setOnInsert));
            if (update.$set) Object.assign(created, structuredClone(update.$set));
            if (update.$inc) {
              for (const [k, v] of Object.entries(update.$inc)) {
                created[k] = Number(created[k] ?? 0) + Number(v);
              }
            }
            arr.push(created);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
          }
          const target = arr[idx];
          if (update.$set) Object.assign(target, structuredClone(update.$set));
          if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
              target[k] = Number(target[k] ?? 0) + Number(v);
            }
          }
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    },
  } as unknown as Db;

  return { db, getArr };
}

describe('Monitoring & Server MongoDB Repository (4E)', () => {
  it('enforces MongoDB-only monitoring backend mode across all 10 modules', () => {
    assert.throws(() => getMonitoringDbBackend({}));
    assert.throws(() => getMonitoringDbBackend({ DB_BACKEND: 'postgres' }));

    const allMongo = { DB_BACKEND: 'mongodb' };
    assert.equal(getMonitoringDbBackend(allMongo), 'mongodb');
    assert.equal(getMonitoringDbBackend({ DB_BACKEND: 'mongodb', DB_MONITORING_BACKEND: 'mongodb' }), 'mongodb');
    assert.throws(() => getMonitoringDbBackend({ DB_BACKEND: 'mongodb', DB_MONITORING_BACKEND: 'postgres' }));

    const modes = getAllBackendModes(allMongo);
    assert.equal(Object.keys(modes).length, 10);
    assert.ok(Object.values(modes).every((m) => m === 'mongodb'));
  });

  it('enforces Super Admin privacy shield, atomic daily visits, session continuation, and user isolation', async () => {
    const { db, getArr } = createMockMonitoringDb();
    getArr(MONGO_COLLECTIONS.contents).push({ id: 42, title: 'Notes' });

    const t0 = new Date('2026-06-10T18:45:00.000Z'); // IST: 2026-06-11 00:15:00

    // Super Admin MUST NOT be tracked
    const saRes = await recordUserActivityHeartbeatMongo(
      {
        userId: 1,
        isSuperAdmin: true,
        pagePath: '/admin',
        pageTitle: 'Admin',
        deltaSeconds: 30,
        isNewPage: true,
        sessionId: null,
        contentId: null,
        now: t0,
      },
      { db }
    );
    assert.deepEqual(saRes, { ok: true, tracked: false, sessionId: null });
    assert.equal(getArr(MONGO_COLLECTIONS.userDailyVisits).length, 0);
    assert.equal(getArr(MONGO_COLLECTIONS.userActivitySessions).length, 0);

    // First heartbeat for user 7 (deltaSeconds clamped to 60)
    const hb1 = await recordUserActivityHeartbeatMongo(
      {
        userId: 7,
        isSuperAdmin: false,
        pagePath: '/content/42',
        pageTitle: 'Notes',
        deltaSeconds: 999,
        isNewPage: true,
        sessionId: null,
        contentId: 42,
        now: t0,
      },
      { db }
    );
    assert.equal(hb1.tracked, true);
    assert.ok(hb1.sessionId);

    // Follow-up within 5 minutes continues the same session
    const t1 = new Date(t0.getTime() + 120_000);
    const hb2 = await recordUserActivityHeartbeatMongo(
      {
        userId: 7,
        isSuperAdmin: false,
        pagePath: '/content/42',
        pageTitle: null,
        deltaSeconds: 20,
        isNewPage: false,
        sessionId: hb1.sessionId,
        contentId: null,
        now: t1,
      },
      { db }
    );
    assert.equal(hb2.sessionId, hb1.sessionId);

    // Another user CANNOT hijack user 7's sessionId
    const hbOther = await recordUserActivityHeartbeatMongo(
      {
        userId: 9,
        isSuperAdmin: false,
        pagePath: '/content/42',
        pageTitle: 'Hijack Attempt',
        deltaSeconds: 15,
        isNewPage: false,
        sessionId: hb1.sessionId,
        contentId: 99999, // nonexistent content ignored
        now: t1,
      },
      { db }
    );
    assert.notEqual(hbOther.sessionId, hb1.sessionId);

    // Expired (>5 min) heartbeat creates a new session
    const t2 = new Date(t1.getTime() + 6 * 60_000);
    const hb3 = await recordUserActivityHeartbeatMongo(
      {
        userId: 7,
        isSuperAdmin: false,
        pagePath: '/content/42',
        pageTitle: 'Notes Again',
        deltaSeconds: 10,
        isNewPage: false,
        sessionId: hb1.sessionId,
        contentId: 42,
        now: t2,
      },
      { db }
    );
    assert.notEqual(hb3.sessionId, hb1.sessionId);

    const u7Visits = await listUserDailyVisitsMongo(7, 10, { db });
    assert.equal(u7Visits.length, 1);
    assert.equal(u7Visits[0].visitDate, '2026-06-11'); // IST rollover verified
    assert.equal(u7Visits[0].pageViews, 1);
    assert.equal(u7Visits[0].totalSeconds, 90); // 60 clamped + 20 + 10

    const u7Sessions = await listUserActivitySessionsMongo(7, 10, { db });
    assert.equal(u7Sessions.length, 2);
    const continued = u7Sessions.find((s) => s.id === hb1.sessionId)!;
    assert.equal(continued.durationSeconds, 80);
    assert.equal(continued.pageTitle, 'Notes');
    assert.equal(continued.contentId, 42);

    const u9Sessions = await listUserActivitySessionsMongo(9, 10, { db });
    assert.equal(u9Sessions.length, 1);
    assert.equal(u9Sessions[0].contentId, null);
  });

  it('persists and queries monitoring logs and identifies unavailable errors', async () => {
    const { db } = createMockMonitoringDb();
    const base = new Date('2026-06-11T10:00:00.000Z');
    await recordMonitoringLogMongo(
      {
        environment: 'development',
        severity: 'error',
        category: 'payments',
        code: 'GATEWAY_TIMEOUT',
        message: 'Timeout reaching gateway',
        metaJson: { routeKey: 'POST /api/payments/verify', statusCode: 503, durationMs: 1520 },
        now: base,
      },
      { db }
    );
    await recordMonitoringLogMongo(
      {
        environment: 'development',
        severity: 'info',
        category: 'startup',
        message: 'Server started',
        now: new Date(base.getTime() - 10_000),
      },
      { db }
    );

    const errLogs = await listMonitoringLogsMongo({ severity: 'error', since: base }, { db });
    assert.equal(errLogs.length, 1);
    assert.equal(errLogs[0].category, 'payments');

    assert.equal(isMongoMonitoringUnavailableError(new MonitoringUnavailableError()), true);
    assert.equal(isMongoMonitoringUnavailableError(new MongoConfigError('NOT_CONFIGURED', 'missing uri')), true);
    assert.equal(isMongoMonitoringUnavailableError(new Error('unrelated validation error')), false);
  });

  it('builds minimal secret-free public health reports for MongoDB-only runtime', () => {
    const liveness = buildPublicHealthReport({
      checkDb: false,
      uptimeSec: 12.6,
      requestId: 'req-1',
    });
    assert.equal(liveness.httpStatus, 200);
    assert.equal(liveness.body.ok, true);
    assert.equal(liveness.body.db, undefined);

    const mongoDown = buildPublicHealthReport({
      checkDb: true,
      uptimeSec: 20,
      requestId: 'req-2',
      mongoProbe: { reachable: false, latencyMs: 1500 },
    });
    assert.equal(mongoDown.httpStatus, 503);
    assert.equal(mongoDown.body.ok, false);
    assert.equal(mongoDown.body.status, 'degraded');
    assert.equal(mongoDown.body.db?.engine, 'mongodb');
    assert.equal(mongoDown.body.db?.mongoOk, false);
    const serialized = JSON.stringify(mongoDown.body);
    assert.ok(!serialized.includes('mongodb+srv'));
    assert.ok(!serialized.includes('databaseName'));
    assert.ok(!serialized.includes('errorCategory'));

    const allHealthy = buildPublicHealthReport({
      checkDb: true,
      uptimeSec: 40.2,
      requestId: 'req-4',
      mongoProbe: { reachable: true, latencyMs: 8.4 },
    });
    assert.equal(allHealthy.httpStatus, 200);
    assert.equal(allHealthy.body.status, 'healthy');
    assert.equal(allHealthy.body.db?.engine, 'mongodb');
    assert.equal(allHealthy.body.db?.mongoOk, true);
    assert.equal(allHealthy.body.db?.latencyMs, 8);
  });
});
