import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import v8 from 'node:v8';
import type { NextFunction, Request, Response } from 'express';
import { getJobQueueStats } from './jobs.ts';
import { getMailStatus } from './mailer.ts';
import { getObjectStorageConfig, headObjectInStorage } from './media.ts';
import { getPaymentGatewayConfig } from './payments.ts';
import { getStorageRoot } from './security.ts';
import { getIstCalendarDate } from './identity.ts';
import { isSuperAdminEmail, type AuthRequest } from '../middleware/auth.ts';
import { getSuperAdminEmails } from './security.ts';
import { checkMongoHealth } from '../db/mongo/health.ts';
import {
  evaluateAlertRulesMongo,
  getSnapshotTelemetryContextMongo,
  recordMonitoringLogMongo,
  recordSystemSnapshotMongo,
  runMonitoringRetentionCleanupMongo,
  upsertTelemetryRollupMongo,
  upsertUserDailyUsageMongo,
} from '../db/mongo/repositories/monitoring.ts';

export type MonitoringEnvName = 'preview' | 'production';
export type MetricSourceBadge = 'Measured' | 'Estimated' | 'Provider Reported' | 'Not Available';
export type TelemetryKind = 'api' | 'origin_static' | 'page_hard' | 'page_spa' | 'storage_op';
export type MonitoringLogSeverity = 'info' | 'warn' | 'error' | 'critical';

export interface MonitoringEnvState {
  valid: boolean;
  environment: MonitoringEnvName | null;
  rawValue: string;
  label: string;
  warning: string | null;
}

// 12 disjoint millisecond histogram buckets:
// [0..10], (10..25], (25..50], (50..100], (100..250], (250..500],
// (500..1000], (1000..2500], (2500..5000], (5000..10000], (10000..30000], (30000..+Inf)
export const LATENCY_BUCKET_BOUNDS_MS = [
  10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, Infinity,
] as const;

