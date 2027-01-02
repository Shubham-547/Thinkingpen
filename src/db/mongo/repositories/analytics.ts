import type { Db } from 'mongodb';
import { getMongoCollection, getMongoDb } from '../client.ts';
import { MONGO_COLLECTIONS } from '../collections.ts';
import {
  paiseToInrNumber,
  paiseToInrString,
  type AdminSettingDoc,
  type CategoryDoc,
  type CommissionRecordDoc,
  type ContentDoc,
  type ContentDownloadDoc,
  type ContentViewEventDoc,
  type CreatorProfileDoc,
  type CreatorWalletDoc,
  type DeletedAccountLogDoc,
  type LikeDoc,
  type PaymentDoc,
  type PurchaseDoc,
  type ReportDoc,
  type ReviewDoc,
  type SubjectDoc,
  type UserDoc,
  type WithdrawalDoc,
} from '../types.ts';
import { isMongoAuthUnavailableError } from './auth.ts';
import { selectTopK } from '../../../lib/dsa.ts';
import { normalizeEduQuery, tokenizeEdu } from '../../../lib/embeddings.ts';
import { resolvePublicCoverUrl } from '../../../lib/media.ts';

/**
 * MongoDB Analytics Repository (STEP 4 — Sub-Phase 4C)
 *
 * Reuses existing MongoDB collections without introducing duplicate analytics collections.
 * Preserves exact IST (+05:30) date boundaries, growth/conversion rounding, integer-paise
 * financial arithmetic, zero buyer PII in creator analytics, and authoritative finance parity.
 */

const IST_OFFSET_MS = 330 * 60 * 1000;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface AnalyticsRepoDeps {
  db?: Db;
}

export class AnalyticsUnavailableError extends Error {
  readonly httpStatus = 503;
  readonly code = 'DB_BACKEND_UNAVAILABLE';
  readonly retryable = true;
  constructor(message = 'Analytics database backend is temporarily unavailable.') {
    super(message);
    this.name = 'AnalyticsUnavailableError';
  }
}

export function isMongoAnalyticsUnavailableError(err: unknown): boolean {
  if (err instanceof AnalyticsUnavailableError) return true;
  return isMongoAuthUnavailableError(err);
}

export interface AnalyticsDateRangeInput {
  rangeKey: string;
  rangeLabel: string;
  comparisonLabel: string;
  startDateYmd: string;
  endDateYmd: string;
  startUtc: Date;
  endUtc: Date;
  prevStartUtc: Date;
  prevEndUtc: Date;
  bucketMode: 'hourly' | 'daily' | 'monthly';
  spanDays: number;
}

export interface AnalyticsFinanceSnapshot {
  wallet: {
    totalEarningsInr: number;
    availableBalanceInr: number;
    pendingEarningsInr: number;
    withdrawnAmountInr: number;
  };
  effectiveCommissionRate: number;
  commissionSource: 'creator' | 'platform';
  defaultPlatformRate: number;
  commissions: Array<{
    contentId: number;
    creatorId: number;
    paymentId: number;
    grossAmountPaise: number;
    platformCommissionPaise: number;
    creatorEarningsPaise: number;
    commissionRateBps: number;
    status: string;
    createdAt: Date;
    creatorProfileExistedAtSettlement?: boolean | null;
  }>;
  refundsCount: number;
  refundedPaise: number;
}

function getDb(deps: AnalyticsRepoDeps): Db {
  return deps.db ?? getMongoDb();
}

