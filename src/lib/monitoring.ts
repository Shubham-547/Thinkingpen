import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import v8 from 'node:v8';
import type { NextFunction, Request, Response } from 'express';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { db, pool } from '../db/index.ts';
import {
  adminSettings,
  contentFiles,
  contents,
  monitoringAlertEvents,
  monitoringAlertRules,
  monitoringLogs,
  monitoringSystemSnapshots,
  monitoringTelemetryRollups,
  monitoringUserDailyUsage,
  payments,
  userActivitySessions,
  users,
} from '../db/schema.ts';
import { getCacheStats, getOrCompute, invalidateCache } from './cache.ts';
import { getIstCalendarDate } from './identity.ts';
import { getJobQueueStats } from './jobs.ts';
import { getMailStatus } from './mailer.ts';
import { getObjectStorageConfig, headObjectInStorage } from './media.ts';
import { getPaymentGatewayConfig } from './payments.ts';
import { getStorageRoot } from './security.ts';
import { isSuperAdminEmail, type AuthRequest } from '../middleware/auth.ts';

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
  [/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgres://[REDACTED]'],
  [/X-Amz-Signature=[a-fA-F0-9]+/gi, 'X-Amz-Signature=[REDACTED]'],
  [/X-Amz-Credential=[^&\s]+/gi, 'X-Amz-Credential=[REDACTED]'],
  [/(password|secret|token|api[_-]?key|access[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]'],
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
  pgPoolMax: number | null;
  postgresPlan: string | null;
  postgresStorageLimitLabel: string | null;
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
  const poolMatch = rawYaml.match(/key:\s*PG_POOL_MAX\s*\n\s*value:\s*"?(\d+)"?/);
  const appBaseMatch = rawYaml.match(/key:\s*APP_BASE_URL\s*\n\s*value:\s*"?([^"\r\n]+)"?/);
  const dbSectionMatch = rawYaml.match(/databases:[\s\S]*?plan:\s*([^\r\n#]+)/);
  const postgresPlan = dbSectionMatch ? dbSectionMatch[1].trim() : null;

  const nodeOptions = nodeOptsMatch ? nodeOptsMatch[1].trim() : null;
  const heapMbMatch = nodeOptions?.match(/--max-old-space-size=(\d+)/);
  const nodeHeapLimitMb = heapMbMatch ? Number(heapMbMatch[1]) : null;

  const isFreeWeb = webPlan?.toLowerCase() === 'free';
  const isFreeDb = postgresPlan?.toLowerCase() === 'free';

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
    pgPoolMax: poolMatch ? Number(poolMatch[1]) : null,
    postgresPlan,
    postgresStorageLimitLabel: isFreeDb ? '1 GB (Render Free PostgreSQL spec)' : null,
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

// ===== DATABASE, TIGRIS & SUBSYSTEM PROBES =====
export async function probeDatabaseDiagnostics() {
  const poolMetrics = {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    maxConnections: Number((pool as unknown as { options?: { max?: number } }).options?.max || process.env.PG_POOL_MAX || 12),
  };

  try {
    const t0 = Date.now();
    await db.execute(sql`SELECT 1`);
    const pingLatencyMs = Date.now() - t0;

    let versionStr: string | null = null;
    let dbName: string | null = null;
    let dbSizeBytes: number | null = null;
    let activeConnections: number | null = null;
    let idleConnections: number | null = null;
    let waitingConnections: number | null = null;
    let maxConnections: number | null = null;
    let cacheHitRatioPct: number | null = null;
    let xactCommit = 0;
    let xactRollback = 0;
    let deadlocks = 0;
    let tables: Array<{
      tableName: string;
      liveRows: number;
      deadRows: number;
      totalBytes: number;
      tableBytes: number;
      indexBytes: number;
      seqScan: number;
      idxScan: number;
    }> = [];

    try {
      const infoRes = await db.execute(sql`
        SELECT
          version() AS pg_version,
          current_database() AS db_name,
          pg_database_size(current_database())::bigint AS db_size_bytes,
          current_setting('max_connections')::int AS max_conns
      `);
      const row = (infoRes.rows?.[0] || {}) as Record<string, unknown>;
      versionStr = typeof row.pg_version === 'string' ? row.pg_version.split(' on ')[0] : null;
      dbName = typeof row.db_name === 'string' ? row.db_name : null;
      dbSizeBytes = row.db_size_bytes != null ? Number(row.db_size_bytes) : null;
      maxConnections = row.max_conns != null ? Number(row.max_conns) : null;
    } catch {}

    try {
      const actRes = await db.execute(sql`
        SELECT
          COUNT(*) FILTER (WHERE state = 'active')::int AS active_conns,
          COUNT(*) FILTER (WHERE state = 'idle')::int AS idle_conns,
          COUNT(*) FILTER (WHERE wait_event_type IS NOT NULL AND state = 'active')::int AS waiting_conns
        FROM pg_stat_activity
        WHERE datname = current_database()
      `);
      const row = (actRes.rows?.[0] || {}) as Record<string, unknown>;
      activeConnections = row.active_conns != null ? Number(row.active_conns) : null;
      idleConnections = row.idle_conns != null ? Number(row.idle_conns) : null;
      waitingConnections = row.waiting_conns != null ? Number(row.waiting_conns) : null;
    } catch {}

    try {
      const dbStatRes = await db.execute(sql`
        SELECT
          blks_hit::bigint,
          blks_read::bigint,
          xact_commit::bigint,
          xact_rollback::bigint,
          deadlocks::bigint
        FROM pg_stat_database
        WHERE datname = current_database()
      `);
      const row = (dbStatRes.rows?.[0] || {}) as Record<string, unknown>;
      const hit = Number(row.blks_hit || 0);
      const read = Number(row.blks_read || 0);
      if (hit + read > 0) {
        cacheHitRatioPct = Math.round((hit / (hit + read)) * 10000) / 100;
      }
      xactCommit = Number(row.xact_commit || 0);
      xactRollback = Number(row.xact_rollback || 0);
      deadlocks = Number(row.deadlocks || 0);
    } catch {}

    try {
      const tblRes = await db.execute(sql`
        SELECT
          relname AS table_name,
          COALESCE(n_live_tup, 0)::bigint AS live_rows,
          COALESCE(n_dead_tup, 0)::bigint AS dead_rows,
          pg_total_relation_size(relid)::bigint AS total_bytes,
          pg_relation_size(relid)::bigint AS table_bytes,
          pg_indexes_size(relid)::bigint AS index_bytes,
          COALESCE(seq_scan, 0)::bigint AS seq_scan,
          COALESCE(idx_scan, 0)::bigint AS idx_scan
        FROM pg_stat_user_tables
        ORDER BY pg_total_relation_size(relid) DESC
        LIMIT 60
      `);
      tables = (tblRes.rows || []).map((r: Record<string, unknown>) => ({
        tableName: String(r.table_name || ''),
        liveRows: Number(r.live_rows || 0),
        deadRows: Number(r.dead_rows || 0),
        totalBytes: Number(r.total_bytes || 0),
        tableBytes: Number(r.table_bytes || 0),
        indexBytes: Number(r.index_bytes || 0),
        seqScan: Number(r.seq_scan || 0),
        idxScan: Number(r.idx_scan || 0),
      }));
    } catch {}

    const quotaMb = Number(process.env.MONITORING_DB_QUOTA_MB || 0);
    const quotaBytes = Number.isFinite(quotaMb) && quotaMb > 0 ? quotaMb * 1024 * 1024 : null;

    return {
      status: 'Operational' as const,
      pingLatencyMs,
      engine: 'PostgreSQL',
      version: versionStr,
      databaseName: dbName,
      dbSizeBytes,
      quotaBytes,
      quotaNotice:
        quotaBytes !== null
          ? `Configured explicit limit: ${quotaMb} MB (MONITORING_DB_QUOTA_MB)`
          : 'Storage limit not available from provider.',
      pool: poolMetrics,
      connections: {
        active: activeConnections,
        idle: idleConnections,
        waiting: waitingConnections,
        maxConnections,
      },
      stats: {
        cacheHitRatioPct,
        xactCommit,
        xactRollback,
        deadlocks,
      },
      pgStatStatementsNote:
        'Per-SQL statement digest telemetry (pg_stat_statements) is not assumed or queried unless explicitly enabled; Express API route timing is captured per endpoint instead.',
      tables,
    };
  } catch (err) {
    return {
      status: 'Down' as const,
      error: redactDiagnosticText(err instanceof Error ? err.message : 'Database connection check failed'),
      pingLatencyMs: null,
      engine: 'PostgreSQL',
      version: null,
      databaseName: null,
      dbSizeBytes: null,
      quotaBytes: null,
      quotaNotice: 'Storage limit not available from provider.',
      pool: poolMetrics,
      connections: { active: null, idle: null, waiting: null, maxConnections: null },
      stats: { cacheHitRatioPct: null, xactCommit: 0, xactRollback: 0, deadlocks: 0 },
      pgStatStatementsNote: 'Database unreachable.',
      tables: [],
    };
  }
}

export async function probeTigrisStorageDiagnostics() {
  const cfg = getObjectStorageConfig();
  let headLatencyMs: number | null = null;
  let headStatus = 0;
  let connectivityStatus: 'Operational' | 'Degraded' | 'Not Configured' = 'Not Configured';
  let connectivityNote = 'Object storage environment variables are not configured; using local disk fallback.';

  if (cfg) {
    const t0 = Date.now();
    const head = await headObjectInStorage('__monitoring_health_probe__');
    headLatencyMs = Date.now() - t0;
    headStatus = head.status;
    // HTTP 404 or 200 on signed HEAD confirms SigV4 credentials + TLS + Tigris bucket endpoint reachability
    if (head.status === 404 || head.status === 200) {
      connectivityStatus = 'Operational';
      connectivityNote = `Signed HEAD probe to ${cfg.bucket} returned HTTP ${head.status} in ${headLatencyMs}ms (no test object created).`;
    } else if (head.status === 403) {
      connectivityStatus = 'Degraded';
      connectivityNote = `Signed HEAD probe returned HTTP 403. Verify bucket read/head permissions.`;
    } else {
      connectivityStatus = 'Degraded';
      connectivityNote = `Tigris HEAD probe returned HTTP ${head.status || 'timeout'}.`;
    }
  }

  let s3TrackedFiles = 0;
  let s3TrackedBytes = 0;
  let localTrackedFiles = 0;
  let localTrackedBytes = 0;
  let s3AvatarRefsCount = 0;
  let byFileType: Array<{ fileType: string; fileCount: number; totalBytes: number }> = [];
  let perUserLeaderboard: Array<{
    userId: number;
    publicUid: string | null;
    name: string;
    username: string | null;
    fileCount: number;
    totalBytes: number;
  }> = [];

  try {
    const aggRes = await db.execute(sql`
      SELECT
        COUNT(*) FILTER (WHERE storage_provider = 's3')::int AS s3_files,
        COALESCE(SUM(size_bytes) FILTER (WHERE storage_provider = 's3'), 0)::bigint AS s3_bytes,
        COUNT(*) FILTER (WHERE storage_provider <> 's3' OR storage_provider IS NULL)::int AS local_files,
        COALESCE(SUM(size_bytes) FILTER (WHERE storage_provider <> 's3' OR storage_provider IS NULL), 0)::bigint AS local_bytes
      FROM content_files
    `);
    const r = (aggRes.rows?.[0] || {}) as Record<string, unknown>;
    s3TrackedFiles = Number(r.s3_files || 0);
    s3TrackedBytes = Number(r.s3_bytes || 0);
    localTrackedFiles = Number(r.local_files || 0);
    localTrackedBytes = Number(r.local_bytes || 0);

    const avRes = await db.execute(sql`
      SELECT COUNT(*)::int AS cnt FROM users WHERE avatar_url LIKE 's3:%'
    `);
    s3AvatarRefsCount = Number((avRes.rows?.[0] as Record<string, unknown>)?.cnt || 0);

    const typeRes = await db.execute(sql`
      SELECT
        COALESCE(file_type, 'other') AS file_type,
        COUNT(*)::int AS file_count,
        COALESCE(SUM(size_bytes), 0)::bigint AS total_bytes
      FROM content_files
      WHERE storage_provider = 's3'
      GROUP BY COALESCE(file_type, 'other')
      ORDER BY total_bytes DESC
    `);
    byFileType = (typeRes.rows || []).map((t: Record<string, unknown>) => ({
      fileType: String(t.file_type || 'other'),
      fileCount: Number(t.file_count || 0),
      totalBytes: Number(t.total_bytes || 0),
    }));

    const leaderRes = await db.execute(sql`
      SELECT
        u.id AS user_id,
        u.public_uid,
        u.name,
        u.username,
        COUNT(cf.id)::int AS file_count,
        COALESCE(SUM(cf.size_bytes), 0)::bigint AS total_bytes
      FROM content_files cf
      JOIN contents c ON c.id = cf.content_id
      JOIN users u ON u.id = c.creator_id
      WHERE cf.storage_provider = 's3'
      GROUP BY u.id, u.public_uid, u.name, u.username
      ORDER BY total_bytes DESC
      LIMIT 15
    `);
    perUserLeaderboard = (leaderRes.rows || []).map((u: Record<string, unknown>) => ({
      userId: Number(u.user_id),
      publicUid: u.public_uid ? String(u.public_uid) : null,
      name: String(u.name || 'Creator'),
      username: u.username ? String(u.username) : null,
      fileCount: Number(u.file_count || 0),
      totalBytes: Number(u.total_bytes || 0),
    }));
  } catch {}

  const quotaMb = Number(process.env.MONITORING_TIGRIS_QUOTA_MB || 0);
  const quotaBytes = Number.isFinite(quotaMb) && quotaMb > 0 ? quotaMb * 1024 * 1024 : null;

  return {
    provider: 'Tigris (S3-Compatible Object Storage)',
    configured: Boolean(cfg),
    bucket: cfg?.bucket || null,
    endpoint: cfg?.endpoint || null,
    region: cfg?.region || null,
    connectivityStatus,
    connectivityNote,
    headStatus,
    headLatencyMs,
    listBucketAvailable: false,
    listBucketNotice:
      'Raw bucket enumeration (ListObjectsV2) is unavailable because the current IAM credentials lack s3:ListBucket permission (HTTP 403). Sizes below reflect PostgreSQL-tracked objects only, not orphan or unlisted bucket objects.',
    quotaBytes,
    quotaNotice:
      quotaBytes !== null
        ? `Configured explicit limit: ${quotaMb} MB (MONITORING_TIGRIS_QUOTA_MB)`
        : 'Provider quota information unavailable.',
    metadataInventory: {
      s3TrackedFiles,
      s3TrackedBytes,
      s3AvatarRefsCount,
      localTrackedFiles,
      localTrackedBytes,
      byFileType,
      perUserLeaderboard,
    },
  };
}

export async function getServicesHealthMatrix() {
  const envState = getMonitoringEnvState();
  const cacheKey = `monitoring:services:${envState.environment || 'unset'}`;

  return getOrCompute(cacheKey, 30_000, async () => {
    const checkedAt = new Date().toISOString();
    const resources = sampleProcessAndHostResources();
    const dbProbe = await probeDatabaseDiagnostics();
    const cfg = getObjectStorageConfig();
    const mail = getMailStatus();
    const pay = getPaymentGatewayConfig();
    const jobs = getJobQueueStats();
    const cache = getCacheStats();
    const live = getLiveMinuteMetrics();

    let tigrisStatus: 'Operational' | 'Degraded' | 'Down' | 'Not Configured' = 'Not Configured';
    let tigrisDetail = 'S3_BUCKET / credentials not set; using local disk fallback.';
    let tigrisLatencyMs: number | null = null;
    if (cfg) {
      const t0 = Date.now();
      const head = await headObjectInStorage('__monitoring_health_probe__');
      tigrisLatencyMs = Date.now() - t0;
      if (head.status === 404 || head.status === 200) {
        tigrisStatus = 'Operational';
        tigrisDetail = `Bucket "${cfg.bucket}" reachable via SigV4 HEAD (HTTP ${head.status}).`;
      } else {
        tigrisStatus = 'Degraded';
        tigrisDetail = `Bucket "${cfg.bucket}" HEAD returned HTTP ${head.status || 'timeout'}.`;
      }
    }

    let diskStatus: 'Operational' | 'Degraded' | 'Down' = 'Operational';
    let diskDetail = 'Local fallback directory readable/writable.';
    try {
      const root = getStorageRoot();
      if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
      fs.accessSync(root, fs.constants.R_OK | fs.constants.W_OK);
    } catch (e) {
      diskStatus = 'Down';
      diskDetail = redactDiagnosticText(e instanceof Error ? e.message : 'Storage path inaccessible');
    }

    const sessionSecretOk = (process.env.SESSION_SECRET || '').trim().length >= 16;
    const authStatus = sessionSecretOk ? 'Operational' : 'Degraded';
    const authDetail = sessionSecretOk
      ? 'Firebase Admin SDK & HMAC session verification active.'
      : 'SESSION_SECRET is shorter than 16 chars; ephemeral dev/fallback key active.';

    const mailStatus = mail.configured
      ? mail.lastDeliveryErrorCode
        ? 'Degraded'
        : 'Operational'
      : 'Not Configured';
    const mailDetail = mail.configured
      ? `Active providers: ${
          [mail.providers.brevo && 'Brevo', mail.providers.resend && 'Resend', mail.providers.smtp && 'SMTP']
            .filter(Boolean)
            .join(', ') || 'Configured'
        }${mail.lastDeliveryErrorCode ? ` · Last error: ${mail.lastDeliveryErrorCode}` : ''}`
      : 'No BREVO_API_KEY, RESEND_API_KEY, or SMTP credentials configured.';

    const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || '').trim());

    const services = [
      {
        key: 'express-api',
        name: 'Express API Server',
        status: live.apiErrorCount > 25 ? 'Degraded' : 'Operational',
        latencyMs: live.apiAvgMs,
        summary: `PID ${resources.nodeProcess.pid} · Uptime ${resources.nodeProcess.uptimeSeconds}s · ${live.apiReqPerMin} req/min`,
      },
      {
        key: 'postgresql',
        name: 'PostgreSQL Database',
        status: dbProbe.status,
        latencyMs: dbProbe.pingLatencyMs,
        summary:
          dbProbe.status === 'Operational'
            ? `Pool ${dbProbe.pool.totalCount}/${dbProbe.pool.maxConnections} (${dbProbe.pool.idleCount} idle)`
            : dbProbe.error || 'Connection error',
      },
      {
        key: 'tigris',
        name: 'Tigris Object Storage',
        status: tigrisStatus,
        latencyMs: tigrisLatencyMs,
        summary: tigrisDetail,
      },
      {
        key: 'local-disk',
        name: 'Local Fallback Storage',
        status: diskStatus,
        latencyMs: null,
        summary: diskDetail,
      },
      {
        key: 'auth-session',
        name: 'Authentication & Session Engine',
        status: authStatus,
        latencyMs: null,
        summary: authDetail,
      },
      {
        key: 'mailer',
        name: 'Mailer / OTP Delivery',
        status: mailStatus,
        latencyMs: null,
        summary: mailDetail,
      },
      {
        key: 'payments',
        name: 'Razorpay Payment Gateway',
        status: pay.configured ? 'Operational' : 'Not Configured',
        latencyMs: null,
        summary: pay.configured
          ? `Mode: ${pay.mode} · Webhook ${pay.webhookConfigured ? 'configured' : 'unset'}`
          : 'Running in Sandbox/Test mode (RAZORPAY_KEY_ID/SECRET unset).',
      },
      {
        key: 'job-queue',
        name: 'Background Job Queue',
        status: jobs.queuedJobs > 150 ? 'Degraded' : 'Operational',
        latencyMs: null,
        summary: `Active: ${jobs.activeJobs} · Queued: ${jobs.queuedJobs} · Buffered views: ${jobs.pendingViewTargets}`,
      },
      {
        key: 'search-embeddings',
        name: 'Search & Embeddings Engine',
        status: 'Operational',
        latencyMs: null,
        summary: geminiConfigured
          ? 'Gemini Embedding API configured with local BM25 + fuzzy fallback.'
          : 'Zero-cost local educational semantic + BM25 + fuzzy search active.',
      },
      {
        key: 'memory-cache',
        name: 'In-Memory Cache Engine',
        status: 'Operational',
        latencyMs: null,
        summary: `${cache.entries}/${cache.maxEntries} entries · ${cache.inflightCount} coalesced flights`,
      },
      {
        key: 'telemetry-pipeline',
        name: 'Telemetry & Monitoring Pipeline',
        status: !envState.valid ? 'Degraded' : logBacklogThrottleActive ? 'Degraded' : 'Operational',
        latencyMs: null,
        summary: !envState.valid
          ? envState.warning || 'MONITORING_ENV misconfigured'
          : `Env: ${envState.environment} · Buffered rollups: ${rollupBuffer.size} · User deltas: ${userDeltaBuffer.size}`,
      },
    ];

    const downCount = services.filter((s) => s.status === 'Down').length;
    const degradedCount = services.filter((s) => s.status === 'Degraded').length;
    const overallStatus =
      downCount > 0 ? 'Outage Detected' : degradedCount > 0 ? 'Degraded' : 'Healthy';

    return {
      checkedAt,
      overallStatus,
      services,
    };
  });
}

// ===== ALERT RULES SEEDING & EVALUATION =====
const DEFAULT_ALERT_RULES = [
  {
    ruleKey: 'process_cpu_high',
    title: 'High Node.js Process CPU Usage',
    service: 'node-process',
    metricKey: 'process_cpu_pct',
    operator: 'gt',
    warningThreshold: '75.00',
    criticalThreshold: '90.00',
    unit: '%',
    enabled: true,
  },
  {
    ruleKey: 'heap_utilization_high',
    title: 'Node.js Heap Utilization Approaching Limit',
    service: 'node-process',
    metricKey: 'heap_utilization_pct',
    operator: 'gt',
    warningThreshold: '75.00',
    criticalThreshold: '90.00',
    unit: '%',
    enabled: true,
  },
  {
    ruleKey: 'event_loop_lag_high',
    title: 'High Event Loop P95 Lag',
    service: 'node-process',
    metricKey: 'event_loop_p95_ms',
    operator: 'gt',
    warningThreshold: '50.00',
    criticalThreshold: '150.00',
    unit: 'ms',
    enabled: true,
  },
  {
    ruleKey: 'api_p95_latency_high',
    title: 'High API Estimated Histogram P95 Latency',
    service: 'express-api',
    metricKey: 'api_p95_ms',
    operator: 'gt',
    warningThreshold: '800.00',
    criticalThreshold: '2000.00',
    unit: 'ms',
    enabled: true,
  },
  {
    ruleKey: 'api_error_rate_high',
    title: 'Elevated API 5xx Error Count (1m)',
    service: 'express-api',
    metricKey: 'api_error_count_1m',
    operator: 'gt',
    warningThreshold: '5.00',
    criticalThreshold: '20.00',
    unit: 'errors/m',
    enabled: true,
  },
  {
    ruleKey: 'db_pool_utilization_high',
    title: 'PostgreSQL Connection Pool Saturation',
    service: 'postgresql',
    metricKey: 'db_pool_utilization_pct',
    operator: 'gt',
    warningThreshold: '75.00',
    criticalThreshold: '90.00',
    unit: '%',
    enabled: true,
  },
  {
    ruleKey: 'tigris_latency_high',
    title: 'Slow Tigris Object Storage HEAD Latency',
    service: 'tigris',
    metricKey: 'tigris_latency_ms',
    operator: 'gt',
    warningThreshold: '1000.00',
    criticalThreshold: '2500.00',
    unit: 'ms',
    enabled: true,
  },
];

let seededEnvCache: MonitoringEnvName | null = null;

export async function ensureAlertRulesSeeded(env: MonitoringEnvName): Promise<void> {
  if (seededEnvCache === env) return;
  try {
    await db
      .insert(monitoringAlertRules)
      .values(
        DEFAULT_ALERT_RULES.map((r) => ({
          environment: env,
          ...r,
        }))
      )
      .onConflictDoNothing();
    seededEnvCache = env;
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'alerts',
      category: 'seed',
      message: `Unable to seed alert rules: ${err instanceof Error ? err.message : 'unknown error'}`,
    });
  }
}

async function evaluateAlertRules(
  env: MonitoringEnvName,
  metricsMap: Record<string, number | null>
): Promise<void> {
  try {
    await ensureAlertRulesSeeded(env);
    const rules = await db
      .select()
      .from(monitoringAlertRules)
      .where(eq(monitoringAlertRules.environment, env));

    const openEvents = await db
      .select()
      .from(monitoringAlertEvents)
      .where(
        and(
          eq(monitoringAlertEvents.environment, env),
          sql`${monitoringAlertEvents.status} IN ('open', 'acknowledged')`
        )
      );

    for (const rule of rules) {
      if (!rule.enabled) continue;
      const metricVal = metricsMap[rule.metricKey];
      if (metricVal === null || metricVal === undefined || !Number.isFinite(metricVal)) continue;

      const warnThresh = Number(rule.warningThreshold);
      const critThresh = Number(rule.criticalThreshold);

      let breachedSeverity: 'critical' | 'warning' | null = null;
      let breachedThreshold = warnThresh;
      if (metricVal >= critThresh) {
        breachedSeverity = 'critical';
        breachedThreshold = critThresh;
      } else if (metricVal >= warnThresh) {
        breachedSeverity = 'warning';
        breachedThreshold = warnThresh;
      }

      const activeEvent = openEvents.find((ev) => ev.ruleKey === rule.ruleKey);
      if (breachedSeverity) {
        if (!activeEvent) {
          await db.insert(monitoringAlertEvents).values({
            environment: env,
            ruleKey: rule.ruleKey,
            severity: breachedSeverity,
            status: 'open',
            service: rule.service,
            title: rule.title,
            message: `${rule.title}: ${metricVal}${rule.unit} exceeded ${breachedSeverity} threshold (${breachedThreshold}${rule.unit}).`,
            metricValue: String(metricVal.toFixed(2)),
            thresholdValue: String(breachedThreshold.toFixed(2)),
          });
          recordMonitoringLog({
            severity: breachedSeverity === 'critical' ? 'critical' : 'warn',
            service: rule.service,
            category: 'alert_triggered',
            code: rule.ruleKey.toUpperCase(),
            message: `${rule.title} triggered at ${metricVal}${rule.unit} (threshold ${breachedThreshold}${rule.unit}).`,
            meta: { ruleKey: rule.ruleKey, value: metricVal, threshold: breachedThreshold },
          });
        } else if (activeEvent.severity === 'warning' && breachedSeverity === 'critical') {
          await db
            .update(monitoringAlertEvents)
            .set({
              severity: 'critical',
              metricValue: String(metricVal.toFixed(2)),
              thresholdValue: String(breachedThreshold.toFixed(2)),
              message: `${rule.title} escalated to CRITICAL: ${metricVal}${rule.unit} (threshold ${breachedThreshold}${rule.unit}).`,
            })
            .where(eq(monitoringAlertEvents.id, activeEvent.id));
        }
      } else if (activeEvent && activeEvent.status === 'open') {
        await db
          .update(monitoringAlertEvents)
          .set({
            status: 'resolved',
            resolvedAt: new Date(),
          })
          .where(eq(monitoringAlertEvents.id, activeEvent.id));
      }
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

export async function flushRollupBuffers(): Promise<number> {
  if (flushingRollups || rollupBuffer.size === 0) return 0;
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return 0;
  flushingRollups = true;

  const entries = Array.from(rollupBuffer.entries());
  rollupBuffer.clear();

  try {
    for (const [, acc] of entries) {
      await db
        .insert(monitoringTelemetryRollups)
        .values({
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
        })
        .onConflictDoUpdate({
          target: [
            monitoringTelemetryRollups.environment,
            monitoringTelemetryRollups.bucketHour,
            monitoringTelemetryRollups.kind,
            monitoringTelemetryRollups.routeKey,
            monitoringTelemetryRollups.method,
          ],
          set: {
            hitCount: sql`${monitoringTelemetryRollups.hitCount} + ${acc.hitCount}`,
            error4xx: sql`${monitoringTelemetryRollups.error4xx} + ${acc.error4xx}`,
            error5xx: sql`${monitoringTelemetryRollups.error5xx} + ${acc.error5xx}`,
            timeoutCount: sql`${monitoringTelemetryRollups.timeoutCount} + ${acc.timeoutCount}`,
            latencySumMs: sql`${monitoringTelemetryRollups.latencySumMs} + ${acc.latencySumMs}`,
            latencyMaxMs: sql`GREATEST(${monitoringTelemetryRollups.latencyMaxMs}, ${acc.latencyMaxMs})`,
            latencyBuckets: sql`(
              SELECT jsonb_agg(
                COALESCE((${monitoringTelemetryRollups.latencyBuckets}->>idx)::int, 0) +
                COALESCE((${JSON.stringify(acc.latencyBuckets)}::jsonb->>idx)::int, 0)
                ORDER BY idx
              )
              FROM generate_series(0, 11) AS idx
            )`,
            bytesIn: sql`${monitoringTelemetryRollups.bytesIn} + ${acc.bytesIn}`,
            bytesOut: sql`${monitoringTelemetryRollups.bytesOut} + ${acc.bytesOut}`,
            vitalsTtfbSamples: sql`${monitoringTelemetryRollups.vitalsTtfbSamples} + ${acc.vitalsTtfbSamples}`,
            vitalsTtfbSumMs: sql`${monitoringTelemetryRollups.vitalsTtfbSumMs} + ${acc.vitalsTtfbSumMs}`,
            vitalsFcpSamples: sql`${monitoringTelemetryRollups.vitalsFcpSamples} + ${acc.vitalsFcpSamples}`,
            vitalsFcpSumMs: sql`${monitoringTelemetryRollups.vitalsFcpSumMs} + ${acc.vitalsFcpSumMs}`,
            vitalsLcpSamples: sql`${monitoringTelemetryRollups.vitalsLcpSamples} + ${acc.vitalsLcpSamples}`,
            vitalsLcpSumMs: sql`${monitoringTelemetryRollups.vitalsLcpSumMs} + ${acc.vitalsLcpSumMs}`,
            vitalsInpSamples: sql`${monitoringTelemetryRollups.vitalsInpSamples} + ${acc.vitalsInpSamples}`,
            vitalsInpSumMs: sql`${monitoringTelemetryRollups.vitalsInpSumMs} + ${acc.vitalsInpSumMs}`,
            vitalsLoadSamples: sql`${monitoringTelemetryRollups.vitalsLoadSamples} + ${acc.vitalsLoadSamples}`,
            vitalsLoadSumMs: sql`${monitoringTelemetryRollups.vitalsLoadSumMs} + ${acc.vitalsLoadSumMs}`,
          },
        });
    }
    return entries.length;
  } catch (err) {
    // Merge back safely into buffer if DB fails, respecting cap
    for (const [k, acc] of entries) {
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
      message: `Rollup flush deferred: ${err instanceof Error ? err.message : 'db error'}`,
    });
    return 0;
  } finally {
    flushingRollups = false;
  }
}

export async function flushUserDailyBuffers(): Promise<number> {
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

  try {
    for (const item of items) {
      await db
        .insert(monitoringUserDailyUsage)
        .values({
          environment: item.environment,
          userId: item.userId,
          usageDate: item.usageDate,
          apiRequests: item.apiRequests,
          errorRequests: item.errorRequests,
          bytesIn: item.bytesIn,
          bytesOut: item.bytesOut,
          handlerDurationMs: item.handlerDurationMs,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            monitoringUserDailyUsage.environment,
            monitoringUserDailyUsage.userId,
            monitoringUserDailyUsage.usageDate,
          ],
          set: {
            apiRequests: sql`${monitoringUserDailyUsage.apiRequests} + ${item.apiRequests}`,
            errorRequests: sql`${monitoringUserDailyUsage.errorRequests} + ${item.errorRequests}`,
            bytesIn: sql`${monitoringUserDailyUsage.bytesIn} + ${item.bytesIn}`,
            bytesOut: sql`${monitoringUserDailyUsage.bytesOut} + ${item.bytesOut}`,
            handlerDurationMs: sql`${monitoringUserDailyUsage.handlerDurationMs} + ${item.handlerDurationMs}`,
            updatedAt: new Date(),
          },
        });
      flushedCount += 1;
    }
    return flushedCount;
  } catch (err) {
    // Return un-flushed deltas to bounded pending retry queue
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
      message: `User daily usage flush deferred (${remaining.length} deltas queued): ${
        err instanceof Error ? err.message : 'db error'
      }`,
    });
    return flushedCount;
  } finally {
    flushingUserDeltas = false;
  }
}