export function createEmptyHistogram(): number[] {
  return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

export function getLatencyBucketIndex(durationMs: number): number {
  const val = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  for (let i = 0; i < LATENCY_BUCKET_BOUNDS_MS.length - 1; i += 1) {
    if (val <= LATENCY_BUCKET_BOUNDS_MS[i]) return i;
  }
  return LATENCY_BUCKET_BOUNDS_MS.length - 1;
}

export function mergeHistogramBuckets(target: number[], addition: number[]): number[] {
  for (let i = 0; i < 12; i += 1) {
    target[i] = (target[i] || 0) + (addition[i] || 0);
  }
  return target;
}

/**
 * Computes "Estimated Histogram P95" via linear interpolation inside the 12 disjoint latency buckets.
 * Returns null ("Not Available") if total sample count < 2 or if the 95th percentile falls inside
 * the unbounded +Inf tail bucket (>30,000 ms), avoiding arbitrary extrapolation.
 */
export function interpolateHistogramP95(buckets: number[] | null | undefined): number | null {
  if (!Array.isArray(buckets) || buckets.length < 12) return null;
  let total = 0;
  for (let i = 0; i < 12; i += 1) {
    total += Math.max(0, Number(buckets[i] || 0));
  }
  if (total < 2) return null;

  const targetRank = 0.95 * total;
  let cumulative = 0;
  for (let idx = 0; idx < 12; idx += 1) {
    const count = Math.max(0, Number(buckets[idx] || 0));
    cumulative += count;
    if (cumulative >= targetRank) {
      if (idx === 11) {
        // Tail bucket (30,000 .. +Inf) has no defensible upper bound
        return null;
      }
      const prevEdge = idx === 0 ? 0 : LATENCY_BUCKET_BOUNDS_MS[idx - 1];
      const upperEdge = LATENCY_BUCKET_BOUNDS_MS[idx];
      const prevCum = cumulative - count;
      const fraction = count > 0 ? Math.max(0, Math.min(1, (targetRank - prevCum) / count)) : 0;
      return Math.round((prevEdge + fraction * (upperEdge - prevEdge)) * 10) / 10;
    }
  }
  return null;
}

export function getMonitoringEnvState(): MonitoringEnvState {
  const rawValue = String(process.env.MONITORING_ENV || '').trim();
  if (rawValue === 'preview') {
    return {
      valid: true,
      environment: 'preview',
      rawValue,
      label: 'AI Studio Preview',
      warning: null,
    };
  }
  if (rawValue === 'production') {
    return {
      valid: true,
      environment: 'production',
      rawValue,
      label: 'Render Production',
      warning: null,
    };
  }
  return {
    valid: false,
    environment: null,
    rawValue,
    label: 'Misconfigured / Unset',
    warning:
      rawValue.length === 0
        ? 'MONITORING_ENV is not set. Monitoring DB persistence and alert seeding are paused until MONITORING_ENV is explicitly set to "preview" or "production".'
        : `MONITORING_ENV="${rawValue}" is invalid (expected exact lowercase "preview" or "production"). Monitoring DB persistence and alert seeding are paused.`,
  };
}

// ===== SAFE SECONDARY LOG REDACTOR + STRICT ALLOWLIST LOGGER =====
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  [/\bsp1\.[A-Za-z0-9_.-]+/g, 'sp1.[REDACTED]'],
  [/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://[REDACTED]'],
  [/X-Amz-Signature=[a-fA-F0-9]+/gi, 'X-Amz-Signature=[REDACTED]'],
  [/X-Amz-Credential=[^&\s]+/gi, 'X-Amz-Credential=[REDACTED]'],
  [/(password|secret|token|bearer|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]'],
];

export function redactDiagnosticText(input: string, maxLen = 400): string {
  let text = String(input || '').replace(/[\r\n\t]+/g, ' ').trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (text.length > maxLen) {
    return `${text.slice(0, maxLen - 3)}...`;
  }
  return text;
}

const ALLOWED_META_KEYS = new Set([
  'routeKey',
  'method',
  'statusCode',
  'durationMs',
  'bytes',
  'bucket',
  'env',
  'count',
  'reason',
  'jobName',
  'ruleKey',
  'table',
  'backlog',
  'threshold',
  'value',
]);

export interface AllowedMonitoringLogInput {
  severity: MonitoringLogSeverity;
  service: string;
  category: string;
  code?: string;
  message: string;
  meta?: Record<string, string | number | boolean | null>;
}

export interface MonitoringRingLogEntry {
  id: string;
  environment: string;
  severity: MonitoringLogSeverity;
  service: string;
  category: string;
  code: string | null;
  message: string;
  metaJson: Record<string, string | number | boolean | null> | null;
  createdAt: string;
}

const LOG_RING_LIMIT = 250;
const recentLogsRing: MonitoringRingLogEntry[] = [];
let logBacklogThrottleActive = false;
let pendingLogQueue: Array<{
  environment: MonitoringEnvName;
  severity: MonitoringLogSeverity;
  service: string;
  category: string;
  code: string | null;
  message: string;
  metaJson: Record<string, string | number | boolean | null> | null;
  createdAt: Date;
}> = [];
const MAX_PENDING_LOGS = 200;

export function recordMonitoringLog(input: AllowedMonitoringLogInput): void {
  const envState = getMonitoringEnvState();
  const sanitizedMsg = redactDiagnosticText(input.message, 400);
  const service = redactDiagnosticText(input.service, 60) || 'system';
  const category = redactDiagnosticText(input.category, 60) || 'runtime';
  const code = input.code ? redactDiagnosticText(input.code, 60) : null;

  let safeMeta: Record<string, string | number | boolean | null> | null = null;
  if (input.meta && typeof input.meta === 'object') {
    const cleaned: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(input.meta)) {
      if (!ALLOWED_META_KEYS.has(k)) continue;
      if (typeof v === 'string') {
        cleaned[k] = redactDiagnosticText(v, 160);
      } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
        cleaned[k] = v;
      }
    }
    if (Object.keys(cleaned).length > 0) safeMeta = cleaned;
  }

  const now = new Date();
  recentLogsRing.unshift({
    id: `ram-${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
    environment: envState.environment || 'misconfigured',
    severity: input.severity,
    service,
    category,
    code,
    message: sanitizedMsg,
    metaJson: safeMeta,
    createdAt: now.toISOString(),
  });
  if (recentLogsRing.length > LOG_RING_LIMIT) {
    recentLogsRing.length = LOG_RING_LIMIT;
  }

  if (!envState.valid || !envState.environment) return;
  if (logBacklogThrottleActive && input.severity === 'info') return;

  if (pendingLogQueue.length < MAX_PENDING_LOGS) {
    pendingLogQueue.push({
      environment: envState.environment,
      severity: input.severity,
      service,
      category,
      code,
      message: sanitizedMsg,
      metaJson: safeMeta,
      createdAt: now,
    });
  }
}

export function getRecentRingLogs() {
  return recentLogsRing.slice(0, 100);
}

// ===== REPOSITORY-DECLARED PRODUCTION CONFIG READER (READ-ONLY) =====
export interface RepoProductionConfig {
  sourceLabel: string;
  disclaimer: string;
  serviceName: string | null;
  webPlan: string | null;
  webRamLimitLabel: string | null;
  webCpuLabel: string | null;
  nodeVersion: string | null;
  nodeOptions: string | null;
  nodeHeapLimitMb: number | null;
  mongoMaxPoolSize: number | null;
  productionDomain: string | null;
  providerApiConfigured: boolean;
  providerApiMessage: string;
}

let cachedRepoConfig: RepoProductionConfig | null = null;

export function getRepoProductionConfig(): RepoProductionConfig {
  if (cachedRepoConfig) {
    return {
      ...cachedRepoConfig,
      providerApiConfigured: Boolean((process.env.RENDER_API_KEY || '').trim()),
    };
  }

  let rawYaml = '';
  try {
    rawYaml = fs.readFileSync(path.resolve(process.cwd(), 'render.yaml'), 'utf8');
  } catch {
    rawYaml = '';
  }

  const serviceName = rawYaml.match(/name:\s*([^\r\n#]+)/)?.[1]?.trim() || 'scholarpress';
  const webPlanMatch = rawYaml.match(/runtime:\s*node[\s\S]*?plan:\s*([^\r\n#]+)/);
  const webPlan = webPlanMatch ? webPlanMatch[1].trim() : null;
  const nodeVersionMatch = rawYaml.match(/key:\s*NODE_VERSION\s*\n\s*value:\s*"?([^"\r\n]+)"?/);
  const nodeOptsMatch = rawYaml.match(/key:\s*NODE_OPTIONS\s*\n\s*value:\s*"?([^"\r\n]+)"?/);
  const poolMatch = rawYaml.match(/key:\s*MONGODB_MAX_POOL_SIZE\s*\n\s*value:\s*"?(\d+)"?/);
  const appBaseMatch = rawYaml.match(/key:\s*APP_BASE_URL\s*\n\s*value:\s*"?([^"\r\n]+)"?/);

  const nodeOptions = nodeOptsMatch ? nodeOptsMatch[1].trim() : null;
  const heapMbMatch = nodeOptions?.match(/--max-old-space-size=(\d+)/);
  const nodeHeapLimitMb = heapMbMatch ? Number(heapMbMatch[1]) : null;

  const isFreeWeb = webPlan?.toLowerCase() === 'free';

  cachedRepoConfig = {
    sourceLabel: 'Repository-Declared (render.yaml)',
    disclaimer:
      'Values below are parsed strictly from render.yaml in this repository. They are NOT live telemetry from Render Production and cannot confirm runtime changes made outside git.',
    serviceName,
    webPlan,
    webRamLimitLabel: isFreeWeb ? '512 MB (Render Free tier spec)' : webPlan ? `${webPlan} plan` : null,
    webCpuLabel: isFreeWeb ? '0.1 CPU (Render Free tier spec)' : null,
    nodeVersion: nodeVersionMatch ? nodeVersionMatch[1].trim() : null,
    nodeOptions,
    nodeHeapLimitMb,
    mongoMaxPoolSize: poolMatch ? Number(poolMatch[1]) : null,
    productionDomain: appBaseMatch ? appBaseMatch[1].trim() : null,
    providerApiConfigured: Boolean((process.env.RENDER_API_KEY || '').trim()),
    providerApiMessage:
      'Render Provider API key (RENDER_API_KEY) is not configured. Provider-confirmed production CPU, RAM, and restart counts are unavailable.',
  };
  return cachedRepoConfig;
}

// ===== SERVER BOOT & PROCESS / CONTAINER SAMPLERS =====
const serverBootAt = new Date();
let lastCpuUsage = process.cpuUsage();
let lastCpuWallMs = Date.now();
let latestProcessCpuPct = 0;

const eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
try {
  eventLoopHistogram.enable();
} catch {
  // Ignore if unsupported
}

function readCgroupNumber(candidates: string[]): number | null {
  for (const filePath of candidates) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      const num = Number(raw);
      if (Number.isFinite(num) && num >= 0) return num;
    } catch {
      // Not present in this OS/cgroup version
    }
  }
  return null;
}

function readCgroupCpuLimitCores(): number | null {
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim();
    const parts = raw.split(/\s+/);
    if (parts.length === 2 && parts[0] !== 'max') {
      const quota = Number(parts[0]);
      const period = Number(parts[1]);
      if (quota > 0 && period > 0) return Math.round((quota / period) * 100) / 100;
    }
  } catch {}
  try {
    const quota = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_quota_us', 'utf8').trim());
    const period = Number(fs.readFileSync('/sys/fs/cgroup/cpu/cpu.cfs_period_us', 'utf8').trim());
    if (quota > 0 && period > 0) return Math.round((quota / period) * 100) / 100;
  } catch {}
  return null;
}

function computeDirSizeBounded(dirPath: string, maxFiles = 3000): { bytes: number; files: number; truncated: boolean } {
  let bytes = 0;
  let files = 0;
  let truncated = false;
  if (!fs.existsSync(dirPath)) return { bytes: 0, files: 0, truncated: false };

  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (files >= maxFiles) {
        truncated = true;
        return { bytes, files, truncated };
      }
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        try {
          bytes += fs.statSync(full).size;
          files += 1;
        } catch {}
      }
    }
  }
  return { bytes, files, truncated };
}

export function sampleProcessAndHostResources() {
  const nowMs = Date.now();
  const elapsedMs = Math.max(100, nowMs - lastCpuWallMs);
  const cpuDelta = process.cpuUsage(lastCpuUsage);
  lastCpuUsage = process.cpuUsage();
  lastCpuWallMs = nowMs;

  const totalCpuMicros = cpuDelta.user + cpuDelta.system;
  const hostCores = Math.max(1, os.cpus().length);
  const cgroupCpuCores = readCgroupCpuLimitCores();
  const effectiveCores = cgroupCpuCores && cgroupCpuCores > 0 ? Math.min(hostCores, cgroupCpuCores) : hostCores;
  const cpuPct = Math.min(100, Math.max(0, (totalCpuMicros / (elapsedMs * 1000 * effectiveCores)) * 100));
  latestProcessCpuPct = Math.round(cpuPct * 100) / 100;

  const mem = process.memoryUsage();
  const heapStats = v8.getHeapStatistics();
  const hostTotalMem = os.totalmem();
  const hostFreeMem = os.freemem();

  const cgroupMemUsed = readCgroupNumber([
    '/sys/fs/cgroup/memory.current',
    '/sys/fs/cgroup/memory/memory.usage_in_bytes',
  ]);
  const cgroupMemLimitRaw = readCgroupNumber([
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  ]);
  // Kernel often sets cgroup v1 unlimited limit to ~9e18 bytes; ignore if larger than 4x host RAM
  const cgroupMemLimit =
    cgroupMemLimitRaw !== null && cgroupMemLimitRaw > 0 && cgroupMemLimitRaw <= hostTotalMem * 4
      ? cgroupMemLimitRaw
      : null;

  const elP50Ms = Number.isFinite(eventLoopHistogram.percentile(50))
    ? Math.round((eventLoopHistogram.percentile(50) / 1e6) * 100) / 100
    : null;
  const elP95Ms = Number.isFinite(eventLoopHistogram.percentile(95))
    ? Math.round((eventLoopHistogram.percentile(95) / 1e6) * 100) / 100
    : null;
  const elMaxMs = Number.isFinite(eventLoopHistogram.max)
    ? Math.round((eventLoopHistogram.max / 1e6) * 100) / 100
    : null;

  const storageRoot = getStorageRoot();
  let diskStats: { path: string; totalBytes: number; freeBytes: number; usedBytes: number } | null = null;
  try {
    const probeTarget = fs.existsSync(storageRoot) ? storageRoot : process.cwd();
    const st = fs.statfsSync(probeTarget);
    const totalBytes = Number(st.blocks) * Number(st.bsize);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    diskStats = {
      path: probeTarget,
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
    };
  } catch {
    diskStats = null;
  }

  const localStorageSize = computeDirSizeBounded(storageRoot);
  const localThumbsSize = computeDirSizeBounded(path.join(storageRoot, '.thumbs'));
  const localChunksSize = computeDirSizeBounded(path.join(storageRoot, '.chunks'));

  return {
    collectedAt: new Date(nowMs).toISOString(),
    nodeProcess: {
      pid: process.pid,
      nodeVersion: process.version,
      uptimeSeconds: Math.round(process.uptime()),
      bootAt: serverBootAt.toISOString(),
      processCpuPct: latestProcessCpuPct,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      heapLimitBytes: heapStats.heap_size_limit,
      externalBytes: mem.external,
      arrayBuffersBytes: mem.arrayBuffers,
      heapUtilizationPct:
        heapStats.heap_size_limit > 0
          ? Math.round((mem.heapUsed / heapStats.heap_size_limit) * 1000) / 10
          : null,
      eventLoopP50Ms: elP50Ms,
      eventLoopP95Ms: elP95Ms,
      eventLoopMaxMs: elMaxMs,
    },
    hostContainer: {
      platform: os.platform(),
      arch: os.arch(),
      osRelease: os.release(),
      cpuModel: os.cpus()[0]?.model || null,
      hostCpuCores: hostCores,
      cgroupCpuLimitCores: cgroupCpuCores,
      loadAvg1m: Math.round((os.loadavg()[0] || 0) * 100) / 100,
      loadAvg5m: Math.round((os.loadavg()[1] || 0) * 100) / 100,
      loadAvg15m: Math.round((os.loadavg()[2] || 0) * 100) / 100,
      hostTotalMemBytes: hostTotalMem,
      hostFreeMemBytes: hostFreeMem,
      cgroupMemUsedBytes: cgroupMemUsed,
      cgroupMemLimitBytes: cgroupMemLimit,
      containerMemUsedBytes: cgroupMemUsed ?? Math.max(0, hostTotalMem - hostFreeMem),
      containerMemLimitBytes: cgroupMemLimit ?? hostTotalMem,
      containerMemSource: cgroupMemLimit !== null ? 'Linux cgroup' : 'OS host memory (node:os)',
    },
    disk: {
      filesystem: diskStats,
      localStorageDir: localStorageSize,
      localThumbsDir: localThumbsSize,
      localChunksDir: localChunksSize,
    },
    gpu: {
      available: false,
      status: 'Not Available',
      message: 'GPU metrics are not exposed by the current hosting environment.',
    },
  };
}

// ===== LIVE IN-MEMORY TELEMETRY BUFFERS (BOUNDED) =====
interface RollupAccumulator {
  environment: MonitoringEnvName;
  bucketHour: Date;
  kind: TelemetryKind;
  routeKey: string;
  method: string;
  hitCount: number;
  error4xx: number;
  error5xx: number;
  timeoutCount: number;
  latencySumMs: number;
  latencyMaxMs: number;
  latencyBuckets: number[];
  bytesIn: number;
  bytesOut: number;
  vitalsTtfbSamples: number;
  vitalsTtfbSumMs: number;
  vitalsFcpSamples: number;
  vitalsFcpSumMs: number;
  vitalsLcpSamples: number;
  vitalsLcpSumMs: number;
  vitalsInpSamples: number;
  vitalsInpSumMs: number;
  vitalsLoadSamples: number;
  vitalsLoadSumMs: number;
}

const MAX_ROLLUP_BUFFER_KEYS = 450;
const rollupBuffer = new Map<string, RollupAccumulator>();

interface UserDailyDelta {
  environment: MonitoringEnvName;
  userId: number;
  usageDate: string; // YYYY-MM-DD (IST)
  apiRequests: number;
  errorRequests: number;
  bytesIn: number;
  bytesOut: number;
  handlerDurationMs: number;
}

const MAX_USER_LRU_SIZE = 500;
const MAX_PENDING_USER_RETRY = 1000;
const userDeltaBuffer = new Map<string, UserDailyDelta>(); // insertion order = LRU order
const pendingUserRetryQueue: UserDailyDelta[] = [];

// Live 60-second sliding ring (per 5s slot => 12 slots = 60s)
interface MinuteSlot {
  slotEpoch: number;
  apiHits: number;
  apiErrors: number;
  apiLatencySumMs: number;
  apiBuckets: number[];
  apiBytesIn: number;
  apiBytesOut: number;
  originStaticHits: number;
  originStaticBytesOut: number;
}
const SLIDING_SLOT_MS = 5_000;
const SLIDING_SLOT_COUNT = 12;
const slidingSlots = new Map<number, MinuteSlot>();

function recordSlidingWindowSample(params: {
  kind: 'api' | 'origin_static';
  statusCode: number;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
}) {
  const slotEpoch = Math.floor(Date.now() / SLIDING_SLOT_MS);
  let slot = slidingSlots.get(slotEpoch);
  if (!slot) {
    slot = {
      slotEpoch,
      apiHits: 0,
      apiErrors: 0,
      apiLatencySumMs: 0,
      apiBuckets: createEmptyHistogram(),
      apiBytesIn: 0,
      apiBytesOut: 0,
      originStaticHits: 0,
      originStaticBytesOut: 0,
    };
    slidingSlots.set(slotEpoch, slot);
    // Keep strictly bounded to recent slots
    const minKeep = slotEpoch - SLIDING_SLOT_COUNT - 2;
    for (const k of slidingSlots.keys()) {
      if (k < minKeep) slidingSlots.delete(k);
    }
  }
  if (params.kind === 'api') {
    slot.apiHits += 1;
    if (params.statusCode >= 500 || params.statusCode === 408 || params.statusCode === 504) {
      slot.apiErrors += 1;
    }
    slot.apiLatencySumMs += Math.round(params.durationMs);
    slot.apiBuckets[getLatencyBucketIndex(params.durationMs)] += 1;
    slot.apiBytesIn += params.bytesIn;
    slot.apiBytesOut += params.bytesOut;
  } else {
    slot.originStaticHits += 1;
    slot.originStaticBytesOut += params.bytesOut;
  }
}

export function getLiveMinuteMetrics() {
  const nowSlot = Math.floor(Date.now() / SLIDING_SLOT_MS);
  const cutoff = nowSlot - SLIDING_SLOT_COUNT;
  let apiHits = 0;
  let apiErrors = 0;
  let apiLatencySumMs = 0;
  const buckets = createEmptyHistogram();
  let apiBytesIn = 0;
  let apiBytesOut = 0;
  let originStaticHits = 0;
  let originStaticBytesOut = 0;

  for (const [k, s] of slidingSlots.entries()) {
    if (k < cutoff) continue;
    apiHits += s.apiHits;
    apiErrors += s.apiErrors;
    apiLatencySumMs += s.apiLatencySumMs;
    mergeHistogramBuckets(buckets, s.apiBuckets);
    apiBytesIn += s.apiBytesIn;
    apiBytesOut += s.apiBytesOut;
    originStaticHits += s.originStaticHits;
    originStaticBytesOut += s.originStaticBytesOut;
  }

  return {
    apiReqPerMin: apiHits,
    apiErrorCount: apiErrors,
    apiAvgMs: apiHits > 0 ? Math.round((apiLatencySumMs / apiHits) * 10) / 10 : null,
    apiP95Ms: interpolateHistogramP95(buckets),
    apiBytesIn,
    apiBytesOut,
    originStaticHitsPerMin: originStaticHits,
    originStaticBytesOut,
  };
}

function getFloorHour(date = new Date()): Date {
  const d = new Date(date.getTime());
  d.setUTCMinutes(0, 0, 0);
  return d;
}

export function normalizeTelemetryRouteKey(req: Request): string {
  const baseUrl = req.baseUrl || '';
  const routePath = typeof req.route?.path === 'string' ? req.route.path : '';
  if (routePath) {
    const combined = `${baseUrl}${routePath === '/' ? '' : routePath}` || '/';
    return combined.slice(0, 120);
  }
  let p = (req.path || '/').split('?')[0];
  p = p
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/:uuid')
    .replace(/\/\d+/g, '/:id')
    .replace(/\/[A-Za-z0-9_-]{32,}/g, '/:token');
  if (p.startsWith('/assets/')) return '/assets/:bundle';
  if (p.startsWith('/uploads/')) return '/uploads/:asset';
  if (p.startsWith('/content/')) return '/content/:slug';
  if (p.startsWith('/creator-profile/')) return '/creator-profile/:id';
  return p.slice(0, 120) || '/';
}

function getOrCreateRollup(params: {
  environment: MonitoringEnvName;
  bucketHour: Date;
  kind: TelemetryKind;
  routeKey: string;
  method: string;
}): RollupAccumulator | null {
  const key = `${params.environment}|${params.bucketHour.toISOString()}|${params.kind}|${params.routeKey}|${params.method}`;
  const existing = rollupBuffer.get(key);
  if (existing) return existing;

  if (rollupBuffer.size >= MAX_ROLLUP_BUFFER_KEYS) {
    // Collapse excess dynamic paths into an overflow bucket to guarantee bounded RAM
    const overflowKey = `${params.environment}|${params.bucketHour.toISOString()}|${params.kind}|/other|${params.method}`;
    let overflow = rollupBuffer.get(overflowKey);
    if (!overflow) {
      overflow = {
        environment: params.environment,
        bucketHour: params.bucketHour,
        kind: params.kind,
        routeKey: '/other',
        method: params.method,
        hitCount: 0,
        error4xx: 0,
        error5xx: 0,
        timeoutCount: 0,
        latencySumMs: 0,
        latencyMaxMs: 0,
        latencyBuckets: createEmptyHistogram(),
        bytesIn: 0,
        bytesOut: 0,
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
      };
      rollupBuffer.set(overflowKey, overflow);
    }
    return overflow;
  }

  const created: RollupAccumulator = {
    environment: params.environment,
    bucketHour: params.bucketHour,
    kind: params.kind,
    routeKey: params.routeKey,
    method: params.method,
    hitCount: 0,
    error4xx: 0,
    error5xx: 0,
    timeoutCount: 0,
    latencySumMs: 0,
    latencyMaxMs: 0,
    latencyBuckets: createEmptyHistogram(),
    bytesIn: 0,
    bytesOut: 0,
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
  };
  rollupBuffer.set(key, created);
  return created;
}

export function recordStorageOperationTelemetry(params: {
  operation: string;
  durationMs: number;
  bytesIn?: number;
  bytesOut?: number;
  ok: boolean;
}) {
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return;

  const bucketHour = getFloorHour();
  const acc = getOrCreateRollup({
    environment: envState.environment,
    bucketHour,
    kind: 'storage_op',
    routeKey: params.operation.slice(0, 80),
    method: 'S3',
  });
  if (!acc) return;
  const dur = Math.max(0, Math.round(params.durationMs));
  acc.hitCount += 1;
  if (!params.ok) acc.error5xx += 1;
  acc.latencySumMs += dur;
  acc.latencyMaxMs = Math.max(acc.latencyMaxMs, dur);
  acc.latencyBuckets[getLatencyBucketIndex(dur)] += 1;
  acc.bytesIn += Math.max(0, Math.round(params.bytesIn || 0));
  acc.bytesOut += Math.max(0, Math.round(params.bytesOut || 0));
}

export function recordBrowserVitalsSample(params: {
  kind: 'page_hard' | 'page_spa';
  routeKey: string;
  ttfbMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  inpMs: number | null;
  loadMs: number | null;
  spaRenderMs: number | null;
}) {
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return;

  const bucketHour = getFloorHour();
  const acc = getOrCreateRollup({
    environment: envState.environment,
    bucketHour,
    kind: params.kind,
    routeKey: params.routeKey,
    method: 'NAV',
  });
  if (!acc) return;

  acc.hitCount += 1;
  if (params.kind === 'page_spa') {
    if (params.spaRenderMs !== null) {
      const renderMs = Math.max(0, Math.round(params.spaRenderMs));
      acc.latencySumMs += renderMs;
      acc.latencyMaxMs = Math.max(acc.latencyMaxMs, renderMs);
      acc.latencyBuckets[getLatencyBucketIndex(renderMs)] += 1;
    }
    return;
  }

  // Hard load: accumulate real Web Vitals samples & sums
  if (params.ttfbMs !== null) {
    acc.vitalsTtfbSamples += 1;
    acc.vitalsTtfbSumMs += Math.round(params.ttfbMs);
  }
  if (params.fcpMs !== null) {
    acc.vitalsFcpSamples += 1;
    acc.vitalsFcpSumMs += Math.round(params.fcpMs);
  }
  if (params.lcpMs !== null) {
    acc.vitalsLcpSamples += 1;
    acc.vitalsLcpSumMs += Math.round(params.lcpMs);
  }
  if (params.inpMs !== null) {
    acc.vitalsInpSamples += 1;
    acc.vitalsInpSumMs += Math.round(params.inpMs);
  }
  if (params.loadMs !== null) {
    const load = Math.max(0, Math.round(params.loadMs));
    acc.vitalsLoadSamples += 1;
    acc.vitalsLoadSumMs += load;
    acc.latencySumMs += load;
    acc.latencyMaxMs = Math.max(acc.latencyMaxMs, load);
    acc.latencyBuckets[getLatencyBucketIndex(load)] += 1;
  }
}

function bufferUserDailyUsage(params: {
  environment: MonitoringEnvName;
  userId: number;
  isError: boolean;
  bytesIn: number;
  bytesOut: number;
  durationMs: number;
}) {
  const { visitDate } = getIstCalendarDate();
  const mapKey = `${params.environment}:${params.userId}:${visitDate}`;
  let entry = userDeltaBuffer.get(mapKey);
  if (entry) {
    // Refresh LRU order
    userDeltaBuffer.delete(mapKey);
  } else {
    if (userDeltaBuffer.size >= MAX_USER_LRU_SIZE) {
      const oldestKey = userDeltaBuffer.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = userDeltaBuffer.get(oldestKey);
        userDeltaBuffer.delete(oldestKey);
        if (evicted) {
          if (pendingUserRetryQueue.length >= MAX_PENDING_USER_RETRY) {
            pendingUserRetryQueue.shift();
            recordMonitoringLog({
              severity: 'warn',
              service: 'telemetry',
              category: 'buffer',
              code: 'USER_RETRY_QUEUE_OVERFLOW',
              message: 'User daily usage retry queue exceeded 1,000 entries; oldest delta dropped.',
            });
          }
          pendingUserRetryQueue.push(evicted);
        }
      }
    }
    entry = {
      environment: params.environment,
      userId: params.userId,
      usageDate: visitDate,
      apiRequests: 0,
      errorRequests: 0,
      bytesIn: 0,
      bytesOut: 0,
      handlerDurationMs: 0,
    };
  }

  entry.apiRequests += 1;
  if (params.isError) entry.errorRequests += 1;
  entry.bytesIn += params.bytesIn;
  entry.bytesOut += params.bytesOut;
  entry.handlerDurationMs += Math.round(params.durationMs);
  userDeltaBuffer.set(mapKey, entry);
}

function shouldSkipTelemetryPath(reqPath: string): boolean {
  if (!reqPath) return true;
  if (
    reqPath.startsWith('/@') ||
    reqPath.startsWith('/src/') ||
    reqPath.startsWith('/node_modules/')
  ) {
    return true;
  }
  return false;
}

export function createMonitoringMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const reqPath = req.path || '/';
    if (shouldSkipTelemetryPath(reqPath)) {
      return next();
    }

    const startNs = process.hrtime.bigint();
    const startBytesRead = req.socket?.bytesRead || 0;
    let countedOutBytes = 0;

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = ((chunk: unknown, ...args: unknown[]) => {
      if (chunk) {
        countedOutBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      }
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...args);
    }) as typeof res.write;

    res.end = ((chunk?: unknown, ...args: unknown[]) => {
      if (chunk && typeof chunk !== 'function') {
        countedOutBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
      }
      return (origEnd as (...a: unknown[]) => Response)(chunk, ...args);
    }) as typeof res.end;

    res.on('finish', () => {
      try {
        const durationMs = Math.max(0, Number(process.hrtime.bigint() - startNs) / 1e6);
        const socketDelta = Math.max(0, (req.socket?.bytesRead || 0) - startBytesRead);
        const headerContentLen = Number(req.headers['content-length'] || 0);
        const bytesIn =
          socketDelta > 0
            ? socketDelta
            : Number.isFinite(headerContentLen) && headerContentLen > 0
            ? headerContentLen
            : 0;
        const headerOutLen = Number(res.getHeader('content-length') || 0);
        const bytesOut =
          countedOutBytes > 0
            ? countedOutBytes
            : Number.isFinite(headerOutLen) && headerOutLen > 0
            ? headerOutLen
            : 0;

        const isApi = reqPath.startsWith('/api/');
        const kind: 'api' | 'origin_static' = isApi ? 'api' : 'origin_static';
        const statusCode = res.statusCode || 200;

        recordSlidingWindowSample({
          kind,
          statusCode,
          durationMs,
          bytesIn,
          bytesOut,
        });

        const envState = getMonitoringEnvState();
        if (!envState.valid || !envState.environment) return;

        const routeKey = normalizeTelemetryRouteKey(req);
        const method = String(req.method || 'GET').toUpperCase().slice(0, 12);
        const bucketHour = getFloorHour();

        const acc = getOrCreateRollup({
          environment: envState.environment,
          bucketHour,
          kind,
          routeKey,
          method,
        });
        if (acc) {
          const roundedMs = Math.round(durationMs);
          acc.hitCount += 1;
          if (statusCode >= 400 && statusCode < 500) acc.error4xx += 1;
          if (statusCode >= 500) acc.error5xx += 1;
          if (statusCode === 408 || statusCode === 504) acc.timeoutCount += 1;
          acc.latencySumMs += roundedMs;
          acc.latencyMaxMs = Math.max(acc.latencyMaxMs, roundedMs);
          acc.latencyBuckets[getLatencyBucketIndex(durationMs)] += 1;
          acc.bytesIn += bytesIn;
          acc.bytesOut += bytesOut;
        }

        const authUser = (req as AuthRequest).user;
        if (isApi && authUser && authUser.id && !isSuperAdminEmail(authUser.email)) {
          bufferUserDailyUsage({
            environment: envState.environment,
            userId: authUser.id,
            isError: statusCode >= 400,
            bytesIn,
            bytesOut,
            durationMs,
          });
        }

        // Record critical 5xx errors in diagnostic allowlisted log (excluding monitoring endpoints to avoid recursion)
        if (isApi && statusCode >= 500 && !reqPath.startsWith('/api/admin/monitoring')) {
          recordMonitoringLog({
            severity: 'error',
            service: 'express-api',
            category: 'http_5xx',
            code: `HTTP_${statusCode}`,
            message: `${method} ${routeKey} returned HTTP ${statusCode} in ${Math.round(durationMs)}ms`,
            meta: {
              routeKey,
              method,
              statusCode,
              durationMs: Math.round(durationMs),
            },
          });
        }
      } catch {
        // Telemetry must never crash or delay requests
      }
    });

    next();
  };
}

// ===== DATABASE DIAGNOSTICS PROBE (MONGODB-ONLY) =====
export async function probeDatabaseDiagnostics() {
  const report = await checkMongoHealth({ connectIfNeeded: false });
  const quotaMb = Number(process.env.MONITORING_DB_QUOTA_MB || 0);
  const quotaBytes = Number.isFinite(quotaMb) && quotaMb > 0 ? quotaMb * 1024 * 1024 : null;
  const maxPool = Math.max(1, Number(process.env.MONGODB_MAX_POOL_SIZE || 10));
  return {
    status: report.reachable ? ('Operational' as const) : ('Down' as const),
    ...(report.reachable
      ? {}
      : { error: redactDiagnosticText(report.message || 'MongoDB connection check failed') }),
    pingLatencyMs: report.latencyMs,
    engine: 'MongoDB',
    version: null,
    databaseName: report.databaseName,
    dbSizeBytes: null,
    quotaBytes,
    quotaNotice:
      quotaBytes !== null
        ? `Configured explicit limit: ${quotaMb} MB (MONITORING_DB_QUOTA_MB)`
        : 'Storage limit not available from provider.',
    pool: {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      maxConnections: maxPool,
    },
    connections: {
      active: null,
      idle: null,
      waiting: null,
      maxConnections: maxPool,
    },
    stats: {
      cacheHitRatioPct: null,
      xactCommit: 0,
      xactRollback: 0,
      deadlocks: 0,
    },
    pgStatStatementsNote: 'MongoDB monitoring mode active.',
    tables: [],
  };
}

// ===== ALERT RULES EVALUATION (MONGODB-ONLY) =====
async function evaluateAlertRules(
  env: MonitoringEnvName,
  metricsMap: Record<string, number | null>,
  options?: {
    evaluateMongoFn?: typeof evaluateAlertRulesMongo;
  }
): Promise<void> {
  try {
    const fn = options?.evaluateMongoFn ?? evaluateAlertRulesMongo;
    const outcome = await fn(env, metricsMap);
    for (const trig of outcome.triggered) {
      recordMonitoringLog({
        severity: trig.severity === 'critical' ? 'critical' : 'warn',
        service: trig.service,
        category: 'alert_triggered',
        code: trig.ruleKey.toUpperCase(),
        message: `${trig.title} triggered at ${trig.value}${trig.unit} (threshold ${trig.threshold}${trig.unit}).`,
        meta: { ruleKey: trig.ruleKey, value: trig.value, threshold: trig.threshold },
      });
    }
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'alerts',
      category: 'evaluation',
      message: `Alert evaluation failed: ${err instanceof Error ? err.message : 'unknown error'}`,
    });
  }
}

// ===== BUFFER FLUSHERS (ROLLUPS, USER DAILY, LOGS, SNAPSHOTS) =====
let flushingRollups = false;
let flushingUserDeltas = false;
let flushingLogs = false;

export async function flushRollupBuffers(options?: {
  upsertMongoRollup?: typeof upsertTelemetryRollupMongo;
}): Promise<number> {
  if (flushingRollups || rollupBuffer.size === 0) return 0;
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return 0;
  flushingRollups = true;

  const entries = Array.from(rollupBuffer.entries());
  rollupBuffer.clear();
  const upsertFn = options?.upsertMongoRollup ?? upsertTelemetryRollupMongo;
  let flushedCount = 0;
  try {
    for (const [, acc] of entries) {
      await upsertFn({
        environment: acc.environment,
        bucketHour: acc.bucketHour,
        kind: acc.kind,
        routeKey: acc.routeKey,
        method: acc.method,
        hitCount: acc.hitCount,
        error4xx: acc.error4xx,
        error5xx: acc.error5xx,
        timeoutCount: acc.timeoutCount,
        latencySumMs: acc.latencySumMs,
        latencyMaxMs: acc.latencyMaxMs,
        latencyBuckets: acc.latencyBuckets,
        bytesIn: acc.bytesIn,
        bytesOut: acc.bytesOut,
        vitalsTtfbSamples: acc.vitalsTtfbSamples,
        vitalsTtfbSumMs: acc.vitalsTtfbSumMs,
        vitalsFcpSamples: acc.vitalsFcpSamples,
        vitalsFcpSumMs: acc.vitalsFcpSumMs,
        vitalsLcpSamples: acc.vitalsLcpSamples,
        vitalsLcpSumMs: acc.vitalsLcpSumMs,
        vitalsInpSamples: acc.vitalsInpSamples,
        vitalsInpSumMs: acc.vitalsInpSumMs,
        vitalsLoadSamples: acc.vitalsLoadSamples,
        vitalsLoadSumMs: acc.vitalsLoadSumMs,
      });
      flushedCount += 1;
    }
    return flushedCount;
  } catch (err) {
    // Re-queue ONLY unflushed entries so already-flushed rollups are never double-counted
    for (const [k, acc] of entries.slice(flushedCount)) {
      const curr = rollupBuffer.get(k);
      if (curr) {
        curr.hitCount += acc.hitCount;
        curr.error4xx += acc.error4xx;
        curr.error5xx += acc.error5xx;
        curr.timeoutCount += acc.timeoutCount;
        curr.latencySumMs += acc.latencySumMs;
        curr.latencyMaxMs = Math.max(curr.latencyMaxMs, acc.latencyMaxMs);
        mergeHistogramBuckets(curr.latencyBuckets, acc.latencyBuckets);
        curr.bytesIn += acc.bytesIn;
        curr.bytesOut += acc.bytesOut;
      } else if (rollupBuffer.size < MAX_ROLLUP_BUFFER_KEYS) {
        rollupBuffer.set(k, acc);
      }
    }
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'flush',
      message: `MongoDB rollup flush deferred: ${err instanceof Error ? err.message : 'db error'}`,
    });
    return flushedCount;
  } finally {
    flushingRollups = false;
  }
}

export async function flushUserDailyBuffers(options?: {
  upsertMongoUserDaily?: typeof upsertUserDailyUsageMongo;
}): Promise<number> {
  if (flushingUserDeltas || (userDeltaBuffer.size === 0 && pendingUserRetryQueue.length === 0)) return 0;
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return 0;
  flushingUserDeltas = true;

  const combined = new Map<string, UserDailyDelta>();
  while (pendingUserRetryQueue.length > 0) {
    const item = pendingUserRetryQueue.shift()!;
    const key = `${item.environment}:${item.userId}:${item.usageDate}`;
    const existing = combined.get(key);
    if (existing) {
      existing.apiRequests += item.apiRequests;
      existing.errorRequests += item.errorRequests;
      existing.bytesIn += item.bytesIn;
      existing.bytesOut += item.bytesOut;
      existing.handlerDurationMs += item.handlerDurationMs;
    } else {
      combined.set(key, { ...item });
    }
  }
  for (const [, item] of userDeltaBuffer.entries()) {
    const key = `${item.environment}:${item.userId}:${item.usageDate}`;
    const existing = combined.get(key);
    if (existing) {
      existing.apiRequests += item.apiRequests;
      existing.errorRequests += item.errorRequests;
      existing.bytesIn += item.bytesIn;
      existing.bytesOut += item.bytesOut;
      existing.handlerDurationMs += item.handlerDurationMs;
    } else {
      combined.set(key, { ...item });
    }
  }
  userDeltaBuffer.clear();

  const items = Array.from(combined.values());
  let flushedCount = 0;
  const upsertFn = options?.upsertMongoUserDaily ?? upsertUserDailyUsageMongo;
  try {
    for (const item of items) {
      await upsertFn({
        environment: item.environment,
        userId: item.userId,
        usageDate: item.usageDate,
        apiRequests: item.apiRequests,
        errorRequests: item.errorRequests,
        bytesIn: item.bytesIn,
        bytesOut: item.bytesOut,
        handlerDurationMs: item.handlerDurationMs,
      });
      flushedCount += 1;
    }
    return flushedCount;
  } catch (err) {
    const remaining = items.slice(flushedCount);
    for (const r of remaining) {
      if (pendingUserRetryQueue.length < MAX_PENDING_USER_RETRY) {
        pendingUserRetryQueue.push(r);
      }
    }
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'flush',
      message: `MongoDB user daily usage flush deferred (${remaining.length} deltas queued): ${
        err instanceof Error ? err.message : 'db error'
      }`,
    });
    return flushedCount;
  } finally {
    flushingUserDeltas = false;
  }
}

export async function flushPendingLogs(options?: {
  insertMongoLog?: typeof recordMonitoringLogMongo;
}): Promise<number> {
  if (flushingLogs || pendingLogQueue.length === 0) return 0;
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return 0;
  flushingLogs = true;

  const batch = pendingLogQueue;
  pendingLogQueue = [];
  const insertMongoLog = options?.insertMongoLog ?? recordMonitoringLogMongo;
  let flushedCount = 0;
  try {
    for (let i = 0; i < batch.length; i += 1) {
      const entry = batch[i];
      try {
        await insertMongoLog({
          environment: entry.environment,
          severity: entry.severity,
          service: entry.service,
          category: entry.category,
          code: entry.code,
          message: entry.message,
          metaJson: entry.metaJson,
          now: entry.createdAt,
        });
        flushedCount += 1;
      } catch {
        const remaining = batch.slice(i);
        if (pendingLogQueue.length + remaining.length <= MAX_PENDING_LOGS) {
          pendingLogQueue.unshift(...remaining);
        }
        break;
      }
    }
    return flushedCount;
  } finally {
    flushingLogs = false;
  }
}

export async function captureAndPersistSnapshot(options?: {
  getMongoContextFn?: typeof getSnapshotTelemetryContextMongo;
  recordMongoSnapshotFn?: typeof recordSystemSnapshotMongo;
  evaluateMongoRulesFn?: typeof evaluateAlertRulesMongo;
}): Promise<void> {
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return;
  const env = envState.environment;

  try {
    await flushRollupBuffers();
    await flushPendingLogs();

    const resData = sampleProcessAndHostResources();
    const live = getLiveMinuteMetrics();

    const ctxFn = options?.getMongoContextFn ?? getSnapshotTelemetryContextMongo;
    const recFn = options?.recordMongoSnapshotFn ?? recordSystemSnapshotMongo;
    const ctx = await ctxFn({ superAdminEmails: getSuperAdminEmails() });

    let tigrisLatencyMs: number | null = null;
    try {
      if (getObjectStorageConfig()) {
        const t0 = Date.now();
        const head = await headObjectInStorage('__monitoring_health_probe__');
        if (head.status === 404 || head.status === 200) {
          tigrisLatencyMs = Date.now() - t0;
        }
      }
    } catch {}

    await recFn({
      environment: env,
      recordedAt: new Date(),
      processCpuPct: Math.round(resData.nodeProcess.processCpuPct * 100) / 100,
      processRssBytes: resData.nodeProcess.rssBytes,
      processHeapUsedBytes: resData.nodeProcess.heapUsedBytes,
      processHeapTotalBytes: resData.nodeProcess.heapTotalBytes,
      processHeapLimitBytes: resData.nodeProcess.heapLimitBytes,
      eventLoopP95Ms:
        resData.nodeProcess.eventLoopP95Ms !== null
          ? Math.round(resData.nodeProcess.eventLoopP95Ms * 100) / 100
          : null,
      containerMemUsedBytes: resData.hostContainer.containerMemUsedBytes,
      containerMemLimitBytes: resData.hostContainer.containerMemLimitBytes,
      activeUsersCount: ctx.activeUsersCount,
      apiReqPerMin: live.apiReqPerMin,
      apiAvgMs: live.apiAvgMs !== null ? Math.round(live.apiAvgMs * 100) / 100 : null,
      apiP95Ms: live.apiP95Ms !== null ? Math.round(live.apiP95Ms * 100) / 100 : null,
      apiErrorCount: live.apiErrorCount,
      apiBytesIn: live.apiBytesIn,
      apiBytesOut: live.apiBytesOut,
      originStaticBytesOut: live.originStaticBytesOut,
      dbSizeBytes: ctx.dbSizeBytes,
      dbActiveConns: ctx.dbActiveConns,
      tigrisTrackedBytes: ctx.tigrisTrackedBytes,
      tigrisLatencyMs,
    });

    await evaluateAlertRules(
      env,
      {
        process_cpu_pct: resData.nodeProcess.processCpuPct,
        heap_utilization_pct: resData.nodeProcess.heapUtilizationPct,
        event_loop_p95_ms: resData.nodeProcess.eventLoopP95Ms,
        api_p95_ms: live.apiP95Ms,
        api_error_count_1m: live.apiErrorCount,
        db_pool_utilization_pct: null,
        tigris_latency_ms: tigrisLatencyMs,
      },
      { evaluateMongoFn: options?.evaluateMongoRulesFn }
    );
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'snapshot',
      message: `Snapshot tick warning: ${err instanceof Error ? err.message : 'unknown error'}`,
    });
  }
}

// ===== BOUNDED RETENTION CLEANUP (MONGODB-ONLY) =====
let cleanupRunning = false;
let catchUpTimer: ReturnType<typeof setTimeout> | null = null;

export async function runMonitoringRetentionCleanup(options?: {
  runMongoRetentionFn?: typeof runMonitoringRetentionCleanupMongo;
}): Promise<{
  skipped: boolean;
  deleted: Record<string, number>;
  backlogDetected: boolean;
}> {
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment || cleanupRunning) {
    return { skipped: true, deleted: {}, backlogDetected: false };
  }
  cleanupRunning = true;
  const env = envState.environment;

  try {
    const fn = options?.runMongoRetentionFn ?? runMonitoringRetentionCleanupMongo;
    const cutoffDate = getIstCalendarDate(
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    ).visitDate;
    const res = await fn(env, { istCutoffDate30d: cutoffDate });
    if (res.shouldThrottleInfoLogs) {
      logBacklogThrottleActive = true;
      recordMonitoringLog({
        severity: 'warn',
        service: 'telemetry',
        category: 'retention',
        code: 'LOG_BACKLOG_THROTTLE',
        message: `monitoring_logs reached ${res.totalLogs} rows (>10,000); non-critical info DB logging throttled while catch-up cleanup runs.`,
        meta: { backlog: res.totalLogs },
      });
    } else {
      logBacklogThrottleActive = false;
    }
    if (res.backlogDetected && !catchUpTimer) {
      catchUpTimer = setTimeout(() => {
        catchUpTimer = null;
        runMonitoringRetentionCleanup(options).catch(() => {});
      }, 60_000);
      catchUpTimer.unref?.();
    }
    return { skipped: false, deleted: res.deleted, backlogDetected: res.backlogDetected };
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'retention',
      message: `MongoDB retention cleanup warning: ${err instanceof Error ? err.message : 'db error'}`,
    });
    return {
      skipped: false,
      deleted: { snapshots: 0, rollups: 0, userDaily: 0, alerts: 0, logs: 0 },
      backlogDetected: false,
    };
  } finally {
    cleanupRunning = false;
  }
}

// ===== COLLECTOR TIMERS & GRACEFUL FLUSH =====
let initTimer: ReturnType<typeof setTimeout> | null = null;
let snapshotTimer: ReturnType<typeof setInterval> | null = null;
let userFlushTimer: ReturnType<typeof setInterval> | null = null;
let retentionTimer: ReturnType<typeof setInterval> | null = null;
let collectorStarted = false;

export function isMonitoringCollectorActive(): boolean {
  return Boolean(initTimer || snapshotTimer || userFlushTimer || retentionTimer || catchUpTimer);
}

export function stopMonitoringCollector(): void {
  if (initTimer) {
    clearTimeout(initTimer);
    initTimer = null;
  }
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
  if (userFlushTimer) {
    clearInterval(userFlushTimer);
    userFlushTimer = null;
  }
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
  if (catchUpTimer) {
    clearTimeout(catchUpTimer);
    catchUpTimer = null;
  }
  collectorStarted = false;
}

export function startMonitoringCollector(): void {
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) {
    console.warn(`[monitoring] ${envState.warning}`);
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'config',
      code: 'MONITORING_ENV_INVALID',
      message: envState.warning || 'MONITORING_ENV is unset or invalid.',
    });
    return;
  }

  const env = envState.environment;
  if (collectorStarted && snapshotTimer) {
    return;
  }
  stopMonitoringCollector();
  collectorStarted = true;

  recordMonitoringLog({
    severity: 'info',
    service: 'telemetry',
    category: 'lifecycle',
    code: 'COLLECTOR_STARTED_MONGO',
    message: `Monitoring collector initialized on mongodb for environment="${env}" (${envState.label}).`,
    meta: { env },
  });

  // Initial snapshot after 4s warm-up (tracked so shutdown clears it cleanly)
  initTimer = setTimeout(() => {
    initTimer = null;
    captureAndPersistSnapshot().catch(() => {});
  }, 4_000);
  initTimer.unref?.();

  if (!snapshotTimer) {
    snapshotTimer = setInterval(() => {
      captureAndPersistSnapshot().catch(() => {});
    }, 60_000);
    snapshotTimer.unref?.();
  }

  if (!userFlushTimer) {
    userFlushTimer = setInterval(() => {
      flushUserDailyBuffers().catch(() => {});
    }, 5 * 60_000);
    userFlushTimer.unref?.();
  }

  if (!retentionTimer) {
    retentionTimer = setInterval(() => {
      runMonitoringRetentionCleanup().catch(() => {});
    }, 15 * 60_000);
    retentionTimer.unref?.();
  }
}

export async function flushMonitoringBuffers(): Promise<void> {
  stopMonitoringCollector();
  await Promise.allSettled([
    flushRollupBuffers(),
    flushUserDailyBuffers(),
    flushPendingLogs(),
  ]);
}

// ===== QUERY & PROJECTION HELPERS FOR /api/admin/monitoring/* =====
export type MonitoringRange = 'live' | '1h' | '24h' | '7d' | '30d';

export function parseMonitoringRange(raw: unknown): MonitoringRange {
  const s = String(raw || '24h').toLowerCase().trim();
  if (s === 'live' || s === '1h' || s === '24h' || s === '7d' || s === '30d') return s;
  return '24h';
}

export function rangeToSinceDate(range: MonitoringRange): Date {
  const now = Date.now();
  switch (range) {
    case 'live':
      return new Date(now - 15 * 60 * 1000);
    case '1h':
      return new Date(now - 60 * 60 * 1000);
    case '24h':
      return new Date(now - 24 * 60 * 60 * 1000);
    case '7d':
      return new Date(now - 7 * 24 * 60 * 60 * 1000);
    case '30d':
      return new Date(now - 30 * 24 * 60 * 60 * 1000);
  }
}
