import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Db } from 'mongodb';
import { MONGO_COLLECTIONS } from '../collections.ts';
import { MongoConfigError } from '../config.ts';
import { getAnalyticsDbBackend } from '../mode.ts';
import {
  buildTimeBuckets,
  getAdminOverviewAnalyticsMongo,
  getCreatorAnalyticsOverviewMongo,
  getCreatorAnalyticsPublicationsListMongo,
  getCreatorEarningsAnalyticsMongo,
  getCreatorLikesAnalyticsMongo,
  getCreatorSalesAnalyticsMongo,
  getCreatorViewsAnalyticsMongo,
  getPublicationAnalyticsDetailMongo,
  isMongoAnalyticsUnavailableError,
  resolveCreatorFinanceSnapshotMongo,
} from './analytics.ts';

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, cond] of Object.entries(filter)) {
    const val = doc[k];
    if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
      if ('$in' in cond && (!Array.isArray(cond.$in) || !cond.$in.includes(val))) return false;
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
    } else if (cond === null) {
      if (val !== null && val !== undefined) return false;
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

function createMockAnalyticsDb() {
  const stores = new Map<string, Array<Record<string, any>>>();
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
        async countDocuments(filter: Record<string, any> = {}) {
          return getArr(name).filter((d) => matches(d, filter)).length;
        },
      };
    },
  } as unknown as Db;
  return {
    db,
    seed(name: string, docs: Array<Record<string, any>>) {
      stores.set(name, structuredClone(docs));
    },
  };
}