export async function flushPendingLogs(): Promise<number> {
  if (flushingLogs || pendingLogQueue.length === 0) return 0;
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return 0;
  flushingLogs = true;

  const batch = pendingLogQueue;
  pendingLogQueue = [];
  try {
    await db.insert(monitoringLogs).values(batch);
    return batch.length;
  } catch {
    if (pendingLogQueue.length + batch.length <= MAX_PENDING_LOGS) {
      pendingLogQueue.unshift(...batch);
    }
    return 0;
  } finally {
    flushingLogs = false;
  }
}

async function captureAndPersistSnapshot(): Promise<void> {
  const envState = getMonitoringEnvState();
  if (!envState.valid || !envState.environment) return;
  const env = envState.environment;

  try {
    await flushRollupBuffers();
    await flushPendingLogs();

    const resData = sampleProcessAndHostResources();
    const live = getLiveMinuteMetrics();

    let activeUsersCount = 0;
    try {
      const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
      const [act] = await db
        .select({ cnt: sql<number>`COUNT(DISTINCT ${userActivitySessions.userId})::int` })
        .from(userActivitySessions)
        .innerJoin(users, eq(userActivitySessions.userId, users.id))
        .where(
          and(
            gte(userActivitySessions.lastSeenAt, fiveMinsAgo),
            sql`lower(${users.email}) <> 'personal.shubham1872@gmail.com'`
          )
        );
      activeUsersCount = Number(act?.cnt || 0);
    } catch {}

    let dbSizeBytes: number | null = null;
    let dbActiveConns: number | null = null;
    try {
      const dbMeta = await db.execute(sql`
        SELECT
          pg_database_size(current_database())::bigint AS sz,
          (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state = 'active') AS act
      `);
      const row = (dbMeta.rows?.[0] || {}) as Record<string, unknown>;
      dbSizeBytes = row.sz != null ? Number(row.sz) : null;
      dbActiveConns = row.act != null ? Number(row.act) : null;
    } catch {}

    let tigrisTrackedBytes: number | null = null;
    let tigrisLatencyMs: number | null = null;
    try {
      const [tAgg] = await db
        .select({ total: sql<number>`COALESCE(SUM(${contentFiles.sizeBytes}), 0)::bigint` })
        .from(contentFiles)
        .where(eq(contentFiles.storageProvider, 's3'));
      tigrisTrackedBytes = Number(tAgg?.total || 0);
      if (getObjectStorageConfig()) {
        const t0 = Date.now();
        const head = await headObjectInStorage('__monitoring_health_probe__');
        if (head.status === 404 || head.status === 200) {
          tigrisLatencyMs = Date.now() - t0;
        }
      }
    } catch {}

    await db.insert(monitoringSystemSnapshots).values({
      environment: env,
      recordedAt: new Date(),
      processCpuPct: String(resData.nodeProcess.processCpuPct.toFixed(2)),
      processRssBytes: resData.nodeProcess.rssBytes,
      processHeapUsedBytes: resData.nodeProcess.heapUsedBytes,
      processHeapTotalBytes: resData.nodeProcess.heapTotalBytes,
      processHeapLimitBytes: resData.nodeProcess.heapLimitBytes,
      eventLoopP95Ms:
        resData.nodeProcess.eventLoopP95Ms !== null
          ? String(resData.nodeProcess.eventLoopP95Ms.toFixed(2))
          : null,
      containerMemUsedBytes: resData.hostContainer.containerMemUsedBytes,
      containerMemLimitBytes: resData.hostContainer.containerMemLimitBytes,
      activeUsersCount,
      apiReqPerMin: live.apiReqPerMin,
      apiAvgMs: live.apiAvgMs !== null ? String(live.apiAvgMs.toFixed(2)) : null,
      apiP95Ms: live.apiP95Ms !== null ? String(live.apiP95Ms.toFixed(2)) : null,
      apiErrorCount: live.apiErrorCount,
      apiBytesIn: live.apiBytesIn,
      apiBytesOut: live.apiBytesOut,
      originStaticBytesOut: live.originStaticBytesOut,
      dbSizeBytes,
      dbActiveConns,
      tigrisTrackedBytes,
      tigrisLatencyMs,
    });

    const maxConns = Number(
      (pool as unknown as { options?: { max?: number } }).options?.max || process.env.PG_POOL_MAX || 12
    );
    const poolUtilPct = maxConns > 0 ? Math.round((pool.totalCount / maxConns) * 1000) / 10 : null;

    await evaluateAlertRules(env, {
      process_cpu_pct: resData.nodeProcess.processCpuPct,
      heap_utilization_pct: resData.nodeProcess.heapUtilizationPct,
      event_loop_p95_ms: resData.nodeProcess.eventLoopP95Ms,
      api_p95_ms: live.apiP95Ms,
      api_error_count_1m: live.apiErrorCount,
      db_pool_utilization_pct: poolUtilPct,
      tigris_latency_ms: tigrisLatencyMs,
    });
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'snapshot',
      message: `Snapshot tick warning: ${err instanceof Error ? err.message : 'unknown error'}`,
    });
  }
}

