import {
  getCreatorAnalyticsOverviewMongo,
  getCreatorAnalyticsPublicationsListMongo,
  getCreatorEarningsAnalyticsMongo,
  getCreatorLikesAnalyticsMongo,
  getCreatorSalesAnalyticsMongo,
  getCreatorViewsAnalyticsMongo,
  getMongoCollection,
  getPublicationAnalyticsDetailMongo,
  MONGO_COLLECTIONS,
  resolveCreatorFinanceSnapshotMongo,
  type AnalyticsFinanceSnapshot,
  type ContentDoc,
} from '../db/mongo/index.ts';

async function resolveAuthoritativeFinanceSnapshotForAnalytics(
  creatorId: number
): Promise<AnalyticsFinanceSnapshot> {
  return resolveCreatorFinanceSnapshotMongo(creatorId);
}

const IST_OFFSET_MS = 330 * 60 * 1000;

export class AnalyticsValidationError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export type AnalyticsRangeKey =
  | 'today'
  | 'yesterday'
  | '7d'
  | '30d'
  | '90d'
  | 'this_month'
  | 'last_month'
  | 'this_year'
  | 'custom';

export interface ResolvedDateRange {
  rangeKey: AnalyticsRangeKey;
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

const VALID_ANALYTICS_RANGES = new Set<string>([
  'today',
  'yesterday',
  '7d',
  '30d',
  '90d',
  'this_month',
  'last_month',
  'this_year',
  'custom',
]);

function formatIstYmd(date: Date): string {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const base = new Date(`${ymd}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

function parseStrictYmd(raw: unknown): string | null {
  const s = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return s;
}

function istStartUtc(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000+05:30`);
}

function istEndUtc(ymd: string): Date {
  return new Date(`${ymd}T23:59:59.999+05:30`);
}

export function resolveAnalyticsDateRange(
  rawRange: unknown,
  rawStartDate?: unknown,
  rawEndDate?: unknown
): ResolvedDateRange {
  const now = new Date();
  const todayYmd = formatIstYmd(now);
  const rawStr = String(rawRange || '30d').trim().toLowerCase();

  if (rawStr && !VALID_ANALYTICS_RANGES.has(rawStr)) {
    throw new AnalyticsValidationError(400, `Unsupported date range filter: ${rawStr}`);
  }
  const rangeKey = (rawStr || '30d') as AnalyticsRangeKey;

  let startDateYmd = addDaysYmd(todayYmd, -29);
  let endDateYmd = todayYmd;
  let startUtc = istStartUtc(startDateYmd);
  let endUtc = now;
  let prevStartUtc = new Date(startUtc.getTime() - 30 * 86_400_000);
  let prevEndUtc = new Date(startUtc.getTime() - 1);
  let rangeLabel = 'Last 30 Days';
  let comparisonLabel = 'vs previous period';

  if (rangeKey === 'today') {
    startDateYmd = todayYmd;
    endDateYmd = todayYmd;
    startUtc = istStartUtc(todayYmd);
    endUtc = now;
    const yesterdayYmd = addDaysYmd(todayYmd, -1);
    prevStartUtc = istStartUtc(yesterdayYmd);
    prevEndUtc = istEndUtc(yesterdayYmd);
    rangeLabel = 'Today';
    comparisonLabel = 'vs yesterday';
  } else if (rangeKey === 'yesterday') {
    const yesterdayYmd = addDaysYmd(todayYmd, -1);
    const dayBeforeYmd = addDaysYmd(todayYmd, -2);
    startDateYmd = yesterdayYmd;
    endDateYmd = yesterdayYmd;
    startUtc = istStartUtc(yesterdayYmd);
    endUtc = istEndUtc(yesterdayYmd);
    prevStartUtc = istStartUtc(dayBeforeYmd);
    prevEndUtc = istEndUtc(dayBeforeYmd);
    rangeLabel = 'Yesterday';
    comparisonLabel = 'vs day before';
  } else if (rangeKey === '7d' || rangeKey === '30d' || rangeKey === '90d') {
    const days = rangeKey === '7d' ? 7 : rangeKey === '90d' ? 90 : 30;
    startDateYmd = addDaysYmd(todayYmd, -(days - 1));
    endDateYmd = todayYmd;
    startUtc = istStartUtc(startDateYmd);
    endUtc = now;
    prevEndUtc = new Date(startUtc.getTime() - 1);
    prevStartUtc = new Date(startUtc.getTime() - days * 86_400_000);
    rangeLabel = `Last ${days} Days`;
    comparisonLabel = 'vs previous period';
  } else if (rangeKey === 'this_month') {
    startDateYmd = `${todayYmd.slice(0, 7)}-01`;
    endDateYmd = todayYmd;
    startUtc = istStartUtc(startDateYmd);
    endUtc = now;
    const prevMonthEndUtc = new Date(startUtc.getTime() - 1);
    const prevMonthEndYmd = formatIstYmd(prevMonthEndUtc);
    const prevMonthStartYmd = `${prevMonthEndYmd.slice(0, 7)}-01`;
    prevStartUtc = istStartUtc(prevMonthStartYmd);
    prevEndUtc = prevMonthEndUtc;
    rangeLabel = 'This Month';
    comparisonLabel = 'vs last month';
  } else if (rangeKey === 'last_month') {
    const thisMonthStartUtc = istStartUtc(`${todayYmd.slice(0, 7)}-01`);
    const lastMonthEndUtc = new Date(thisMonthStartUtc.getTime() - 1);
    const lastMonthEndYmd = formatIstYmd(lastMonthEndUtc);
    const lastMonthStartYmd = `${lastMonthEndYmd.slice(0, 7)}-01`;
    startDateYmd = lastMonthStartYmd;
    endDateYmd = lastMonthEndYmd;
    startUtc = istStartUtc(lastMonthStartYmd);
    endUtc = istEndUtc(lastMonthEndYmd);
    const twoMonthsAgoEndUtc = new Date(startUtc.getTime() - 1);
    const twoMonthsAgoEndYmd = formatIstYmd(twoMonthsAgoEndUtc);
    prevStartUtc = istStartUtc(`${twoMonthsAgoEndYmd.slice(0, 7)}-01`);
    prevEndUtc = twoMonthsAgoEndUtc;
    rangeLabel = 'Last Month';
    comparisonLabel = 'vs month before';
  } else if (rangeKey === 'this_year') {
    const curYear = Number(todayYmd.slice(0, 4));
    startDateYmd = `${curYear}-01-01`;
    endDateYmd = todayYmd;
    startUtc = istStartUtc(startDateYmd);
    endUtc = now;
    const spanMs = Math.max(86_400_000, endUtc.getTime() - startUtc.getTime());
    prevEndUtc = new Date(startUtc.getTime() - 1);
    prevStartUtc = new Date(startUtc.getTime() - spanMs);
    rangeLabel = `This Year (${curYear})`;
    comparisonLabel = 'vs prior period';
  } else if (rangeKey === 'custom') {
    const parsedStart = parseStrictYmd(rawStartDate);
    const parsedEnd = parseStrictYmd(rawEndDate);
    if (!parsedStart || !parsedEnd) {
      throw new AnalyticsValidationError(
        400,
        'Please select valid start and end dates (YYYY-MM-DD) for the custom date range.'
      );
    }
    if (parsedStart > parsedEnd) {
      throw new AnalyticsValidationError(400, 'Start date cannot be later than end date.');
    }
    const sUtc = istStartUtc(parsedStart);
    const eUtc = istEndUtc(parsedEnd);
    const spanDays = Math.ceil((eUtc.getTime() - sUtc.getTime()) / 86_400_000);
    if (spanDays > 1826) {
      throw new AnalyticsValidationError(400, 'Custom date range cannot exceed 5 years.');
    }
    startDateYmd = parsedStart;
    endDateYmd = parsedEnd;
    startUtc = sUtc;
    endUtc = eUtc;
    const spanMs = eUtc.getTime() - sUtc.getTime() + 1;
    prevEndUtc = new Date(sUtc.getTime() - 1);
    prevStartUtc = new Date(sUtc.getTime() - spanMs);
    rangeLabel = parsedStart === parsedEnd ? parsedStart : `${parsedStart} to ${parsedEnd}`;
    comparisonLabel = 'vs previous period';
  }

  const startDayMs = Date.parse(`${startDateYmd}T00:00:00.000Z`);
  const endDayMs = Date.parse(`${endDateYmd}T00:00:00.000Z`);
  const spanDays = Math.max(1, Math.round((endDayMs - startDayMs) / 86_400_000) + 1);
  const bucketMode: 'hourly' | 'daily' | 'monthly' =
    spanDays === 1 ? 'hourly' : spanDays <= 92 ? 'daily' : 'monthly';

  return {
    rangeKey,
    rangeLabel,
    comparisonLabel,
    startDateYmd,
    endDateYmd,
    startUtc,
    endUtc,
    prevStartUtc,
    prevEndUtc,
    bucketMode,
    spanDays,
  };
}

// 1. Main Content Performance Analytics Dashboard
export async function getCreatorAnalyticsOverview(
  creatorId: number,
  range: ResolvedDateRange
) {
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(creatorId);
  return getCreatorAnalyticsOverviewMongo(creatorId, range, fin);
}

// 2. Views Analytics Page
export async function getCreatorViewsAnalytics(creatorId: number, range: ResolvedDateRange) {
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(creatorId);
  return getCreatorViewsAnalyticsMongo(creatorId, range, fin);
}

// 3. Likes Analytics Page
export async function getCreatorLikesAnalytics(creatorId: number, range: ResolvedDateRange) {
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(creatorId);
  return getCreatorLikesAnalyticsMongo(creatorId, range, fin);
}

// 4. Sales Analytics Page (Strictly Creator-Scoped, Zero Buyer PII)
export async function getCreatorSalesAnalytics(
  creatorId: number,
  range: ResolvedDateRange,
  _opts: { orderStatus?: string; page?: number; limit?: number } = {}
) {
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(creatorId);
  return getCreatorSalesAnalyticsMongo(creatorId, range, fin);
}

// 5. Earnings Analytics Page (Read-only financial truth from MongoDB commissionRecords & creatorWallets)
export async function getCreatorEarningsAnalytics(
  creatorId: number,
  range: ResolvedDateRange,
  _opts: { page?: number; limit?: number } = {}
) {
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(creatorId);
  return getCreatorEarningsAnalyticsMongo(creatorId, range, fin);
}

// 6. Individual Publication Performance Details (Strict Creator Ownership Isolation)
export async function getPublicationAnalyticsDetail(
  contentId: number,
  requesterUser: { id: number; role: string },
  range: ResolvedDateRange
) {
  const contentDoc = await getMongoCollection<ContentDoc>(MONGO_COLLECTIONS.contents).findOne(
    { id: contentId, deletedAt: null },
    { projection: { id: 1, creatorId: 1 } }
  );
  if (!contentDoc) {
    throw new AnalyticsValidationError(404, 'Publication not found.');
  }
  if (requesterUser.role !== 'admin' && contentDoc.creatorId !== requesterUser.id) {
    throw new AnalyticsValidationError(
      403,
      'You do not have permission to view analytics for this publication.'
    );
  }
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(contentDoc.creatorId);
  const detail = await getPublicationAnalyticsDetailMongo(contentDoc.creatorId, contentId, range, fin);
  if (!detail) throw new AnalyticsValidationError(404, 'Publication not found.');
  return detail;
}

// 7. View All Publications Analytics List (Search, Filter, Sort, Paginate)
export async function getCreatorAnalyticsPublicationsList(
  creatorId: number,
  range: ResolvedDateRange,
  opts: {
    metric?: string;
    q?: string;
    contentType?: string;
    tier?: string;
    sort?: string;
    page?: number;
    limit?: number;
  } = {}
) {
  const fin = await resolveAuthoritativeFinanceSnapshotForAnalytics(creatorId);
  return getCreatorAnalyticsPublicationsListMongo(creatorId, range, fin, opts);
}