function formatIstYmd(date: Date): string {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatIstHour(date: Date): string {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return `${String(shifted.getUTCHours()).padStart(2, '0')}:00`;
}

function formatIstMonth(date: Date): string {
  return formatIstYmd(date).slice(0, 7);
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const base = new Date(`${ymd}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

function roundTwo(val: number): number {
  return Math.round((Number(val || 0) + Number.EPSILON) * 100) / 100;
}

function computeGrowthPct(current: number, previous: number): number | null {
  if (!Number.isFinite(previous) || previous <= 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function computeRatePct(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  return Number(((numerator / denominator) * 100).toFixed(2));
}

function buildFilterPayload(range: AnalyticsDateRangeInput) {
  return {
    range: range.rangeKey,
    rangeLabel: range.rangeLabel,
    comparisonLabel: range.comparisonLabel,
    startDate: range.startDateYmd,
    endDate: range.endDateYmd,
    bucketMode: range.bucketMode,
    spanDays: range.spanDays,
    timezone: 'IST',
  };
}

function buildSparkline(values: number[], points = 12): number[] {
  if (values.length <= points) return values;
  const out: number[] = [];
  const step = values.length / points;
  for (let i = 0; i < points; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = start; j < end && j < values.length; j += 1) {
      sum += values[j] || 0;
    }
    out.push(roundTwo(sum));
  }
  return out;
}

export function buildTimeBuckets(range: AnalyticsDateRangeInput): Array<{ key: string; label: string }> {
  const buckets: Array<{ key: string; label: string }> = [];
  if (range.bucketMode === 'hourly') {
    for (let h = 0; h < 24; h += 1) {
      const hh = String(h).padStart(2, '0');
      const label =
        h === 0 ? '12 AM' : h < 12 ? `${h} AM` : h === 12 ? '12 PM' : `${h - 12} PM`;
      buckets.push({ key: `${hh}:00`, label });
    }
    return buckets;
  }
  if (range.bucketMode === 'daily') {
    let cur = range.startDateYmd;
    let safety = 0;
    while (cur <= range.endDateYmd && safety < 400) {
      const [, mm, dd] = cur.split('-');
      buckets.push({ key: cur, label: `${Number(dd)} ${MONTH_NAMES[Number(mm) - 1]}` });
      cur = addDaysYmd(cur, 1);
      safety += 1;
    }
    return buckets;
  }
  let curMonth = range.startDateYmd.slice(0, 7);
  const endMonth = range.endDateYmd.slice(0, 7);
  let safety = 0;
  while (curMonth <= endMonth && safety < 120) {
    const [yy, mm] = curMonth.split('-');
    buckets.push({ key: curMonth, label: `${MONTH_NAMES[Number(mm) - 1]} ${yy.slice(2)}` });
    const nextY = Number(mm) === 12 ? Number(yy) + 1 : Number(yy);
    const nextM = Number(mm) === 12 ? 1 : Number(mm) + 1;
    curMonth = `${nextY}-${String(nextM).padStart(2, '0')}`;
    safety += 1;
  }
  return buckets;
}

function getBucketKey(date: Date, mode: 'hourly' | 'daily' | 'monthly'): string {
  if (mode === 'hourly') return formatIstHour(date);
  if (mode === 'monthly') return formatIstMonth(date);
  return formatIstYmd(date);
}

function viewerIdentity(ev: { visitorHash?: string | null; userId?: number | null; id?: number }): string {
  const vh = typeof ev.visitorHash === 'string' ? ev.visitorHash.trim() : '';
  if (vh) return vh;
  if (ev.userId != null) return `u:${ev.userId}`;
  return `e:${ev.id ?? 'anon'}`;
}

function toDateSafe(d: Date | string | null | undefined): Date {
  if (d instanceof Date) return d;
  return new Date(d || 0);
}

interface ActiveContentMeta {
  id: number;
  title: string;
  slug: string;
  coverImageUrl: string | null;
  contentType: string;
  isFree: boolean;
  priceInr: number;
  status: string;
  classLevel: string | null;
  subjectName: string | null;
  categoryName: string | null;
  viewsCount: number;
  likesCount: number;
  downloadsCount: number;
  purchasesCount: number;
  avgRating: number;
  reviewsCount: number;
  publishedAt: string | null;
  createdAt: string;
}

async function fetchCreatorActiveContentsMongo(
  db: Db,
  creatorId: number
): Promise<ActiveContentMeta[]> {
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);
  const subjectsCol = getMongoCollection<SubjectDoc>(MONGO_COLLECTIONS.subjects, db);

  const docs = await contentsCol
    .find({ creatorId, deletedAt: null })
    .sort({ createdAt: -1 })
    .toArray();

  if (docs.length === 0) return [];

  const catIds = [...new Set(docs.map((d) => d.categoryId).filter((x): x is number => x != null))];
  const subjIds = [...new Set(docs.map((d) => d.subjectId).filter((x): x is number => x != null))];

  const [cats, subjs] = await Promise.all([
    catIds.length > 0
      ? categoriesCol.find({ id: { $in: catIds } }).toArray()
      : Promise.resolve([]),
    subjIds.length > 0
      ? subjectsCol.find({ id: { $in: subjIds } }).toArray()
      : Promise.resolve([]),
  ]);

  const catMap = new Map(cats.map((c) => [c.id, c.name]));
  const subjMap = new Map(subjs.map((s) => [s.id, s.name]));

  return docs.map((d) => ({
    id: d.id,
    title: d.title,
    slug: d.slug,
    coverImageUrl: resolvePublicCoverUrl(d.id, d.coverImageUrl) || null,
    contentType: d.contentType,
    isFree: Boolean(d.isFree),
    priceInr: d.pricePaise != null ? paiseToInrNumber(d.pricePaise) : 0,
    status: d.status,
    classLevel: d.classLevel || null,
    subjectName: d.subjectId != null ? subjMap.get(d.subjectId) || null : null,
    categoryName: d.categoryId != null ? catMap.get(d.categoryId) || null : null,
    viewsCount: Number(d.viewsCount || 0),
    likesCount: Number(d.likesCount || 0),
    downloadsCount: Number(d.downloadsCount || 0),
    purchasesCount: Number(d.purchasesCount || 0),
    avgRating: Number((d.avgRatingHundredths || 0) / 100),
    reviewsCount: Number(d.reviewsCount || 0),
    publishedAt: d.publishedAt ? toDateSafe(d.publishedAt).toISOString() : null,
    createdAt: toDateSafe(d.createdAt).toISOString(),
  }));
}

export async function resolveCreatorFinanceSnapshotMongo(
  creatorId: number,
  deps: AnalyticsRepoDeps = {}
): Promise<AnalyticsFinanceSnapshot> {
  const db = getDb(deps);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const profilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
  const settingsCol = getMongoCollection<AdminSettingDoc>(MONGO_COLLECTIONS.adminSettings, db);
  const commsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const paymentsCol = getMongoCollection<PaymentDoc>(MONGO_COLLECTIONS.payments, db);

  const [wallet, profile, defaultSetting, commDocs, refundAgg] = await Promise.all([
    walletsCol.findOne({ creatorId }),
    profilesCol.findOne({ userId: creatorId }),
    settingsCol.findOne({ key: 'default_commission_rate' }),
    commsCol.find({ creatorId }).toArray(),
    paymentsCol
      .find({ status: 'refunded' })
      .toArray(),
  ]);

  const commPaymentIds = new Set(commDocs.map((c) => c.paymentId));
  const creatorRefunds = refundAgg.filter((p) => commPaymentIds.has(p.id));
  const defaultPlatformRate = Number(defaultSetting?.value ?? 10) || 10;
  const hasCustom = profile?.customCommissionRateBps != null;
  const effectiveCommissionRate = hasCustom
    ? Number(profile!.customCommissionRateBps) / 100
    : defaultPlatformRate;

  return {
    wallet: {
      totalEarningsInr: wallet ? paiseToInrNumber(wallet.totalEarningsPaise) : 0,
      availableBalanceInr: wallet ? paiseToInrNumber(wallet.availableBalancePaise) : 0,
      pendingEarningsInr: wallet ? paiseToInrNumber(wallet.pendingEarningsPaise) : 0,
      withdrawnAmountInr: wallet ? paiseToInrNumber(wallet.withdrawnAmountPaise) : 0,
    },
    effectiveCommissionRate,
    commissionSource: hasCustom ? 'creator' : 'platform',
    defaultPlatformRate,
    commissions: commDocs.map((c) => ({
      contentId: c.contentId,
      creatorId: c.creatorId,
      paymentId: c.paymentId,
      grossAmountPaise: c.grossAmountPaise,
      platformCommissionPaise: c.platformCommissionPaise,
      creatorEarningsPaise: c.creatorEarningsPaise,
      commissionRateBps: c.commissionRateBps,
      status: c.status,
      createdAt: toDateSafe(c.createdAt),
      creatorProfileExistedAtSettlement: c.creatorProfileExistedAtSettlement ?? null,
    })),
    refundsCount: creatorRefunds.length,
    refundedPaise: creatorRefunds.reduce((sum, p) => sum + Number(p.amountPaise || 0), 0),
  };
}

interface PeriodContentStats {
  curViews: number;
  prevViews: number;
  curUniqueViewers: number;
  prevUniqueViewers: number;
  curLikes: number;
  prevLikes: number;
  curSales: number;
  prevSales: number;
  curGrossPaise: number;
  prevGrossPaise: number;
  curCommissionPaise: number;
  curEarningsPaise: number;
  prevEarningsPaise: number;
  curDownloads: number;
}

function emptyPeriodStats(): PeriodContentStats {
  return {
    curViews: 0,
    prevViews: 0,
    curUniqueViewers: 0,
    prevUniqueViewers: 0,
    curLikes: 0,
    prevLikes: 0,
    curSales: 0,
    prevSales: 0,
    curGrossPaise: 0,
    prevGrossPaise: 0,
    curCommissionPaise: 0,
    curEarningsPaise: 0,
    prevEarningsPaise: 0,
    curDownloads: 0,
  };
}

async function computeCreatorAnalyticsDataMongo(
  db: Db,
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  contentIdFilter?: number
) {
  const pubRows = await fetchCreatorActiveContentsMongo(db, creatorId);
  const scopedPubs = contentIdFilter != null ? pubRows.filter((p) => p.id === contentIdFilter) : pubRows;
  const contentIds = scopedPubs.map((p) => p.id);

  const viewEventsCol = getMongoCollection<ContentViewEventDoc>(MONGO_COLLECTIONS.contentViewEvents, db);
  const likesCol = getMongoCollection<LikeDoc>(MONGO_COLLECTIONS.likes, db);
  const downloadsCol = getMongoCollection<ContentDownloadDoc>(MONGO_COLLECTIONS.contentDownloads, db);

  const [allViews, likesInWindow, downloadsInWindow, allTrackedViews] = contentIds.length > 0
    ? await Promise.all([
        viewEventsCol
          .find({
            contentId: { $in: contentIds },
            createdAt: { $gte: range.prevStartUtc, $lte: range.endUtc },
          })
          .toArray(),
        likesCol
          .find({
            contentId: { $in: contentIds },
            createdAt: { $gte: range.prevStartUtc, $lte: range.endUtc },
          })
          .toArray()
          .then((rows) => rows.filter((r) => r.reaction !== 'dislike')),
        downloadsCol
          .find({
            contentId: { $in: contentIds },
            createdAt: { $gte: range.startUtc, $lte: range.endUtc },
          })
          .toArray(),
        viewEventsCol.find({ contentId: { $in: contentIds } }).toArray(),
      ])
    : [[], [], [], []];

  // Deduplicate view events by event id in case of retries/duplicates
  const seenViewEventIds = new Set<number>();
  const dedupedViews = allViews.filter((ev) => {
    if (seenViewEventIds.has(ev.id)) return false;
    seenViewEventIds.add(ev.id);
    return true;
  });

  const periodMap = new Map<number, PeriodContentStats>();
  const ensure = (cid: number) => {
    let s = periodMap.get(cid);
    if (!s) {
      s = emptyPeriodStats();
      periodMap.set(cid, s);
    }
    return s;
  };

  const curUniqueSets = new Map<number, Set<string>>();
  const prevUniqueSets = new Map<number, Set<string>>();
  const globalCurUnique = new Set<string>();
  const globalPrevUnique = new Set<string>();

  const buckets = buildTimeBuckets(range);
  const seriesMap = new Map(
    buckets.map((b) => [
      b.key,
      {
        key: b.key,
        label: b.label,
        views: 0,
        uniqueSet: new Set<string>(),
        likes: 0,
        sales: 0,
        grossPaise: 0,
        commissionPaise: 0,
        earningsPaise: 0,
      },
    ])
  );

  for (const ev of dedupedViews) {
    const ts = toDateSafe(ev.createdAt);
    const ms = ts.getTime();
    const s = ensure(ev.contentId);
    const vid = viewerIdentity(ev);

    if (ms >= range.startUtc.getTime() && ms <= range.endUtc.getTime()) {
      s.curViews += 1;
      globalCurUnique.add(vid);
      if (!curUniqueSets.has(ev.contentId)) curUniqueSets.set(ev.contentId, new Set());
      curUniqueSets.get(ev.contentId)!.add(vid);

      const bk = seriesMap.get(getBucketKey(ts, range.bucketMode));
      if (bk) {
        bk.views += 1;
        bk.uniqueSet.add(vid);
      }
    } else if (ms >= range.prevStartUtc.getTime() && ms <= range.prevEndUtc.getTime()) {
      s.prevViews += 1;
      globalPrevUnique.add(vid);
      if (!prevUniqueSets.has(ev.contentId)) prevUniqueSets.set(ev.contentId, new Set());
      prevUniqueSets.get(ev.contentId)!.add(vid);
    }
  }

  for (const [cid, set] of curUniqueSets) ensure(cid).curUniqueViewers = set.size;
  for (const [cid, set] of prevUniqueSets) ensure(cid).prevUniqueViewers = set.size;

  const seenLikeIds = new Set<number>();
  for (const lk of likesInWindow) {
    if (seenLikeIds.has(lk.id)) continue;
    seenLikeIds.add(lk.id);
    const ts = toDateSafe(lk.createdAt);
    const ms = ts.getTime();
    const s = ensure(lk.contentId);
    if (ms >= range.startUtc.getTime() && ms <= range.endUtc.getTime()) {
      s.curLikes += 1;
      const bk = seriesMap.get(getBucketKey(ts, range.bucketMode));
      if (bk) bk.likes += 1;
    } else if (ms >= range.prevStartUtc.getTime() && ms <= range.prevEndUtc.getTime()) {
      s.prevLikes += 1;
    }
  }

  for (const dl of downloadsInWindow) {
    ensure(dl.contentId).curDownloads += 1;
  }

  // Strictly count credited commissions only (refunded/failed/created excluded)
  const contentIdSet = new Set(contentIds);
  const lifetimeEarningsMap = new Map<number, { salesCount: number; earningsPaise: number; grossPaise: number }>();
  const seenCommPaymentIds = new Set<number>();
  for (const c of finance.commissions) {
    if (c.status !== 'credited') continue;
    if (!contentIdSet.has(c.contentId)) continue;
    if (seenCommPaymentIds.has(c.paymentId)) continue;
    seenCommPaymentIds.add(c.paymentId);

    const prevL = lifetimeEarningsMap.get(c.contentId) || { salesCount: 0, earningsPaise: 0, grossPaise: 0 };
    prevL.salesCount += 1;
    prevL.earningsPaise += Number(c.creatorEarningsPaise || 0);
    prevL.grossPaise += Number(c.grossAmountPaise || 0);
    lifetimeEarningsMap.set(c.contentId, prevL);

    const ts = toDateSafe(c.createdAt);
    const ms = ts.getTime();
    const s = ensure(c.contentId);
    if (ms >= range.startUtc.getTime() && ms <= range.endUtc.getTime()) {
      s.curSales += 1;
      s.curGrossPaise += Number(c.grossAmountPaise || 0);
      s.curCommissionPaise += Number(c.platformCommissionPaise || 0);
      s.curEarningsPaise += Number(c.creatorEarningsPaise || 0);
      const bk = seriesMap.get(getBucketKey(ts, range.bucketMode));
      if (bk) {
        bk.sales += 1;
        bk.grossPaise += Number(c.grossAmountPaise || 0);
        bk.commissionPaise += Number(c.platformCommissionPaise || 0);
        bk.earningsPaise += Number(c.creatorEarningsPaise || 0);
      }
    } else if (ms >= range.prevStartUtc.getTime() && ms <= range.prevEndUtc.getTime()) {
      s.prevSales += 1;
      s.prevGrossPaise += Number(c.grossAmountPaise || 0);
      s.prevEarningsPaise += Number(c.creatorEarningsPaise || 0);
    }
  }

  const trackedMap = new Map<number, number>();
  const seenTracked = new Set<number>();
  for (const tv of allTrackedViews) {
    if (seenTracked.has(tv.id)) continue;
    seenTracked.add(tv.id);
    trackedMap.set(tv.contentId, (trackedMap.get(tv.contentId) || 0) + 1);
  }

  const series = buckets.map((b) => {
    const raw = seriesMap.get(b.key)!;
    return {
      key: b.key,
      label: b.label,
      views: raw.views,
      uniqueViewers: raw.uniqueSet.size,
      likes: raw.likes,
      sales: raw.sales,
      grossInr: paiseToInrNumber(raw.grossPaise),
      commissionInr: paiseToInrNumber(raw.commissionPaise),
      earningsInr: paiseToInrNumber(raw.earningsPaise),
    };
  });

  return {
    pubRows: scopedPubs,
    periodMap,
    series,
    trackedMap,
    lifetimeEarningsMap,
    globalCurUnique: globalCurUnique.size,
    globalPrevUnique: globalPrevUnique.size,
    dedupedViews,
  };
}

// 1. Creator Analytics Overview
export async function getCreatorAnalyticsOverviewMongo(
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const data = await computeCreatorAnalyticsDataMongo(db, creatorId, range, finance);

  let periodViews = 0;
  let prevViews = 0;
  let periodLikes = 0;
  let prevLikes = 0;
  let periodSales = 0;
  let prevSales = 0;
  let periodEarningsPaise = 0;
  let prevEarningsPaise = 0;
  let periodGrossPaise = 0;
  let periodCommissionPaise = 0;
  let lifetimeViews = 0;
  let lifetimeLikes = 0;
  let lifetimeSales = 0;
  let totalTrackedEventsAllTime = 0;

  const enrichedPublications = data.pubRows.map((c) => {
    const p = data.periodMap.get(c.id);
    const lEarn = data.lifetimeEarningsMap.get(c.id);
    const curV = p?.curViews || 0;
    const preV = p?.prevViews || 0;
    const curL = p?.curLikes || 0;
    const preL = p?.prevLikes || 0;
    const curS = p?.curSales || 0;
    const preS = p?.prevSales || 0;
    const curEP = p?.curEarningsPaise || 0;
    const preEP = p?.prevEarningsPaise || 0;

    periodViews += curV;
    prevViews += preV;
    periodLikes += curL;
    prevLikes += preL;
    periodSales += curS;
    prevSales += preS;
    periodEarningsPaise += curEP;
    prevEarningsPaise += preEP;
    periodGrossPaise += p?.curGrossPaise || 0;
    periodCommissionPaise += p?.curCommissionPaise || 0;

    lifetimeViews += c.viewsCount;
    lifetimeLikes += c.likesCount;
    const contentLifetimeSales = Math.max(c.purchasesCount, lEarn?.salesCount || 0);
    lifetimeSales += contentLifetimeSales;
    totalTrackedEventsAllTime += data.trackedMap.get(c.id) || 0;

    const effectiveViewsForConversion =
      curV > 0 ? curV : c.viewsCount > 0 && curS === 0 ? c.viewsCount : curV;
    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      isFree: c.isFree,
      priceInr: c.priceInr,
      status: c.status,
      classLevel: c.classLevel,
      subjectName: c.subjectName || c.categoryName,
      views: curV,
      uniqueViewers: p?.curUniqueViewers || 0,
      likes: curL,
      sales: curS,
      earningsInr: paiseToInrNumber(curEP),
      grossInr: paiseToInrNumber(p?.curGrossPaise || 0),
      conversionRate: computeRatePct(curS, effectiveViewsForConversion),
      lifetimeViews: c.viewsCount,
      lifetimeLikes: c.likesCount,
      lifetimeSales: contentLifetimeSales,
      lifetimeEarningsInr: paiseToInrNumber(lEarn?.earningsPaise || 0),
      lifetimeConversionRate: computeRatePct(contentLifetimeSales, c.viewsCount),
      avgRating: c.reviewsCount > 0 ? c.avgRating : null,
      reviewsCount: c.reviewsCount,
      publishedAt: c.publishedAt || c.createdAt,
    };
  });

  const topPublications = selectTopK(enrichedPublications, 5, (a, b) => {
    const scoreA = a.earningsInr * 10 + a.sales * 20 + a.views * 2 + a.likes * 3 + a.lifetimeViews * 0.1;
    const scoreB = b.earningsInr * 10 + b.sales * 20 + b.views * 2 + b.likes * 3 + b.lifetimeViews * 0.1;
    return scoreB - scoreA;
  });

  const periodEarningsInr = paiseToInrNumber(periodEarningsPaise);
  const prevEarningsInr = paiseToInrNumber(prevEarningsPaise);

  return {
    filter: buildFilterPayload(range),
    commissionConfig: {
      effectiveCommissionRate: finance.effectiveCommissionRate,
      commissionSource: finance.commissionSource,
      defaultPlatformRate: finance.defaultPlatformRate,
    },
    historicalNote:
      lifetimeViews > totalTrackedEventsAllTime
        ? `Timestamped daily view telemetry started after ${lifetimeViews - totalTrackedEventsAllTime} earlier view(s) were recorded. Period graphs strictly reflect timestamped view events; all-time totals remain visible for full accuracy.`
        : null,
    kpis: {
      totalViews: {
        value: periodViews,
        lifetimeValue: lifetimeViews,
        uniqueViewers: data.globalCurUnique,
        growthPct: computeGrowthPct(periodViews, prevViews),
        sparkline: buildSparkline(data.series.map((s) => s.views)),
      },
      totalLikes: {
        value: periodLikes,
        lifetimeValue: lifetimeLikes,
        growthPct: computeGrowthPct(periodLikes, prevLikes),
        sparkline: buildSparkline(data.series.map((s) => s.likes)),
      },
      paidSales: {
        value: periodSales,
        lifetimeValue: lifetimeSales,
        growthPct: computeGrowthPct(periodSales, prevSales),
        sparkline: buildSparkline(data.series.map((s) => s.sales)),
      },
      creatorEarnings: {
        value: periodEarningsInr,
        grossInr: paiseToInrNumber(periodGrossPaise),
        commissionInr: paiseToInrNumber(periodCommissionPaise),
        lifetimeValue: finance.wallet.totalEarningsInr,
        growthPct: computeGrowthPct(periodEarningsInr, prevEarningsInr),
        sparkline: buildSparkline(data.series.map((s) => s.earningsInr)),
      },
    },
    series: data.series,
    topPublications,
    totalPublicationsCount: enrichedPublications.length,
  };
}

// 2. Views Analytics
export async function getCreatorViewsAnalyticsMongo(
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const data = await computeCreatorAnalyticsDataMongo(db, creatorId, range, finance);

  let totalViews = 0;
  let prevViews = 0;
  let lifetimeViews = 0;
  let allTimeTracked = 0;

  const list = data.pubRows.map((c) => {
    const p = data.periodMap.get(c.id);
    const curV = p?.curViews || 0;
    const preV = p?.prevViews || 0;
    totalViews += curV;
    prevViews += preV;
    lifetimeViews += c.viewsCount;
    allTimeTracked += data.trackedMap.get(c.id) || 0;
    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      isFree: c.isFree,
      priceInr: c.priceInr,
      views: curV,
      uniqueViewers: p?.curUniqueViewers || 0,
      lifetimeViews: c.viewsCount,
      growthPct: computeGrowthPct(curV, preV),
    };
  });

  return {
    filter: buildFilterPayload(range),
    summary: {
      totalViews,
      lifetimeViews,
      growthPct: computeGrowthPct(totalViews, prevViews),
      uniqueViewers: data.globalCurUnique,
      uniqueGrowthPct: computeGrowthPct(data.globalCurUnique, data.globalPrevUnique),
      avgViewsPerDay: roundTwo(totalViews / Math.max(1, range.spanDays)),
      repeatViews: Math.max(0, totalViews - data.globalCurUnique),
    },
    historicalNote:
      lifetimeViews > allTimeTracked
        ? `Timestamped view events track new visits going forward (${allTimeTracked.toLocaleString('en-IN')} tracked vs ${lifetimeViews.toLocaleString('en-IN')} lifetime views).`
        : null,
    series: data.series.map((s) => ({
      key: s.key,
      label: s.label,
      views: s.views,
      uniqueViewers: s.uniqueViewers,
    })),
    topPublications: selectTopK(list, 6, (a, b) => b.views - a.views || b.lifetimeViews - a.lifetimeViews),
  };
}

// 3. Likes Analytics
export async function getCreatorLikesAnalyticsMongo(
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const [data, ratingDocs] = await Promise.all([
    computeCreatorAnalyticsDataMongo(db, creatorId, range, finance),
    (async () => {
      const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
      const reviewsCol = getMongoCollection<ReviewDoc>(MONGO_COLLECTIONS.reviews, db);
      const cDocs = await contentsCol.find({ creatorId, deletedAt: null }, { projection: { id: 1 } }).toArray();
      if (cDocs.length === 0) return [];
      return reviewsCol
        .find({ contentId: { $in: cDocs.map((d) => d.id) }, isHidden: false })
        .toArray();
    })(),
  ]);

  let totalLikes = 0;
  let prevLikes = 0;
  let totalViews = 0;
  let lifetimeLikes = 0;

  const list = data.pubRows.map((c) => {
    const p = data.periodMap.get(c.id);
    const curL = p?.curLikes || 0;
    const preL = p?.prevLikes || 0;
    const curV = p?.curViews || 0;
    totalLikes += curL;
    prevLikes += preL;
    totalViews += curV;
    lifetimeLikes += c.likesCount;

    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      isFree: c.isFree,
      priceInr: c.priceInr,
      likes: curL,
      lifetimeLikes: c.likesCount,
      views: curV,
      lifetimeViews: c.viewsCount,
      engagementRate: computeRatePct(curL, curV > 0 ? curV : c.viewsCount > 0 && curL === 0 ? c.viewsCount : curV),
      growthPct: computeGrowthPct(curL, preL),
    };
  });

  const reviewsCount = ratingDocs.length;
  const avgRating =
    reviewsCount > 0
      ? Number((ratingDocs.reduce((sum, r) => sum + Number(r.rating || 0), 0) / reviewsCount).toFixed(1))
      : null;

  return {
    filter: buildFilterPayload(range),
    summary: {
      totalLikes,
      lifetimeLikes,
      growthPct: computeGrowthPct(totalLikes, prevLikes),
      engagementRate: computeRatePct(totalLikes, totalViews),
      avgRating,
      reviewsCount,
    },
    series: data.series.map((s) => ({
      key: s.key,
      label: s.label,
      likes: s.likes,
    })),
    topPublications: selectTopK(list, 6, (a, b) => b.likes - a.likes || b.lifetimeLikes - a.lifetimeLikes),
  };
}

// 4. Sales Analytics (zero buyer PII)
export async function getCreatorSalesAnalyticsMongo(
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const data = await computeCreatorAnalyticsDataMongo(db, creatorId, range, finance);
  const contentMap = new Map(data.pubRows.map((c) => [c.id, c]));

  let totalSales = 0;
  let prevSales = 0;
  let totalGrossPaise = 0;
  let prevGrossPaise = 0;
  let totalViews = 0;
  let lifetimeSales = 0;

  const list = data.pubRows.map((c) => {
    const p = data.periodMap.get(c.id);
    const lEarn = data.lifetimeEarningsMap.get(c.id);
    const curS = p?.curSales || 0;
    const preS = p?.prevSales || 0;
    const curG = p?.curGrossPaise || 0;
    const preG = p?.prevGrossPaise || 0;
    const curV = p?.curViews || 0;
    totalSales += curS;
    prevSales += preS;
    totalGrossPaise += curG;
    prevGrossPaise += preG;
    totalViews += curV;
    const ls = Math.max(c.purchasesCount, lEarn?.salesCount || 0);
    lifetimeSales += ls;
    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      isFree: c.isFree,
      priceInr: c.priceInr,
      sales: curS,
      grossInr: paiseToInrNumber(curG),
      lifetimeSales: ls,
      conversionRate: computeRatePct(curS, curV > 0 ? curV : c.viewsCount > 0 && curS === 0 ? c.viewsCount : curV),
      growthPct: computeGrowthPct(curS, preS),
    };
  });

  const recentSales = finance.commissions
    .filter((c) => {
      if (c.status !== 'credited') return false;
      const ms = toDateSafe(c.createdAt).getTime();
      return ms >= range.startUtc.getTime() && ms <= range.endUtc.getTime() && contentMap.has(c.contentId);
    })
    .sort((a, b) => toDateSafe(b.createdAt).getTime() - toDateSafe(a.createdAt).getTime())
    .slice(0, 20)
    .map((c) => {
      const item = contentMap.get(c.contentId)!;
      return {
        paymentId: c.paymentId,
        contentId: c.contentId,
        contentTitle: item.title,
        contentSlug: item.slug,
        grossInr: paiseToInrNumber(c.grossAmountPaise),
        commissionInr: paiseToInrNumber(c.platformCommissionPaise),
        creatorEarningsInr: paiseToInrNumber(c.creatorEarningsPaise),
        commissionRate: c.commissionRateBps / 100,
        createdAt: toDateSafe(c.createdAt).toISOString(),
      };
    });

  return {
    filter: buildFilterPayload(range),
    summary: {
      totalSales,
      lifetimeSales,
      growthPct: computeGrowthPct(totalSales, prevSales),
      grossInr: paiseToInrNumber(totalGrossPaise),
      grossGrowthPct: computeGrowthPct(paiseToInrNumber(totalGrossPaise), paiseToInrNumber(prevGrossPaise)),
      avgOrderValueInr: totalSales > 0 ? roundTwo(paiseToInrNumber(totalGrossPaise) / totalSales) : 0,
      conversionRate: computeRatePct(totalSales, totalViews),
      refundsCount: finance.refundsCount,
      refundedInr: paiseToInrNumber(finance.refundedPaise),
    },
    series: data.series.map((s) => ({
      key: s.key,
      label: s.label,
      sales: s.sales,
      grossInr: s.grossInr,
    })),
    topPublications: selectTopK(list, 6, (a, b) => b.sales - a.sales || b.grossInr - a.grossInr),
    recentSales,
  };
}

// 5. Earnings Analytics
export async function getCreatorEarningsAnalyticsMongo(
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const data = await computeCreatorAnalyticsDataMongo(db, creatorId, range, finance);

  let periodGrossPaise = 0;
  let periodCommissionPaise = 0;
  let periodEarningsPaise = 0;
  let prevEarningsPaise = 0;

  const list = data.pubRows.map((c) => {
    const p = data.periodMap.get(c.id);
    const lEarn = data.lifetimeEarningsMap.get(c.id);
    periodGrossPaise += p?.curGrossPaise || 0;
    periodCommissionPaise += p?.curCommissionPaise || 0;
    periodEarningsPaise += p?.curEarningsPaise || 0;
    prevEarningsPaise += p?.prevEarningsPaise || 0;
    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      isFree: c.isFree,
      priceInr: c.priceInr,
      sales: p?.curSales || 0,
      grossInr: paiseToInrNumber(p?.curGrossPaise || 0),
      commissionInr: paiseToInrNumber(p?.curCommissionPaise || 0),
      earningsInr: paiseToInrNumber(p?.curEarningsPaise || 0),
      lifetimeEarningsInr: paiseToInrNumber(lEarn?.earningsPaise || 0),
      growthPct: computeGrowthPct(
        paiseToInrNumber(p?.curEarningsPaise || 0),
        paiseToInrNumber(p?.prevEarningsPaise || 0)
      ),
    };
  });

  return {
    filter: buildFilterPayload(range),
    commissionConfig: {
      effectiveCommissionRate: finance.effectiveCommissionRate,
      commissionSource: finance.commissionSource,
      defaultPlatformRate: finance.defaultPlatformRate,
    },
    wallet: finance.wallet,
    summary: {
      grossInr: paiseToInrNumber(periodGrossPaise),
      commissionInr: paiseToInrNumber(periodCommissionPaise),
      earningsInr: paiseToInrNumber(periodEarningsPaise),
      growthPct: computeGrowthPct(paiseToInrNumber(periodEarningsPaise), paiseToInrNumber(prevEarningsPaise)),
      refundsCount: finance.refundsCount,
      refundedInr: paiseToInrNumber(finance.refundedPaise),
    },
    series: data.series.map((s) => ({
      key: s.key,
      label: s.label,
      grossInr: s.grossInr,
      commissionInr: s.commissionInr,
      earningsInr: s.earningsInr,
    })),
    topPublications: selectTopK(list, 6, (a, b) => b.earningsInr - a.earningsInr || b.lifetimeEarningsInr - a.lifetimeEarningsInr),
  };
}

// 6. Single Publication Analytics Detail
export async function getPublicationAnalyticsDetailMongo(
  creatorId: number,
  contentId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const data = await computeCreatorAnalyticsDataMongo(db, creatorId, range, finance, contentId);
  const contentRow = data.pubRows[0];
  if (!contentRow) return null;

  const p = data.periodMap.get(contentId) || emptyPeriodStats();
  const lEarn = data.lifetimeEarningsMap.get(contentId);
  const effectiveViews = p.curViews > 0 ? p.curViews : contentRow.viewsCount > 0 && p.curSales === 0 ? contentRow.viewsCount : p.curViews;

  const reviewsCol = getMongoCollection<ReviewDoc>(MONGO_COLLECTIONS.reviews, db);
  const reviewDocs = await reviewsCol.find({ contentId, isHidden: false }).toArray();
  const reviewsCount = reviewDocs.length;
  const avgRating =
    reviewsCount > 0
      ? Number((reviewDocs.reduce((sum, r) => sum + Number(r.rating || 0), 0) / reviewsCount).toFixed(1))
      : null;

  const refCounts = new Map<string, number>();
  let totalRefViews = 0;
  for (const ev of data.dedupedViews) {
    const ms = toDateSafe(ev.createdAt).getTime();
    if (ms < range.startUtc.getTime() || ms > range.endUtc.getTime()) continue;
    const host = (ev.referrerSource || ev.referrerLabel || '').trim();
    if (!host) continue;
    refCounts.set(host, (refCounts.get(host) || 0) + 1);
    totalRefViews += 1;
  }
  const topReferrers = [...refCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([source, views]) => ({
      source,
      views,
      sharePct: computeRatePct(views, totalRefViews) || 0,
    }));

  return {
    filter: buildFilterPayload(range),
    publication: {
      id: contentRow.id,
      title: contentRow.title,
      slug: contentRow.slug,
      coverImageUrl: contentRow.coverImageUrl,
      contentType: contentRow.contentType,
      isFree: contentRow.isFree,
      priceInr: contentRow.priceInr,
      status: contentRow.status,
      publishedAt: contentRow.publishedAt || contentRow.createdAt,
    },
    kpis: {
      views: {
        value: p.curViews,
        lifetimeValue: contentRow.viewsCount,
        growthPct: computeGrowthPct(p.curViews, p.prevViews),
      },
      uniqueViewers: {
        value: p.curUniqueViewers,
        growthPct: computeGrowthPct(p.curUniqueViewers, p.prevUniqueViewers),
      },
      likes: {
        value: p.curLikes,
        lifetimeValue: contentRow.likesCount,
        growthPct: computeGrowthPct(p.curLikes, p.prevLikes),
      },
      paidSales: {
        value: p.curSales,
        lifetimeValue: contentRow.purchasesCount,
        growthPct: computeGrowthPct(p.curSales, p.prevSales),
      },
      creatorEarnings: {
        value: paiseToInrNumber(p.curEarningsPaise),
        grossInr: paiseToInrNumber(p.curGrossPaise),
        commissionInr: paiseToInrNumber(p.curCommissionPaise),
        lifetimeValue: paiseToInrNumber(lEarn?.earningsPaise || 0),
        growthPct: computeGrowthPct(paiseToInrNumber(p.curEarningsPaise), paiseToInrNumber(p.prevEarningsPaise)),
      },
    },
    insights: {
      avgViewsPerDay: roundTwo(p.curViews / Math.max(1, range.spanDays)),
      engagementRate: computeRatePct(p.curLikes, effectiveViews),
      conversionRate: computeRatePct(p.curSales, effectiveViews),
      downloadsInRange: p.curDownloads,
      lifetimeDownloads: contentRow.downloadsCount,
      avgRating,
      reviewsCount,
    },
    series: data.series,
    topReferrers: {
      available: topReferrers.length > 0,
      totalTrackedViews: totalRefViews,
      items: topReferrers,
    },
  };
}

// 7. Paginated Publications Analytics List
export async function getCreatorAnalyticsPublicationsListMongo(
  creatorId: number,
  range: AnalyticsDateRangeInput,
  finance: AnalyticsFinanceSnapshot,
  opts: {
    metric?: string;
    q?: string;
    contentType?: string;
    tier?: string;
    sort?: string;
    page?: number;
    limit?: number;
  } = {},
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const metric = String(opts.metric || 'overview').trim().toLowerCase();
  const qRaw = String(opts.q || '').trim().slice(0, 120);
  const contentTypeFilter = String(opts.contentType || 'all').trim();
  const tierFilter = String(opts.tier || 'all').trim().toLowerCase();
  const sort = String(
    opts.sort ||
      (metric === 'likes' ? 'likes' : metric === 'sales' ? 'sales' : metric === 'earnings' ? 'earnings' : 'views')
  )
    .trim()
    .toLowerCase();
  const page = Math.max(1, Math.min(1000, Number(opts.page || 1) || 1));
  const limit = Math.max(1, Math.min(50, Number(opts.limit || 12) || 12));

  const data = await computeCreatorAnalyticsDataMongo(db, creatorId, range, finance);
  const qNorm = normalizeEduQuery(qRaw);
  const qTokens = tokenizeEdu(qRaw);

  let rows = data.pubRows.map((c) => {
    const p = data.periodMap.get(c.id);
    const lEarn = data.lifetimeEarningsMap.get(c.id);
    const views = p?.curViews || 0;
    const likesCount = p?.curLikes || 0;
    const sales = p?.curSales || 0;
    const earningsInr = paiseToInrNumber(p?.curEarningsPaise || 0);
    const grossInr = paiseToInrNumber(p?.curGrossPaise || 0);
    const effectiveViews = views > 0 ? views : c.viewsCount > 0 && sales === 0 ? c.viewsCount : views;
    return {
      id: c.id,
      title: c.title,
      slug: c.slug,
      coverImageUrl: c.coverImageUrl,
      contentType: c.contentType,
      isFree: c.isFree,
      priceInr: c.priceInr,
      status: c.status,
      subjectName: c.subjectName || c.categoryName,
      views,
      uniqueViewers: p?.curUniqueViewers || 0,
      likes: likesCount,
      sales,
      grossInr,
      earningsInr,
      conversionRate: computeRatePct(sales, effectiveViews),
      lifetimeViews: c.viewsCount,
      lifetimeLikes: c.likesCount,
      lifetimeSales: Math.max(c.purchasesCount, lEarn?.salesCount || 0),
      lifetimeEarningsInr: paiseToInrNumber(lEarn?.earningsPaise || 0),
      publishedAt: c.publishedAt || c.createdAt,
    };
  });

  if (contentTypeFilter && contentTypeFilter !== 'all') {
    rows = rows.filter((r) => r.contentType === contentTypeFilter);
  }
  if (tierFilter === 'paid') rows = rows.filter((r) => !r.isFree);
  else if (tierFilter === 'free') rows = rows.filter((r) => r.isFree);

  if (qNorm) {
    rows = rows.filter((r) => {
      const hay = normalizeEduQuery(`${r.title} ${r.subjectName || ''} ${r.contentType}`);
      if (hay.includes(qNorm)) return true;
      return qTokens.length > 0 && qTokens.every((t) => hay.includes(t));
    });
  }

  rows.sort((a, b) => {
    if (sort === 'likes') return b.likes - a.likes || b.lifetimeLikes - a.lifetimeLikes;
    if (sort === 'sales') return b.sales - a.sales || b.lifetimeSales - a.lifetimeSales;
    if (sort === 'earnings') return b.earningsInr - a.earningsInr || b.lifetimeEarningsInr - a.lifetimeEarningsInr;
    if (sort === 'conversion') return (b.conversionRate || 0) - (a.conversionRate || 0);
    if (sort === 'latest') return Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
    return b.views - a.views || b.lifetimeViews - a.lifetimeViews;
  });

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * limit;

  return {
    filter: buildFilterPayload(range),
    metric,
    pagination: {
      page: safePage,
      limit,
      total,
      totalPages,
    },
    items: rows.slice(start, start + limit),
  };
}

// 8. Admin Overview Analytics (full parity with GET /api/admin/overview)
export async function getAdminOverviewAnalyticsMongo(
  params: { from?: Date | null; to?: Date | null } = {},
  deps: AnalyticsRepoDeps = {}
) {
  const db = getDb(deps);
  const usersCol = getMongoCollection<UserDoc>(MONGO_COLLECTIONS.users, db);
  const contentsCol = getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents, db);
  const profilesCol = getMongoCollection<CreatorProfileDoc>(MONGO_COLLECTIONS.creatorProfiles, db);
  const reportsCol = getMongoCollection<ReportDoc>(MONGO_COLLECTIONS.reports, db);
  const deletedCol = getMongoCollection<DeletedAccountLogDoc>(MONGO_COLLECTIONS.deletedAccountLogs, db);
  const purchasesCol = getMongoCollection<PurchaseDoc>(MONGO_COLLECTIONS.purchases, db);
  const commsCol = getMongoCollection<CommissionRecordDoc>(MONGO_COLLECTIONS.commissionRecords, db);
  const withdrawalsCol = getMongoCollection<WithdrawalDoc>(MONGO_COLLECTIONS.withdrawals, db);
  const walletsCol = getMongoCollection<CreatorWalletDoc>(MONGO_COLLECTIONS.creatorWallets, db);
  const categoriesCol = getMongoCollection<CategoryDoc>(MONGO_COLLECTIONS.categories, db);

  const commFilter: Record<string, unknown> = { status: 'credited' };
  if (params.from || params.to) {
    const createdAt: Record<string, Date> = {};
    if (params.from) createdAt.$gte = params.from;
    if (params.to) createdAt.$lte = params.to;
    commFilter.createdAt = createdAt;
  }

  const [
    allUsers,
    allContents,
    totalCreators,
    openReports,
    deletedAccounts,
    totalPurchases,
    creditedComms,
    pendingWithdrawals,
    allCategories,
    allProfiles,
    allWallets,
  ] = await Promise.all([
    usersCol.find({}, { projection: { id: 1, name: 1, status: 1 } }).toArray(),
    contentsCol.find({}, { projection: { id: 1, title: 1, slug: 1, contentType: 1, pricePaise: 1, purchasesCount: 1, viewsCount: 1, authorName: 1, creatorId: 1, categoryId: 1, status: 1, isFree: 1, deletedAt: 1 } }).toArray(),
    profilesCol.countDocuments({}),
    reportsCol.countDocuments({ status: 'open' }),
    deletedCol.countDocuments({}),
    purchasesCol.countDocuments({ status: 'active' }),
    commsCol.find(commFilter).toArray(),
    withdrawalsCol.find({ status: 'pending' }).toArray(),
    categoriesCol.find({}, { projection: { id: 1, name: 1 } }).toArray(),
    profilesCol.find({}).sort({ totalSales: -1, followerCount: -1 }).limit(6).toArray(),
    walletsCol.find({}).toArray(),
  ]);

  const userMap = new Map(allUsers.map((u) => [u.id, u]));
  const walletMap = new Map(allWallets.map((w) => [w.creatorId, w]));

  const activeUsers = allUsers.filter((u) => u.status === 'active').length;
  const blockedUsers = allUsers.filter((u) => u.status === 'blocked' || u.status === 'suspended').length;

  const liveContents = allContents.filter((c) => !c.deletedAt);
  const approvedContents = liveContents.filter((c) => c.status === 'approved');
  const publishedContent = approvedContents.length;
  const freeContent = approvedContents.filter((c) => c.isFree).length;
  const paidContent = approvedContents.filter((c) => !c.isFree).length;
  const pendingApprovals = liveContents.filter((c) => c.status === 'pending').length;

  let grossPaise = 0;
  let commPaise = 0;
  let earnPaise = 0;
  const monthlyMap = new Map<string, { grossPaise: number; commPaise: number; earnPaise: number; count: number }>();

  for (const c of creditedComms) {
    grossPaise += Number(c.grossAmountPaise || 0);
    commPaise += Number(c.platformCommissionPaise || 0);
    earnPaise += Number(c.creatorEarningsPaise || 0);
    const month = formatIstMonth(toDateSafe(c.createdAt));
    const cur = monthlyMap.get(month) || { grossPaise: 0, commPaise: 0, earnPaise: 0, count: 0 };
    cur.grossPaise += Number(c.grossAmountPaise || 0);
    cur.commPaise += Number(c.platformCommissionPaise || 0);
    cur.earnPaise += Number(c.creatorEarningsPaise || 0);
    cur.count += 1;
    monthlyMap.set(month, cur);
  }

  const monthlyRevenue = [...monthlyMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, v]) => ({
      month,
      gross: paiseToInrNumber(v.grossPaise),
      commission: paiseToInrNumber(v.commPaise),
      creatorEarnings: paiseToInrNumber(v.earnPaise),
      count: v.count,
    }));

  const pendingWithdrawalsCount = pendingWithdrawals.length;
  const pendingWithdrawalsPaise = pendingWithdrawals.reduce((sum, w) => sum + Number(w.amountPaise || 0), 0);

  const popularCategories = allCategories
    .map((cat) => {
      const catItems = approvedContents.filter((c) => c.categoryId === cat.id);
      return {
        id: cat.id,
        name: cat.name,
        contentCount: catItems.length,
        totalViews: catItems.reduce((sum, c) => sum + Number(c.viewsCount || 0), 0),
        totalPurchases: catItems.reduce((sum, c) => sum + Number(c.purchasesCount || 0), 0),
      };
    })
    .sort((a, b) => b.totalViews - a.totalViews)
    .slice(0, 8);

  const topContent = approvedContents
    .slice()
    .sort((a, b) => (b.purchasesCount || 0) - (a.purchasesCount || 0) || (b.viewsCount || 0) - (a.viewsCount || 0))
    .slice(0, 6)
    .map((c) => ({
      id: c.id,
      title: c.title,
      slug: c.slug,
      contentType: c.contentType,
      priceInr: c.pricePaise != null ? paiseToInrString(c.pricePaise) : '0.00',
      purchasesCount: Number(c.purchasesCount || 0),
      viewsCount: Number(c.viewsCount || 0),
      creatorName: (c.authorName || '').trim() || userMap.get(c.creatorId)?.name || 'Creator',
    }));

  const topCreators = allProfiles.map((p) => {
    const u = userMap.get(p.userId);
    const w = walletMap.get(p.userId);
    return {
      id: p.userId,
      name: u?.name || p.displayName || 'Creator',
      displayName: p.displayName,
      totalSales: Number(p.totalSales || 0),
      followerCount: Number(p.followerCount || 0),
      totalEarningsInr: w ? paiseToInrString(w.totalEarningsPaise) : null,
      availableBalanceInr: w ? paiseToInrString(w.availableBalancePaise) : null,
    };
  });

  return {
    totalUsers: allUsers.length,
    activeUsers,
    blockedUsers,
    totalCreators,
    publishedContent,
    freeContent,
    paidContent,
    pendingApprovals,
    openReports,
    deletedAccounts,
    totalPurchases,
    grossTransactionValue: paiseToInrNumber(grossPaise),
    totalPlatformCommission: paiseToInrNumber(commPaise),
    totalCreatorEarnings: paiseToInrNumber(earnPaise),
    pendingWithdrawalsCount,
    pendingWithdrawalsAmount: paiseToInrNumber(pendingWithdrawalsPaise),
    monthlyRevenue,
    popularCategories,
    topContent,
    topCreators,
  };
}