// ===== BOUNDED RETENTION CLEANUP (500 ROWS/BATCH, MAX 10 BATCHES, 1,200ms BUDGET, 3s TX TIMEOUT) =====
let cleanupRunning = false;
let catchUpTimer: ReturnType<typeof setTimeout> | null = null;

async function runBoundedDelete(deleteSqlFactory: () => ReturnType<typeof sql>): Promise<number> {
  let deletedTotal = 0;
  const startMs = Date.now();
  for (let batch = 0; batch < 10; batch += 1) {
    if (Date.now() - startMs > 1200) break;
    const count = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = 3000`);
      const res = await tx.execute(deleteSqlFactory());
      return Number((res as unknown as { rowCount?: number }).rowCount || 0);
    });
    deletedTotal += count;
    if (count < 500) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return deletedTotal;
}

export async function runMonitoringRetentionCleanup(): Promise<{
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
  const deleted: Record<string, number> = {
    snapshots: 0,
    rollups: 0,
    userDaily: 0,
    alerts: 0,
    logs: 0,
  };
  let backlogDetected = false;

  try {
    const cycleStart = Date.now();

    deleted.snapshots = await runBoundedDelete(() => sql`
      DELETE FROM monitoring_system_snapshots
      WHERE id IN (
        SELECT id FROM monitoring_system_snapshots
        WHERE environment = ${env} AND recorded_at < NOW() - INTERVAL '7 days'
        ORDER BY recorded_at ASC
        LIMIT 500
      )
    `);

    if (Date.now() - cycleStart < 1200) {
      deleted.rollups = await runBoundedDelete(() => sql`
        DELETE FROM monitoring_telemetry_rollups
        WHERE id IN (
          SELECT id FROM monitoring_telemetry_rollups
          WHERE environment = ${env} AND bucket_hour < NOW() - INTERVAL '30 days'
          ORDER BY bucket_hour ASC
          LIMIT 500
        )
      `);
    }

    if (Date.now() - cycleStart < 1200) {
      const { visitDate: cutoffDate } = getIstCalendarDate(
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      );
      deleted.userDaily = await runBoundedDelete(() => sql`
        DELETE FROM monitoring_user_daily_usage
        WHERE id IN (
          SELECT id FROM monitoring_user_daily_usage
          WHERE environment = ${env} AND usage_date < ${cutoffDate}::date
          ORDER BY usage_date ASC
          LIMIT 500
        )
      `);
    }

    if (Date.now() - cycleStart < 1200) {
      deleted.alerts = await runBoundedDelete(() => sql`
        DELETE FROM monitoring_alert_events
        WHERE id IN (
          SELECT id FROM monitoring_alert_events
          WHERE environment = ${env} AND status = 'resolved' AND resolved_at < NOW() - INTERVAL '30 days'
          ORDER BY resolved_at ASC
          LIMIT 500
        )
      `);
    }

    if (Date.now() - cycleStart < 1200) {
      deleted.logs = await runBoundedDelete(() => sql`
        DELETE FROM monitoring_logs
        WHERE id IN (
          SELECT id FROM monitoring_logs
          WHERE environment = ${env}
            AND (
              created_at < NOW() - INTERVAL '14 days'
              OR id NOT IN (
                SELECT id FROM monitoring_logs
                WHERE environment = ${env}
                ORDER BY created_at DESC, id DESC
                LIMIT 5000
              )
            )
          LIMIT 500
        )
      `);
    }

    // Backlog detection across expired rows + total logs
    const backlogRes = await db.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM monitoring_system_snapshots WHERE environment = ${env} AND recorded_at < NOW() - INTERVAL '7 days') AS exp_snaps,
        (SELECT COUNT(*)::int FROM monitoring_logs WHERE environment = ${env}) AS total_logs
    `);
    const br = (backlogRes.rows?.[0] || {}) as Record<string, unknown>;
    const expSnaps = Number(br.exp_snaps || 0);
    const totalLogs = Number(br.total_logs || 0);

    if (totalLogs > 10_000) {
      logBacklogThrottleActive = true;
      recordMonitoringLog({
        severity: 'warn',
        service: 'telemetry',
        category: 'retention',
        code: 'LOG_BACKLOG_THROTTLE',
        message: `monitoring_logs reached ${totalLogs} rows (>10,000); non-critical info DB logging throttled while catch-up cleanup runs.`,
        meta: { backlog: totalLogs },
      });
    } else {
      logBacklogThrottleActive = false;
    }

    if (expSnaps > 2500 || totalLogs > 7500) {
      backlogDetected = true;
      if (!catchUpTimer) {
        catchUpTimer = setTimeout(() => {
          catchUpTimer = null;
          runMonitoringRetentionCleanup().catch(() => {});
        }, 60_000);
        catchUpTimer.unref?.();
      }
    }

    return { skipped: false, deleted, backlogDetected };
  } catch (err) {
    recordMonitoringLog({
      severity: 'warn',
      service: 'telemetry',
      category: 'retention',
      message: `Retention cleanup warning: ${err instanceof Error ? err.message : 'db error'}`,
    });
    return { skipped: false, deleted, backlogDetected };
  } finally {
    cleanupRunning = false;
  }
}