describe('Analytics Sub-Phase 4C (MOCKED)', () => {
  it('enforces MongoDB-only analytics backend mode', () => {
    assert.throws(() => getAnalyticsDbBackend({} as NodeJS.ProcessEnv));
    assert.equal(getAnalyticsDbBackend({ DB_BACKEND: 'mongodb' } as NodeJS.ProcessEnv), 'mongodb');
    assert.equal(getAnalyticsDbBackend({ DB_BACKEND: 'mongodb', DB_ANALYTICS_BACKEND: 'mongodb' } as NodeJS.ProcessEnv), 'mongodb');
    assert.throws(() => getAnalyticsDbBackend({ DB_BACKEND: 'mongodb', DB_ANALYTICS_BACKEND: 'postgres' } as NodeJS.ProcessEnv));
    assert.throws(() => getAnalyticsDbBackend({ DB_BACKEND: 'mongodb', DB_ANALYTICS_BACKEND: 'invalid' } as NodeJS.ProcessEnv));
    assert.equal(isMongoAnalyticsUnavailableError(new MongoConfigError('NOT_CONNECTED', 'down')), true);
    assert.equal(isMongoAnalyticsUnavailableError(new Error('other')), false);
  });

  it('builds exact IST hourly, daily, and monthly buckets', () => {
    const hourly = buildTimeBuckets({
      rangeKey: 'today',
      rangeLabel: 'Today',
      comparisonLabel: 'vs yesterday',
      startDateYmd: '2026-06-15',
      endDateYmd: '2026-06-15',
      startUtc: new Date('2026-06-14T18:30:00.000Z'),
      endUtc: new Date('2026-06-15T18:29:59.999Z'),
      prevStartUtc: new Date('2026-06-13T18:30:00.000Z'),
      prevEndUtc: new Date('2026-06-14T18:29:59.999Z'),
      bucketMode: 'hourly',
      spanDays: 1,
    });
    assert.equal(hourly.length, 24);
    assert.equal(hourly[0].key, '00:00');
    assert.equal(hourly[23].key, '23:00');

    const daily = buildTimeBuckets({
      rangeKey: '7d',
      rangeLabel: 'Last 7 Days',
      comparisonLabel: 'vs previous period',
      startDateYmd: '2026-06-09',
      endDateYmd: '2026-06-15',
      startUtc: new Date('2026-06-08T18:30:00.000Z'),
      endUtc: new Date('2026-06-15T18:29:59.999Z'),
      prevStartUtc: new Date('2026-06-01T18:30:00.000Z'),
      prevEndUtc: new Date('2026-06-08T18:29:59.999Z'),
      bucketMode: 'daily',
      spanDays: 7,
    });
    assert.equal(daily.length, 7);
    assert.equal(daily[0].key, '2026-06-09');
    assert.equal(daily[6].key, '2026-06-15');

    const monthly = buildTimeBuckets({
      rangeKey: 'this_year',
      rangeLabel: 'This Year',
      comparisonLabel: 'vs prior period',
      startDateYmd: '2026-01-01',
      endDateYmd: '2026-06-15',
      startUtc: new Date('2025-12-31T18:30:00.000Z'),
      endUtc: new Date('2026-06-15T18:29:59.999Z'),
      prevStartUtc: new Date('2025-06-01T18:30:00.000Z'),
      prevEndUtc: new Date('2025-12-31T18:29:59.998Z'),
      bucketMode: 'monthly',
      spanDays: 166,
    });
    assert.equal(monthly.length, 6);
    assert.equal(monthly[0].key, '2026-01');
    assert.equal(monthly[5].key, '2026-06');
  });

  it('computes creator overview/views/likes/sales/earnings/detail/list with IST boundaries, deduped events, and excludes refunded/failed sales', async () => {
    const env = createMockAnalyticsDb();
    env.seed(MONGO_COLLECTIONS.categories, [{ id: 1, name: 'Physics' }]);
    env.seed(MONGO_COLLECTIONS.subjects, [{ id: 2, name: 'Mechanics' }]);
    env.seed(MONGO_COLLECTIONS.contents, [
      {
        id: 10,
        creatorId: 99,
        categoryId: 1,
        subjectId: 2,
        title: 'Quantum Notes',
        slug: 'quantum-notes',
        contentType: 'notes',
        isFree: false,
        pricePaise: 20000,
        status: 'approved',
        viewsCount: 5,
        likesCount: 2,
        downloadsCount: 1,
        purchasesCount: 1,
        avgRatingHundredths: 450,
        reviewsCount: 1,
        deletedAt: null,
        createdAt: new Date('2026-06-01T00:00:00Z'),
      },
      {
        id: 11,
        creatorId: 100, // another creator — must NOT leak
        title: 'Other Creator Doc',
        slug: 'other-doc',
        contentType: 'notes',
        isFree: true,
        pricePaise: 0,
        status: 'approved',
        viewsCount: 99,
        deletedAt: null,
        createdAt: new Date('2026-06-01T00:00:00Z'),
      },
    ]);
    // Event at 2026-06-14T19:00:00Z is 2026-06-15 00:30 IST!
    env.seed(MONGO_COLLECTIONS.contentViewEvents, [
      { id: 1, contentId: 10, visitorHash: 'v1', referrerSource: 'google.com', createdAt: new Date('2026-06-14T19:00:00Z') },
      { id: 1, contentId: 10, visitorHash: 'v1', referrerSource: 'google.com', createdAt: new Date('2026-06-14T19:00:00Z') }, // duplicate
      { id: 2, contentId: 10, userId: 5, createdAt: new Date('2026-06-15T10:00:00Z') },
      { id: 3, contentId: 10, visitorHash: 'v1', createdAt: new Date('2026-06-10T10:00:00Z') }, // previous window
    ]);
    env.seed(MONGO_COLLECTIONS.likes, [
      { id: 1, contentId: 10, userId: 5, createdAt: new Date('2026-06-15T06:00:00Z') },
    ]);
    env.seed(MONGO_COLLECTIONS.contentDownloads, [
      { id: 1, contentId: 10, userId: 5, createdAt: new Date('2026-06-15T07:00:00Z') },
    ]);
    env.seed(MONGO_COLLECTIONS.reviews, [
      { id: 1, contentId: 10, userId: 5, rating: 5, isHidden: false },
      { id: 2, contentId: 10, userId: 6, rating: 1, isHidden: true }, // excluded
    ]);
    env.seed(MONGO_COLLECTIONS.creatorWallets, [
      { creatorId: 99, totalEarningsPaise: 18000, availableBalancePaise: 18000, pendingEarningsPaise: 0, withdrawnAmountPaise: 0 },
    ]);
    env.seed(MONGO_COLLECTIONS.creatorProfiles, [
      { userId: 99, displayName: 'Prof X', customCommissionRateBps: null, totalSales: 1, followerCount: 10 },
    ]);
    env.seed(MONGO_COLLECTIONS.adminSettings, [{ key: 'default_commission_rate', value: 10 }]);
    env.seed(MONGO_COLLECTIONS.commissionRecords, [
      { id: 1, paymentId: 1, contentId: 10, creatorId: 99, grossAmountPaise: 20000, platformCommissionPaise: 2000, creatorEarningsPaise: 18000, commissionRateBps: 1000, status: 'credited', createdAt: new Date('2026-06-15T08:00:00Z') },
      { id: 2, paymentId: 2, contentId: 10, creatorId: 99, grossAmountPaise: 20000, platformCommissionPaise: 2000, creatorEarningsPaise: 18000, commissionRateBps: 1000, status: 'reversed', createdAt: new Date('2026-06-15T09:00:00Z') }, // refunded!
    ]);
    env.seed(MONGO_COLLECTIONS.payments, [
      { id: 1, status: 'captured', amountPaise: 20000 },
      { id: 2, status: 'refunded', amountPaise: 20000 },
      { id: 3, status: 'failed', amountPaise: 20000 },
    ]);

    const range = {
      rangeKey: 'today',
      rangeLabel: 'Today',
      comparisonLabel: 'vs yesterday',
      startDateYmd: '2026-06-15',
      endDateYmd: '2026-06-15',
      startUtc: new Date('2026-06-14T18:30:00.000Z'),
      endUtc: new Date('2026-06-15T18:29:59.999Z'),
      prevStartUtc: new Date('2026-06-09T18:30:00.000Z'),
      prevEndUtc: new Date('2026-06-14T18:29:59.999Z'),
      bucketMode: 'hourly' as const,
      spanDays: 1,
    };

    const fin = await resolveCreatorFinanceSnapshotMongo(99, { db: env.db });
    assert.equal(fin.refundsCount, 1);
    assert.equal(fin.refundedPaise, 20000);

    const overview = await getCreatorAnalyticsOverviewMongo(99, range, fin, { db: env.db });
    assert.equal(overview.kpis.totalViews.value, 2); // deduped + IST midnight event included!
    assert.equal(overview.kpis.totalViews.uniqueViewers, 2);
    assert.equal(overview.kpis.totalLikes.value, 1);
    assert.equal(overview.kpis.paidSales.value, 1); // reversed/failed excluded
    assert.equal(overview.kpis.creatorEarnings.value, 180);
    assert.equal(overview.totalPublicationsCount, 1); // other creator excluded

    const views = await getCreatorViewsAnalyticsMongo(99, range, fin, { db: env.db });
    assert.equal(views.summary.totalViews, 2);
    assert.equal(views.summary.growthPct, 100);

    const likes = await getCreatorLikesAnalyticsMongo(99, range, fin, { db: env.db });
    assert.equal(likes.summary.avgRating, 5); // hidden review excluded

    const sales = await getCreatorSalesAnalyticsMongo(99, range, fin, { db: env.db });
    assert.equal(sales.summary.grossInr, 200);
    assert.equal(sales.summary.refundsCount, 1);
    assert.equal(sales.recentSales.length, 1);
    assert.ok(!('userId' in sales.recentSales[0])); // zero buyer PII

    const earnings = await getCreatorEarningsAnalyticsMongo(99, range, fin, { db: env.db });
    assert.equal(earnings.summary.earningsInr, 180);
    assert.equal(earnings.summary.commissionInr, 20);

    const detail = await getPublicationAnalyticsDetailMongo(99, 10, range, fin, { db: env.db });
    assert.ok(detail);
    assert.equal(detail!.topReferrers.items[0].source, 'google.com');
    assert.equal(await getPublicationAnalyticsDetailMongo(99, 11, range, fin, { db: env.db }), null);

    const list = await getCreatorAnalyticsPublicationsListMongo(99, range, fin, { page: 1, limit: 10 }, { db: env.db });
    assert.equal(list.pagination.total, 1);
  });

  it('handles empty datasets and admin overview analytics parity', async () => {
    const empty = createMockAnalyticsDb();
    const adminEmpty = await getAdminOverviewAnalyticsMongo({}, { db: empty.db });
    assert.equal(adminEmpty.totalUsers, 0);
    assert.equal(adminEmpty.grossTransactionValue, 0);
    assert.deepEqual(adminEmpty.monthlyRevenue, []);

    const env = createMockAnalyticsDb();
    env.seed(MONGO_COLLECTIONS.users, [
      { id: 1, name: 'Admin', status: 'active' },
      { id: 2, name: 'Blocked', status: 'blocked' },
    ]);
    env.seed(MONGO_COLLECTIONS.contents, [
      { id: 10, creatorId: 1, categoryId: 1, title: 'Book', slug: 'book', contentType: 'ebook', isFree: false, pricePaise: 50000, status: 'approved', viewsCount: 20, purchasesCount: 2, deletedAt: null },
      { id: 11, creatorId: 1, categoryId: 1, title: 'Pending', slug: 'pending', contentType: 'notes', isFree: true, pricePaise: 0, status: 'pending', viewsCount: 0, purchasesCount: 0, deletedAt: null },
    ]);
    env.seed(MONGO_COLLECTIONS.categories, [{ id: 1, name: 'Math' }]);
    env.seed(MONGO_COLLECTIONS.creatorProfiles, [{ userId: 1, displayName: 'Creator A', totalSales: 2, followerCount: 5 }]);
    env.seed(MONGO_COLLECTIONS.creatorWallets, [{ creatorId: 1, totalEarningsPaise: 90000, availableBalancePaise: 45000 }]);
    env.seed(MONGO_COLLECTIONS.purchases, [{ id: 1, status: 'active' }]);
    env.seed(MONGO_COLLECTIONS.reports, [{ id: 1, status: 'open' }]);
    env.seed(MONGO_COLLECTIONS.deletedAccountLogs, [{ id: 1 }]);
    env.seed(MONGO_COLLECTIONS.withdrawals, [{ id: 1, amountPaise: 10000, status: 'pending' }]);
    env.seed(MONGO_COLLECTIONS.commissionRecords, [
      { id: 1, grossAmountPaise: 50000, platformCommissionPaise: 5000, creatorEarningsPaise: 45000, status: 'credited', createdAt: new Date('2026-05-10T00:00:00Z') },
      { id: 2, grossAmountPaise: 50000, platformCommissionPaise: 5000, creatorEarningsPaise: 45000, status: 'reversed', createdAt: new Date('2026-05-11T00:00:00Z') },
    ]);
    const admin = await getAdminOverviewAnalyticsMongo({}, { db: env.db });
    assert.equal(admin.totalUsers, 2);
    assert.equal(admin.activeUsers, 1);
    assert.equal(admin.blockedUsers, 1);
    assert.equal(admin.publishedContent, 1);
    assert.equal(admin.pendingApprovals, 1);
    assert.equal(admin.grossTransactionValue, 500);
    assert.equal(admin.totalPlatformCommission, 50);
    assert.equal(admin.totalCreatorEarnings, 450);
    assert.equal(admin.pendingWithdrawalsCount, 1);
    assert.equal(admin.pendingWithdrawalsAmount, 100);
    assert.equal(admin.monthlyRevenue.length, 1);
    assert.equal(admin.monthlyRevenue[0].month, '2026-05');
  });
});