// ===== COLLECTOR TIMERS & GRACEFUL FLUSH =====
let snapshotTimer: ReturnType<typeof setInterval> | null = null;
let userFlushTimer: ReturnType<typeof setInterval> | null = null;
let retentionTimer: ReturnType<typeof setInterval> | null = null;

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
  ensureAlertRulesSeeded(env).catch(() => {});
  recordMonitoringLog({
    severity: 'info',
    service: 'telemetry',
    category: 'lifecycle',
    code: 'COLLECTOR_STARTED',
    message: `Monitoring collector initialized for environment="${env}" (${envState.label}).`,
    meta: { env },
  });

  // Initial snapshot after 4s warm-up
  const initTimer = setTimeout(() => {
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
  await Promise.allSettled([flushRollupBuffers(), flushUserDailyBuffers(), flushPendingLogs()]);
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

export async function getCollectionMetadata(envState: MonitoringEnvState) {
  if (!envState.valid || !envState.environment) {
    return {
      environment: envState,
      collectionStartedAt: serverBootAt.toISOString(),
      hoursCollected: 0,
      has24hBaseline: false,
      lastUpdatedAt: new Date().toISOString(),
    };
  }
  const env = envState.environment;
  let earliestIso = serverBootAt.toISOString();
  try {
    const res = await db.execute(sql`
      SELECT LEAST(
        COALESCE((SELECT MIN(recorded_at) FROM monitoring_system_snapshots WHERE environment = ${env}), NOW()),
        COALESCE((SELECT MIN(bucket_hour) FROM monitoring_telemetry_rollups WHERE environment = ${env}), NOW()),
        COALESCE((SELECT MIN(created_at) FROM monitoring_logs WHERE environment = ${env}), NOW())
      ) AS started_at
    `);
    const raw = (res.rows?.[0] as Record<string, unknown>)?.started_at;
    if (raw) {
      const d = new Date(String(raw));
      if (!Number.isNaN(d.getTime())) earliestIso = d.toISOString();
    }
  } catch {}
  const hoursCollected = Math.max(
    0,
    Math.round(((Date.now() - new Date(earliestIso).getTime()) / (60 * 60 * 1000)) * 10) / 10
  );
  return {
    environment: envState,
    collectionStartedAt: earliestIso,
    hoursCollected,
    has24hBaseline: hoursCollected >= 24,
    lastUpdatedAt: new Date().toISOString(),
  };
}

export async function getOverviewDashboardData(range: MonitoringRange) {
  const envState = getMonitoringEnvState();
  const meta = await getCollectionMetadata(envState);
  const resources = sampleProcessAndHostResources();
  const live = getLiveMinuteMetrics();
  const dbProbe = await probeDatabaseDiagnostics();
  const tigrisProbe = await probeTigrisStorageDiagnostics();
  const servicesMatrix = await getServicesHealthMatrix();
  const repoProductionConfig = getRepoProductionConfig();

  let activeUsersNow = 0;
  let totalRegisteredUsers = 0;
  let openAlertsCount = 0;
  try {
    const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
    const [act] = await db
      .select({ cnt: sql<number>`COUNT(DISTINCT ${userActivitySessions.userId})::int` })
      .from(userActivitySessions)
      .innerJoin(users, eq(userActivitySessions.userId, users.id))
      .where(
        and(
          gte(userActivitySessions.lastSeenAt, fiveMinsAgo),
          sql`lower(${users.email}) <> 'personal.shubham1872@gmail.com'`
        )
      );
    activeUsersNow = Number(act?.cnt || 0);
    const [uCnt] = await db
      .select({ cnt: sql<number>`COUNT(*)::int` })
      .from(users)
      .where(sql`lower(${users.email}) <> 'personal.shubham1872@gmail.com'`);
    totalRegisteredUsers = Number(uCnt?.cnt || 0);
  } catch {}

  let history: Array<{
    recordedAt: string;
    processCpuPct: number | null;
    processRssBytes: number | null;
    processHeapUsedBytes: number | null;
    activeUsersCount: number;
    apiReqPerMin: number;
    apiAvgMs: number | null;
    apiP95Ms: number | null;
    apiErrorCount: number;
    dbSizeBytes: number | null;
    tigrisTrackedBytes: number | null;
  }> = [];

  if (envState.valid && envState.environment) {
    const env = envState.environment;
    const since = rangeToSinceDate(range === '30d' ? '7d' : range);
    try {
      const snaps = await db
        .select()
        .from(monitoringSystemSnapshots)
        .where(
          and(
            eq(monitoringSystemSnapshots.environment, env),
            gte(monitoringSystemSnapshots.recordedAt, since)
          )
        )
        .orderBy(monitoringSystemSnapshots.recordedAt)
        .limit(300);

      history = snaps.map((s) => ({
        recordedAt: s.recordedAt.toISOString(),
        processCpuPct: s.processCpuPct !== null ? Number(s.processCpuPct) : null,
        processRssBytes: s.processRssBytes,
        processHeapUsedBytes: s.processHeapUsedBytes,
        activeUsersCount: s.activeUsersCount,
        apiReqPerMin: s.apiReqPerMin,
        apiAvgMs: s.apiAvgMs !== null ? Number(s.apiAvgMs) : null,
        apiP95Ms: s.apiP95Ms !== null ? Number(s.apiP95Ms) : null,
        apiErrorCount: s.apiErrorCount,
        dbSizeBytes: s.dbSizeBytes,
        tigrisTrackedBytes: s.tigrisTrackedBytes,
      }));

      const [al] = await db
        .select({ cnt: sql<number>`COUNT(*)::int` })
        .from(monitoringAlertEvents)
        .where(
          and(
            eq(monitoringAlertEvents.environment, env),
            sql`${monitoringAlertEvents.status} IN ('open', 'acknowledged')`
          )
        );
      openAlertsCount = Number(al?.cnt || 0);
    } catch {}
  }

  return {
    ...meta,
    range,
    kpis: {
      cpuUsagePct: resources.nodeProcess.processCpuPct,
      ramUsedBytes: resources.nodeProcess.rssBytes,
      ramHeapUsedBytes: resources.nodeProcess.heapUsedBytes,
      ramHeapLimitBytes: resources.nodeProcess.heapLimitBytes,
      containerMemUsedBytes: resources.hostContainer.containerMemUsedBytes,
      containerMemLimitBytes: resources.hostContainer.containerMemLimitBytes,
      activeUsersNow,
      totalRegisteredUsers,
      dbSizeBytes: dbProbe.dbSizeBytes,
      dbQuotaBytes: dbProbe.quotaBytes,
      dbActiveConns: dbProbe.connections.active,
      tigrisTrackedBytes: tigrisProbe.metadataInventory.s3TrackedBytes,
      tigrisTrackedFiles: tigrisProbe.metadataInventory.s3TrackedFiles,
      tigrisLatencyMs: tigrisProbe.headLatencyMs,
      serverHealth: servicesMatrix.overallStatus,
      openAlertsCount,
      apiReqPerMin: live.apiReqPerMin,
      apiP95Ms: live.apiP95Ms,
    },
    history,
    servicesSummary: servicesMatrix.services,
    repoProductionConfig,
  };
}

export async function getResourcesDashboardData(range: MonitoringRange) {
  const envState = getMonitoringEnvState();
  const meta = await getCollectionMetadata(envState);
  const current = sampleProcessAndHostResources();
  const repoProductionConfig = getRepoProductionConfig();

  let history: Array<{
    recordedAt: string;
    processCpuPct: number | null;
    processRssBytes: number | null;
    processHeapUsedBytes: number | null;
    processHeapLimitBytes: number | null;
    eventLoopP95Ms: number | null;
    containerMemUsedBytes: number | null;
    containerMemLimitBytes: number | null;
  }> = [];

  if (envState.valid && envState.environment) {
    const since = rangeToSinceDate(range === '30d' ? '7d' : range);
    try {
      const snaps = await db
        .select()
        .from(monitoringSystemSnapshots)
        .where(
          and(
            eq(monitoringSystemSnapshots.environment, envState.environment),
            gte(monitoringSystemSnapshots.recordedAt, since)
          )
        )
        .orderBy(monitoringSystemSnapshots.recordedAt)
        .limit(300);

      history = snaps.map((s) => ({
        recordedAt: s.recordedAt.toISOString(),
        processCpuPct: s.processCpuPct !== null ? Number(s.processCpuPct) : null,
        processRssBytes: s.processRssBytes,
        processHeapUsedBytes: s.processHeapUsedBytes,
        processHeapLimitBytes: s.processHeapLimitBytes,
        eventLoopP95Ms: s.eventLoopP95Ms !== null ? Number(s.eventLoopP95Ms) : null,
        containerMemUsedBytes: s.containerMemUsedBytes,
        containerMemLimitBytes: s.containerMemLimitBytes,
      }));
    } catch {}
  }

  return {
    ...meta,
    range,
    current,
    history,
    repoProductionConfig,
  };
}

export async function getUserResourceAttributionData(params: {
  range: MonitoringRange;
  search: string;
  statusFilter: string;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  page: number;
  pageSize: number;
}) {
  const envState = getMonitoringEnvState();
  const meta = await getCollectionMetadata(envState);
  const resources = sampleProcessAndHostResources();

  const daysLookback = params.range === '30d' ? 30 : params.range === '7d' ? 7 : 1;
  const { visitDate: sinceDate } = getIstCalendarDate(
    new Date(Date.now() - (daysLookback - 1) * 24 * 60 * 60 * 1000)
  );
  const { visitDate: todayDate } = getIstCalendarDate();

  // Merge in-memory deltas for today/recent window with persisted monitoring_user_daily_usage
  const memDeltasByUser = new Map<
    number,
    { apiRequests: number; errorRequests: number; bytesIn: number; bytesOut: number; handlerDurationMs: number }
  >();
  if (envState.valid && envState.environment) {
    const addDelta = (d: UserDailyDelta) => {
      if (d.environment !== envState.environment || d.usageDate < sinceDate) return;
      const cur = memDeltasByUser.get(d.userId) || {
        apiRequests: 0,
        errorRequests: 0,
        bytesIn: 0,
        bytesOut: 0,
        handlerDurationMs: 0,
      };
      cur.apiRequests += d.apiRequests;
      cur.errorRequests += d.errorRequests;
      cur.bytesIn += d.bytesIn;
      cur.bytesOut += d.bytesOut;
      cur.handlerDurationMs += d.handlerDurationMs;
      memDeltasByUser.set(d.userId, cur);
    };
    for (const d of pendingUserRetryQueue) addDelta(d);
    for (const d of userDeltaBuffer.values()) addDelta(d);
  }

  // Query users (explicitly excluding Primary Super Admin) + latest session + content read/upload counts + persisted usage
  const userRows = await db
    .select({
      id: users.id,
      publicUid: users.publicUid,
      username: users.username,
      name: users.name,
      email: users.email,
      role: users.role,
      accountStatus: users.status,
    })
    .from(users)
    .where(sql`lower(${users.email}) <> 'personal.shubham1872@gmail.com'`);

  const latestSessions = new Map<
    number,
    { durationSeconds: number; lastSeenAt: Date; pagePath: string | null }
  >();
  try {
    const sessRes = await db.execute(sql`
      SELECT DISTINCT ON (user_id)
        user_id, duration_seconds, last_seen_at, page_path
      FROM user_activity_sessions
      ORDER BY user_id, last_seen_at DESC
    `);
    for (const r of (sessRes.rows || []) as Array<Record<string, unknown>>) {
      latestSessions.set(Number(r.user_id), {
        durationSeconds: Number(r.duration_seconds || 0),
        lastSeenAt: new Date(String(r.last_seen_at)),
        pagePath: r.page_path ? String(r.page_path) : null,
      });
    }
  } catch {}

  const persistedUsage = new Map<
    number,
    { apiRequests: number; errorRequests: number; bytesIn: number; bytesOut: number; handlerDurationMs: number }
  >();
  if (envState.valid && envState.environment) {
    try {
      const uRows = await db
        .select({
          userId: monitoringUserDailyUsage.userId,
          apiRequests: sql<number>`COALESCE(SUM(${monitoringUserDailyUsage.apiRequests}), 0)::int`,
          errorRequests: sql<number>`COALESCE(SUM(${monitoringUserDailyUsage.errorRequests}), 0)::int`,
          bytesIn: sql<number>`COALESCE(SUM(${monitoringUserDailyUsage.bytesIn}), 0)::bigint`,
          bytesOut: sql<number>`COALESCE(SUM(${monitoringUserDailyUsage.bytesOut}), 0)::bigint`,
          handlerDurationMs: sql<number>`COALESCE(SUM(${monitoringUserDailyUsage.handlerDurationMs}), 0)::bigint`,
        })
        .from(monitoringUserDailyUsage)
        .where(
          and(
            eq(monitoringUserDailyUsage.environment, envState.environment),
            gte(monitoringUserDailyUsage.usageDate, sinceDate)
          )
        )
        .groupBy(monitoringUserDailyUsage.userId);
      for (const ur of uRows) {
        persistedUsage.set(ur.userId, {
          apiRequests: Number(ur.apiRequests || 0),
          errorRequests: Number(ur.errorRequests || 0),
          bytesIn: Number(ur.bytesIn || 0),
          bytesOut: Number(ur.bytesOut || 0),
          handlerDurationMs: Number(ur.handlerDurationMs || 0),
        });
      }
    } catch {}
  }

  // Reading seconds & uploads/storage per user
  const readingSecondsByUser = new Map<number, number>();
  const uploadBytesByUser = new Map<number, { files: number; bytes: number }>();
  const downloadBytesByUser = new Map<number, number>();
  try {
    const rRes = await db.execute(sql`
      SELECT user_id, COALESCE(SUM(active_seconds), 0)::bigint AS secs
      FROM content_view_sessions
      WHERE user_id IS NOT NULL AND started_at >= ${rangeToSinceDate(params.range)}
      GROUP BY user_id
    `);
    for (const r of (rRes.rows || []) as Array<Record<string, unknown>>) {
      readingSecondsByUser.set(Number(r.user_id), Number(r.secs || 0));
    }

    const upRes = await db.execute(sql`
      SELECT c.creator_id AS user_id, COUNT(cf.id)::int AS files, COALESCE(SUM(cf.size_bytes), 0)::bigint AS bytes
      FROM content_files cf
      JOIN contents c ON c.id = cf.content_id
      GROUP BY c.creator_id
    `);
    for (const r of (upRes.rows || []) as Array<Record<string, unknown>>) {
      uploadBytesByUser.set(Number(r.user_id), {
        files: Number(r.files || 0),
        bytes: Number(r.bytes || 0),
      });
    }

    const dlRes = await db.execute(sql`
      SELECT p.user_id, COALESCE(SUM(cf.size_bytes), 0)::bigint AS est_bytes
      FROM purchases p
      JOIN content_files cf ON cf.content_id = p.content_id
      WHERE p.status = 'active'
      GROUP BY p.user_id
    `);
    for (const r of (dlRes.rows || []) as Array<Record<string, unknown>>) {
      downloadBytesByUser.set(Number(r.user_id), Number(r.est_bytes || 0));
    }
  } catch {}

  const nowMs = Date.now();
  let totalHandlerMsAll = 0;
  let totalActiveSessionsCount = 0;

  const enriched = userRows.map((u) => {
    const sess = latestSessions.get(u.id);
    let liveStatus: 'Active' | 'Idle' | 'Inactive' | 'Disconnected' = 'Disconnected';
    if (sess) {
      const ageMs = nowMs - sess.lastSeenAt.getTime();
      if (ageMs <= 2 * 60_000) {
        liveStatus = 'Active';
        totalActiveSessionsCount += 1;
      } else if (ageMs <= 10 * 60_000) {
        liveStatus = 'Idle';
      } else if (ageMs <= 60 * 60_000) {
        liveStatus = 'Inactive';
      }
    }

    const p = persistedUsage.get(u.id);
    const m = memDeltasByUser.get(u.id);
    const apiRequests = (p?.apiRequests || 0) + (m?.apiRequests || 0);
    const errorRequests = (p?.errorRequests || 0) + (m?.errorRequests || 0);
    const bytesIn = (p?.bytesIn || 0) + (m?.bytesIn || 0);
    const bytesOut = (p?.bytesOut || 0) + (m?.bytesOut || 0);
    const handlerDurationMs = (p?.handlerDurationMs || 0) + (m?.handlerDurationMs || 0);
    totalHandlerMsAll += handlerDurationMs;

    const up = uploadBytesByUser.get(u.id) || { files: 0, bytes: 0 };
    const readingSeconds = readingSecondsByUser.get(u.id) || 0;
    const purchasedMediaBytes = downloadBytesByUser.get(u.id) || 0;

    return {
      userId: u.id,
      publicUid: u.publicUid,
      username: u.username,
      name: u.name,
      role: u.role,
      liveStatus,
      sessionDurationSeconds: sess?.durationSeconds || 0,
      lastSeenAt: sess ? sess.lastSeenAt.toISOString() : null,
      currentPath: sess?.pagePath || null,
      apiRequests,
      errorRequests,
      bytesIn,
      bytesOut,
      handlerDurationMs,
      readingSeconds,
      uploadedFilesCount: up.files,
      uploadedBytes: up.bytes,
      purchasedMediaBytes,
      estimatedCpuPctShare: 0,
      estimatedRamBytesShare: 0,
    };
  });

  // Compute transparent Estimated CPU % and RAM Share across observed handler time & active sessions
  for (const row of enriched) {
    const durShare = totalHandlerMsAll > 0 ? row.handlerDurationMs / totalHandlerMsAll : 0;
    const activeWeight =
      row.liveStatus === 'Active' && totalActiveSessionsCount > 0 ? 1 / totalActiveSessionsCount : 0;
    const combinedWeight = durShare > 0 ? durShare * 0.7 + activeWeight * 0.3 : activeWeight;
    row.estimatedCpuPctShare =
      Math.round(resources.nodeProcess.processCpuPct * combinedWeight * 100) / 100;
    row.estimatedRamBytesShare = Math.round(resources.nodeProcess.heapUsedBytes * combinedWeight);
  }

  // Summary counts before filtering
  const summary = {
    totalTrackedUsers: enriched.length,
    activeCount: enriched.filter((r) => r.liveStatus === 'Active').length,
    idleCount: enriched.filter((r) => r.liveStatus === 'Idle').length,
    inactiveCount: enriched.filter((r) => r.liveStatus === 'Inactive').length,
    disconnectedCount: enriched.filter((r) => r.liveStatus === 'Disconnected').length,
    todayDateIst: todayDate,
    inMemoryBufferedUsers: userDeltaBuffer.size,
    retryQueueSize: pendingUserRetryQueue.length,
    processCpuPct: resources.nodeProcess.processCpuPct,
    processHeapUsedBytes: resources.nodeProcess.heapUsedBytes,
    attributionMethodology:
      'CPU and RAM shares are Estimated by weighting the shared Node.js process CPU% and V8 heapUsed across each user’s measured API handler duration (70%) and active session presence (30%). Request counts, bytes, handler duration, reading seconds, and uploads are Measured.',
  };

  // Search & Status filter
  const q = params.search.trim().replace(/^@+/, '').toLowerCase();
  const filtered = enriched.filter((r) => {
    if (params.statusFilter !== 'all' && r.liveStatus.toLowerCase() !== params.statusFilter.toLowerCase()) {
      return false;
    }
    if (!q) return true;
    return (
      r.name.toLowerCase().includes(q) ||
      (r.publicUid && r.publicUid.toLowerCase().includes(q)) ||
      (r.username && r.username.toLowerCase().includes(q))
    );
  });

  // Sort
  const dir = params.sortDir === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    switch (params.sortBy) {
      case 'requests':
        return (a.apiRequests - b.apiRequests) * dir;
      case 'bandwidth':
        return (a.bytesIn + a.bytesOut - (b.bytesIn + b.bytesOut)) * dir;
      case 'handlerMs':
        return (a.handlerDurationMs - b.handlerDurationMs) * dir;
      case 'reading':
        return (a.readingSeconds - b.readingSeconds) * dir;
      case 'uploads':
        return (a.uploadedBytes - b.uploadedBytes) * dir;
      case 'session':
        return (a.sessionDurationSeconds - b.sessionDurationSeconds) * dir;
      case 'cpu':
        return (a.estimatedCpuPctShare - b.estimatedCpuPctShare) * dir;
      default: {
        const order = { Active: 0, Idle: 1, Inactive: 2, Disconnected: 3 };
        const diff = (order[a.liveStatus] - order[b.liveStatus]) * (params.sortDir === 'asc' ? 1 : -1);
        return diff !== 0 ? diff : b.apiRequests - a.apiRequests;
      }
    }
  });

  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / params.pageSize));
  const safePage = Math.max(1, Math.min(totalPages, params.page));
  const startIdx = (safePage - 1) * params.pageSize;
  const items = filtered.slice(startIdx, startIdx + params.pageSize);

  return {
    ...meta,
    range: params.range,
    summary,
    pagination: {
      page: safePage,
      pageSize: params.pageSize,
      totalItems,
      totalPages,
    },
    users: items,
  };
}

function mergeMemoryRollupsIntoRows(
  rows: Map<string, RollupAccumulator>,
  env: MonitoringEnvName | null,
  since: Date,
  allowedKinds: Set<TelemetryKind>
) {
  if (!env) return;
  for (const acc of rollupBuffer.values()) {
    if (acc.environment !== env || !allowedKinds.has(acc.kind) || acc.bucketHour < since) continue;
    const key = `${acc.kind}|${acc.routeKey}|${acc.method}`;
    const existing = rows.get(key);
    if (existing) {
      existing.hitCount += acc.hitCount;
      existing.error4xx += acc.error4xx;
      existing.error5xx += acc.error5xx;
      existing.timeoutCount += acc.timeoutCount;
      existing.latencySumMs += acc.latencySumMs;
      existing.latencyMaxMs = Math.max(existing.latencyMaxMs, acc.latencyMaxMs);
      mergeHistogramBuckets(existing.latencyBuckets, acc.latencyBuckets);
      existing.bytesIn += acc.bytesIn;
      existing.bytesOut += acc.bytesOut;
      existing.vitalsTtfbSamples += acc.vitalsTtfbSamples;
      existing.vitalsTtfbSumMs += acc.vitalsTtfbSumMs;
      existing.vitalsFcpSamples += acc.vitalsFcpSamples;
      existing.vitalsFcpSumMs += acc.vitalsFcpSumMs;
      existing.vitalsLcpSamples += acc.vitalsLcpSamples;
      existing.vitalsLcpSumMs += acc.vitalsLcpSumMs;
      existing.vitalsInpSamples += acc.vitalsInpSamples;
      existing.vitalsInpSumMs += acc.vitalsInpSumMs;
      existing.vitalsLoadSamples += acc.vitalsLoadSamples;
      existing.vitalsLoadSumMs += acc.vitalsLoadSumMs;
    } else {
      rows.set(key, {
        ...acc,
        latencyBuckets: [...acc.latencyBuckets],
      });
    }
  }
}

export async function getPerformanceDashboardData(range: MonitoringRange) {
  const envState = getMonitoringEnvState();
  const meta = await getCollectionMetadata(envState);
  const since = rangeToSinceDate(range);

  const grouped = new Map<string, RollupAccumulator>();
  const hourlyTrendMap = new Map<
    string,
    {
      bucketHour: string;
      apiHits: number;
      apiErrors: number;
      apiLatencySumMs: number;
      apiBuckets: number[];
    }
  >();

  if (envState.valid && envState.environment) {
    const env = envState.environment;
    try {
      const dbRows = await db
        .select()
        .from(monitoringTelemetryRollups)
        .where(
          and(
            eq(monitoringTelemetryRollups.environment, env),
            gte(monitoringTelemetryRollups.bucketHour, getFloorHour(since)),
            sql`${monitoringTelemetryRollups.kind} IN ('api', 'page_hard', 'page_spa')`
          )
        );

      for (const r of dbRows) {
        const kind = r.kind as TelemetryKind;
        const key = `${kind}|${r.routeKey}|${r.method}`;
        const existing = grouped.get(key);
        const rBuckets = Array.isArray(r.latencyBuckets) ? r.latencyBuckets : createEmptyHistogram();
        if (existing) {
          existing.hitCount += r.hitCount;
          existing.error4xx += r.error4xx;
          existing.error5xx += r.error5xx;
          existing.timeoutCount += r.timeoutCount;
          existing.latencySumMs += Number(r.latencySumMs);
          existing.latencyMaxMs = Math.max(existing.latencyMaxMs, r.latencyMaxMs);
          mergeHistogramBuckets(existing.latencyBuckets, rBuckets);
          existing.bytesIn += Number(r.bytesIn);
          existing.bytesOut += Number(r.bytesOut);
          existing.vitalsTtfbSamples += r.vitalsTtfbSamples;
          existing.vitalsTtfbSumMs += Number(r.vitalsTtfbSumMs);
          existing.vitalsFcpSamples += r.vitalsFcpSamples;
          existing.vitalsFcpSumMs += Number(r.vitalsFcpSumMs);
          existing.vitalsLcpSamples += r.vitalsLcpSamples;
          existing.vitalsLcpSumMs += Number(r.vitalsLcpSumMs);
          existing.vitalsInpSamples += r.vitalsInpSamples;
          existing.vitalsInpSumMs += Number(r.vitalsInpSumMs);
          existing.vitalsLoadSamples += r.vitalsLoadSamples;
          existing.vitalsLoadSumMs += Number(r.vitalsLoadSumMs);
        } else {
          grouped.set(key, {
            environment: env,
            bucketHour: r.bucketHour,
            kind,
            routeKey: r.routeKey,
            method: r.method,
            hitCount: r.hitCount,
            error4xx: r.error4xx,
            error5xx: r.error5xx,
            timeoutCount: r.timeoutCount,
            latencySumMs: Number(r.latencySumMs),
            latencyMaxMs: r.latencyMaxMs,
            latencyBuckets: [...rBuckets],
            bytesIn: Number(r.bytesIn),
            bytesOut: Number(r.bytesOut),
            vitalsTtfbSamples: r.vitalsTtfbSamples,
            vitalsTtfbSumMs: Number(r.vitalsTtfbSumMs),
            vitalsFcpSamples: r.vitalsFcpSamples,
            vitalsFcpSumMs: Number(r.vitalsFcpSumMs),
            vitalsLcpSamples: r.vitalsLcpSamples,
            vitalsLcpSumMs: Number(r.vitalsLcpSumMs),
            vitalsInpSamples: r.vitalsInpSamples,
            vitalsInpSumMs: Number(r.vitalsInpSumMs),
            vitalsLoadSamples: r.vitalsLoadSamples,
            vitalsLoadSumMs: Number(r.vitalsLoadSumMs),
          });
        }

        if (kind === 'api') {
          const hk = r.bucketHour.toISOString();
          const t = hourlyTrendMap.get(hk) || {
            bucketHour: hk,
            apiHits: 0,
            apiErrors: 0,
            apiLatencySumMs: 0,
            apiBuckets: createEmptyHistogram(),
          };
          t.apiHits += r.hitCount;
          t.apiErrors += r.error4xx + r.error5xx;
          t.apiLatencySumMs += Number(r.latencySumMs);
          mergeHistogramBuckets(t.apiBuckets, rBuckets);
          hourlyTrendMap.set(hk, t);
        }
      }
    } catch {}

    mergeMemoryRollupsIntoRows(
      grouped,
      env,
      getFloorHour(since),
      new Set(['api', 'page_hard', 'page_spa'])
    );
  }

  const apiEndpoints = [];
  const pageMetricsMap = new Map<
    string,
    {
      routeKey: string;
      hardHits: number;
      spaHits: number;
      ttfbSamples: number;
      ttfbSumMs: number;
      fcpSamples: number;
      fcpSumMs: number;
      lcpSamples: number;
      lcpSumMs: number;
      inpSamples: number;
      inpSumMs: number;
      loadSamples: number;
      loadSumMs: number;
      spaRenderSamples: number;
      spaRenderSumMs: number;
    }
  >();

  let totalApiHits = 0;
  let totalApi4xx = 0;
  let totalApi5xx = 0;
  let totalApiTimeouts = 0;
  let totalApiLatSum = 0;
  const globalApiBuckets = createEmptyHistogram();

  for (const row of grouped.values()) {
    if (row.kind === 'api') {
      totalApiHits += row.hitCount;
      totalApi4xx += row.error4xx;
      totalApi5xx += row.error5xx;
      totalApiTimeouts += row.timeoutCount;
      totalApiLatSum += row.latencySumMs;
      mergeHistogramBuckets(globalApiBuckets, row.latencyBuckets);

      const errTotal = row.error4xx + row.error5xx;
      apiEndpoints.push({
        routeKey: row.routeKey,
        method: row.method,
        hitCount: row.hitCount,
        avgMs: row.hitCount > 0 ? Math.round((row.latencySumMs / row.hitCount) * 10) / 10 : null,
        estimatedHistogramP95Ms: interpolateHistogramP95(row.latencyBuckets),
        maxMs: row.latencyMaxMs,
        errorRatePct: row.hitCount > 0 ? Math.round((errTotal / row.hitCount) * 1000) / 10 : 0,
        error4xx: row.error4xx,
        error5xx: row.error5xx,
        timeoutCount: row.timeoutCount,
        bytesOut: row.bytesOut,
      });
    } else if (row.kind === 'page_hard' || row.kind === 'page_spa') {
      const p = pageMetricsMap.get(row.routeKey) || {
        routeKey: row.routeKey,
        hardHits: 0,
        spaHits: 0,
        ttfbSamples: 0,
        ttfbSumMs: 0,
        fcpSamples: 0,
        fcpSumMs: 0,
        lcpSamples: 0,
        lcpSumMs: 0,
        inpSamples: 0,
        inpSumMs: 0,
        loadSamples: 0,
        loadSumMs: 0,
        spaRenderSamples: 0,
        spaRenderSumMs: 0,
      };
      if (row.kind === 'page_hard') {
        p.hardHits += row.hitCount;
        p.ttfbSamples += row.vitalsTtfbSamples;
        p.ttfbSumMs += row.vitalsTtfbSumMs;
        p.fcpSamples += row.vitalsFcpSamples;
        p.fcpSumMs += row.vitalsFcpSumMs;
        p.lcpSamples += row.vitalsLcpSamples;
        p.lcpSumMs += row.vitalsLcpSumMs;
        p.inpSamples += row.vitalsInpSamples;
        p.inpSumMs += row.vitalsInpSumMs;
        p.loadSamples += row.vitalsLoadSamples;
        p.loadSumMs += row.vitalsLoadSumMs;
      } else {
        p.spaHits += row.hitCount;
        p.spaRenderSamples += row.hitCount;
        p.spaRenderSumMs += row.latencySumMs;
      }
      pageMetricsMap.set(row.routeKey, p);
    }
  }

  apiEndpoints.sort((a, b) => b.hitCount - a.hitCount);
  const pages = Array.from(pageMetricsMap.values())
    .map((p) => ({
      routeKey: p.routeKey,
      hardLoadCount: p.hardHits,
      spaTransitionCount: p.spaHits,
      avgTtfbMs: p.ttfbSamples > 0 ? Math.round(p.ttfbSumMs / p.ttfbSamples) : null,
      avgFcpMs: p.fcpSamples > 0 ? Math.round(p.fcpSumMs / p.fcpSamples) : null,
      avgLcpMs: p.lcpSamples > 0 ? Math.round(p.lcpSumMs / p.lcpSamples) : null,
      avgInpMs: p.inpSamples > 0 ? Math.round(p.inpSumMs / p.inpSamples) : null,
      avgLoadMs: p.loadSamples > 0 ? Math.round(p.loadSumMs / p.loadSamples) : null,
      avgSpaRenderMs: p.spaRenderSamples > 0 ? Math.round(p.spaRenderSumMs / p.spaRenderSamples) : null,
    }))
    .sort((a, b) => b.hardLoadCount + b.spaTransitionCount - (a.hardLoadCount + a.spaTransitionCount));

  const trends = Array.from(hourlyTrendMap.values())
    .sort((a, b) => a.bucketHour.localeCompare(b.bucketHour))
    .map((t) => ({
      bucketHour: t.bucketHour,
      hits: t.apiHits,
      errors: t.apiErrors,
      avgMs: t.apiHits > 0 ? Math.round((t.apiLatencySumMs / t.apiHits) * 10) / 10 : null,
      estimatedHistogramP95Ms: interpolateHistogramP95(t.apiBuckets),
    }));

  return {
    ...meta,
    range,
    summary: {
      totalApiRequests: totalApiHits,
      avgApiMs: totalApiHits > 0 ? Math.round((totalApiLatSum / totalApiHits) * 10) / 10 : null,
      estimatedHistogramP95Ms: interpolateHistogramP95(globalApiBuckets),
      error4xx: totalApi4xx,
      error5xx: totalApi5xx,
      timeoutCount: totalApiTimeouts,
      p95Note:
        'P95 values are Estimated Histogram P95 computed from 12 disjoint latency buckets. Returns Not Available if sample count < 2 or if the 95th percentile falls in the >30,000 ms +Inf tail bucket.',
    },
    pages,
    apiEndpoints: apiEndpoints.slice(0, 100),
    trends,
  };
}

export async function getNetworkBandwidthData(range: MonitoringRange) {
  const envState = getMonitoringEnvState();
  const meta = await getCollectionMetadata(envState);
  const since = rangeToSinceDate(range);
  const grouped = new Map<string, RollupAccumulator>();

  if (envState.valid && envState.environment) {
    try {
      const dbRows = await db
        .select()
        .from(monitoringTelemetryRollups)
        .where(
          and(
            eq(monitoringTelemetryRollups.environment, envState.environment),
            gte(monitoringTelemetryRollups.bucketHour, getFloorHour(since)),
            sql`${monitoringTelemetryRollups.kind} IN ('api', 'origin_static', 'storage_op')`
          )
        );
      for (const r of dbRows) {
        const key = `${r.kind}|${r.routeKey}|${r.method}`;
        const cur = grouped.get(key);
        if (cur) {
          cur.hitCount += r.hitCount;
          cur.error4xx += r.error4xx;
          cur.error5xx += r.error5xx;
          cur.bytesIn += Number(r.bytesIn);
          cur.bytesOut += Number(r.bytesOut);
          cur.latencySumMs += Number(r.latencySumMs);
        } else {
          grouped.set(key, {
            environment: envState.environment,
            bucketHour: r.bucketHour,
            kind: r.kind as TelemetryKind,
            routeKey: r.routeKey,
            method: r.method,
            hitCount: r.hitCount,
            error4xx: r.error4xx,
            error5xx: r.error5xx,
            timeoutCount: r.timeoutCount,
            latencySumMs: Number(r.latencySumMs),
            latencyMaxMs: r.latencyMaxMs,
            latencyBuckets: createEmptyHistogram(),
            bytesIn: Number(r.bytesIn),
            bytesOut: Number(r.bytesOut),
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
          });
        }
      }
    } catch {}

    mergeMemoryRollupsIntoRows(
      grouped,
      envState.environment,
      getFloorHour(since),
      new Set(['api', 'origin_static', 'storage_op'])
    );
  }

  let apiHits = 0;
  let apiBytesIn = 0;
  let apiBytesOut = 0;
  let originStaticHits = 0;
  let originStaticBytesOut = 0;
  const topOriginRoutes: Array<{ routeKey: string; kind: string; hits: number; bytesIn: number; bytesOut: number }> = [];

  for (const row of grouped.values()) {
    if (row.kind === 'api') {
      apiHits += row.hitCount;
      apiBytesIn += row.bytesIn;
      apiBytesOut += row.bytesOut;
      topOriginRoutes.push({
        routeKey: `${row.method} ${row.routeKey}`,
        kind: 'Express API',
        hits: row.hitCount,
        bytesIn: row.bytesIn,
        bytesOut: row.bytesOut,
      });
    } else if (row.kind === 'origin_static') {
      originStaticHits += row.hitCount;
      originStaticBytesOut += row.bytesOut;
      topOriginRoutes.push({
        routeKey: row.routeKey,
        kind: 'Origin Static / SSR',
        hits: row.hitCount,
        bytesIn: row.bytesIn,
        bytesOut: row.bytesOut,
      });
    }
  }
  topOriginRoutes.sort((a, b) => b.bytesOut + b.bytesIn - (a.bytesOut + a.bytesIn));

  // Direct Tigris metadata-recorded upload/download activity
  let newUploadsCount = 0;
  let newUploadsBytes = 0;
  try {
    const [upAgg] = await db
      .select({
        cnt: sql<number>`COUNT(*)::int`,
        bytes: sql<number>`COALESCE(SUM(${contentFiles.sizeBytes}), 0)::bigint`,
      })
      .from(contentFiles)
      .where(gte(contentFiles.createdAt, since));
    newUploadsCount = Number(upAgg?.cnt || 0);
    newUploadsBytes = Number(upAgg?.bytes || 0);
  } catch {}

  const live = getLiveMinuteMetrics();

  return {
    ...meta,
    range,
    liveRate: {
      apiReqPerMin: live.apiReqPerMin,
      apiBytesInPerMin: live.apiBytesIn,
      apiBytesOutPerMin: live.apiBytesOut,
      originStaticHitsPerMin: live.originStaticHitsPerMin,
      originStaticBytesOutPerMin: live.originStaticBytesOut,
    },
    channels: {
      backendExpressApi: {
        label: 'Backend Express API (/api/*)',
        badge: 'Measured',
        hits: apiHits,
        bytesIn: apiBytesIn,
        bytesOut: apiBytesOut,
      },
      originStaticSsr: {
        label: 'Express Origin Static & SSR HTML (Origin-Served Only)',
        badge: 'Measured',
        hits: originStaticHits,
        bytesOut: originStaticBytesOut,
        note: 'Measures assets and HTML served directly by the Node.js Express origin. Requests served from upstream CDN/edge caches do not reach this server.',
      },
      upstreamCdnEdge: {
        label: 'Upstream CDN / Edge Bandwidth (Render / Cloudflare)',
        badge: 'Not Available',
        value: null,
        note: 'Not Available: No Cloudflare or Render edge analytics API integration is configured.',
      },
      directTigrisTransfers: {
        label: 'Direct Browser <-> Tigris S3 Media Transfers',
        badge: 'Not Available',
        rawSocketEgressBytes: null,
        dbRecordedNewUploadsCount: newUploadsCount,
        dbRecordedNewUploadsBytes: newUploadsBytes,
        note: 'Raw S3 socket egress bytes are Not Available (presigned uploads/downloads stream directly between browser and Tigris). PostgreSQL-recorded new file uploads in the window are shown separately.',
      },
    },
    topOriginRoutes: topOriginRoutes.slice(0, 30),
  };
}

export async function getCapacityAndForecastData() {
  const envState = getMonitoringEnvState();
  const meta = await getCollectionMetadata(envState);
  const dbProbe = await probeDatabaseDiagnostics();
  const tigrisProbe = await probeTigrisStorageDiagnostics();

  let totalRegisteredUsers = 0;
  let activeTodayUsers = 0;
  let activeLast30dUsers = 0;
  let totalContents = 0;

  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { visitDate: todayIst } = getIstCalendarDate();
    const res = await db.execute(sql`
      SELECT
        (SELECT COUNT(*)::int FROM users WHERE lower(email) <> 'personal.shubham1872@gmail.com') AS total_users,
        (SELECT COUNT(DISTINCT user_id)::int FROM user_daily_visits WHERE visit_date = ${todayIst}) AS dau,
        (SELECT COUNT(DISTINCT user_id)::int FROM user_activity_sessions WHERE last_seen_at >= ${thirtyDaysAgo}) AS mau,
        (SELECT COUNT(*)::int FROM contents WHERE deleted_at IS NULL) AS total_contents
    `);
    const r = (res.rows?.[0] || {}) as Record<string, unknown>;
    totalRegisteredUsers = Number(r.total_users || 0);
    activeTodayUsers = Number(r.dau || 0);
    activeLast30dUsers = Number(r.mau || 0);
    totalContents = Number(r.total_contents || 0);
  } catch {}

  let dailyDbGrowthBytes: number | null = null;
  let dailyTigrisGrowthBytes: number | null = null;
  let snapshotSpanHours = 0;

  if (envState.valid && envState.environment && meta.has24hBaseline) {
    try {
      const snaps = await db
        .select({
          recordedAt: monitoringSystemSnapshots.recordedAt,
          dbSizeBytes: monitoringSystemSnapshots.dbSizeBytes,
          tigrisTrackedBytes: monitoringSystemSnapshots.tigrisTrackedBytes,
        })
        .from(monitoringSystemSnapshots)
        .where(eq(monitoringSystemSnapshots.environment, envState.environment))
        .orderBy(monitoringSystemSnapshots.recordedAt);

      if (snaps.length >= 2) {
        const first = snaps[0];
        const last = snaps[snaps.length - 1];
        const spanDays = Math.max(
          1,
          (last.recordedAt.getTime() - first.recordedAt.getTime()) / (24 * 60 * 60 * 1000)
        );
        snapshotSpanHours = Math.round(spanDays * 24 * 10) / 10;
        if (first.dbSizeBytes !== null && last.dbSizeBytes !== null) {
          dailyDbGrowthBytes = Math.max(0, Math.round((last.dbSizeBytes - first.dbSizeBytes) / spanDays));
        }
        if (first.tigrisTrackedBytes !== null && last.tigrisTrackedBytes !== null) {
          dailyTigrisGrowthBytes = Math.max(
            0,
            Math.round((last.tigrisTrackedBytes - first.tigrisTrackedBytes) / spanDays)
          );
        }
      }
    } catch {}
  }

  // Also compute 30d average content_files upload rate as supplementary growth signal when snapshots < 24h
  let avgDailyUploadBytes30d = 0;
  try {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [up] = await db
      .select({ total: sql<number>`COALESCE(SUM(${contentFiles.sizeBytes}), 0)::bigint` })
      .from(contentFiles)
      .where(gte(contentFiles.createdAt, thirtyDaysAgo));
    avgDailyUploadBytes30d = Math.round(Number(up?.total || 0) / 30);
  } catch {}

  const dbSizeNow = dbProbe.dbSizeBytes || 0;
  const tigrisSizeNow = tigrisProbe.metadataInventory.s3TrackedBytes || 0;
  const perUserDbBytes = totalRegisteredUsers > 0 ? Math.round(dbSizeNow / totalRegisteredUsers) : 0;
  const perUserTigrisBytes = totalRegisteredUsers > 0 ? Math.round(tigrisSizeNow / totalRegisteredUsers) : 0;

  const canProject = meta.has24hBaseline && dailyDbGrowthBytes !== null;
  const horizons = [
    { label: '30 Days', days: 30 },
    { label: '60 Days', days: 60 },
    { label: '90 Days', days: 90 },
    { label: '6 Months', days: 180 },
    { label: '12 Months', days: 365 },
  ].map((h) => ({
    label: h.label,
    days: h.days,
    projectedDbBytes: canProject ? dbSizeNow + (dailyDbGrowthBytes || 0) * h.days : null,
    projectedTigrisBytes:
      canProject && dailyTigrisGrowthBytes !== null
        ? tigrisSizeNow + dailyTigrisGrowthBytes * h.days
        : null,
  }));

  return {
    ...meta,
    currentTotals: {
      totalRegisteredUsers,
      dauTodayIst: activeTodayUsers,
      mauLast30d: activeLast30dUsers,
      totalContents,
      dbSizeBytes: dbProbe.dbSizeBytes,
      dbQuotaBytes: dbProbe.quotaBytes,
      tigrisTrackedBytes: tigrisSizeNow,
      tigrisQuotaBytes: tigrisProbe.quotaBytes,
      perUserDbBytes,
      perUserTigrisBytes,
      avgDailyUploadBytes30d,
    },
    projectionStatus: canProject ? 'Estimated' : 'Data Insufficient',
    projectionNote: canProject
      ? `Linear extrapolation across ${snapshotSpanHours}h of collected ${envState.label} snapshots: projected = current_bytes + (observed_daily_delta * days).`
      : `Data Insufficient for growth projections (${meta.hoursCollected}h collected; requires at least 24 hours of ${envState.label} telemetry snapshots before extrapolating 30d–12m storage forecasts).`,
    dailyDbGrowthBytes,
    dailyTigrisGrowthBytes,
    horizons,
  };
}
