import { apiFetch, esc, formatBytes, formatDate, formatRelativeAge, showToast } from './api.js';

const SECTIONS = [
  { id: 'overview', label: 'Overview' },
  { id: 'resources', label: 'Resources' },
  { id: 'users', label: 'Users & Load' },
  { id: 'performance', label: 'Pages & API' },
  { id: 'database', label: 'PostgreSQL' },
  { id: 'storage', label: 'Tigris Storage' },
  { id: 'network', label: 'Bandwidth' },
  { id: 'services', label: 'Services' },
  { id: 'capacity', label: 'Capacity' },
  { id: 'alerts', label: 'Alerts' },
  { id: 'logs', label: 'Logs' },
];

const RANGES = [
  { id: 'live', label: 'Live' },
  { id: '1h', label: '1h' },
  { id: '24h', label: '24h' },
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
];

const REFRESH_OPTIONS = [
  { ms: 0, label: 'Auto-Refresh: Off' },
  { ms: 15000, label: 'Auto-Refresh: 15s' },
  { ms: 30000, label: 'Auto-Refresh: 30s' },
  { ms: 60000, label: 'Auto-Refresh: 1m' },
  { ms: 300000, label: 'Auto-Refresh: 5m' },
];

const state = {
  section: 'overview',
  range: '24h',
  refreshMs: 0,
  userSearch: '',
  userStatus: 'all',
  userSort: 'status',
  userDir: 'desc',
  userPage: 1,
  alertStatus: 'all',
  logSeverity: 'all',
  logService: 'all',
  logCategory: 'all',
  logQ: '',
  logFrom: '',
  logTo: '',
  logPage: 1,
};

let refreshTimerId = null;

export function stopMonitoringAutoRefresh() {
  if (refreshTimerId) {
    clearInterval(refreshTimerId);
    refreshTimerId = null;
  }
}

function fmtNum(val, suffix = '') {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return 'Not Available';
  return `${Number(val).toLocaleString('en-IN')}${suffix}`;
}

function fmtBytesOrNa(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return 'Not Available';
  return formatBytes(Number(val));
}

function fmtMs(val) {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return 'Not Available';
  const n = Number(val);
  return `${n >= 100 ? Math.round(n) : Math.round(n * 10) / 10} ms`;
}

function fmtDurationSec(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

function fmtDateTimeShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function sourceTag(kind, tooltip = '') {
  const tone =
    kind === 'Measured'
      ? 'text-emerald-700 dark:text-emerald-400'
      : kind === 'Estimated'
      ? 'text-amber-700 dark:text-amber-400'
      : kind === 'Provider Reported'
      ? 'text-sky-700 dark:text-sky-400'
      : 'text-slate-500 dark:text-slate-400';
  const titleAttr = tooltip ? ` title="${esc(tooltip)}"` : '';
  return `<span class="text-[11px] font-medium ${tone} cursor-help" ${titleAttr}>${esc(kind)}</span>`;
}

function statusIndicator(status) {
  const s = String(status || '').toLowerCase();
  let cls = 'text-slate-600 dark:text-slate-400';
  if (s === 'operational' || s === 'healthy' || s === 'active' || s === 'resolved') {
    cls = 'text-emerald-700 dark:text-emerald-400';
  } else if (s === 'degraded' || s === 'warning' || s === 'idle' || s === 'acknowledged') {
    cls = 'text-amber-700 dark:text-amber-400';
  } else if (s === 'down' || s === 'critical' || s === 'outage detected' || s === 'open') {
    cls = 'text-red-700 dark:text-red-400';
  }
  return `<span class="text-xs font-semibold ${cls}">${esc(status)}</span>`;
}

function renderEnvWarningBanner(data) {
  const env = data?.environment;
  if (!env || env.valid) return '';
  return `
    <div class="p-4 rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-900 dark:text-amber-200">
      <div class="font-semibold">Monitoring Environment Configuration Notice</div>
      <p class="mt-1 leading-relaxed">${esc(env.warning || 'MONITORING_ENV is not configured.')} Live local Node.js diagnostics remain visible below without database persistence.</p>
    </div>
  `;
}

function renderLineChartSvg(series, seriesConfig, emptyMessage) {
  if (!Array.isArray(series) || series.length < 2) {
    return `
      <div class="py-10 px-4 text-center text-xs text-slate-500 dark:text-slate-400 border border-dashed border-slate-200 dark:border-slate-800 rounded-lg">
        ${esc(emptyMessage || 'Collecting baseline snapshots (recorded every 60s). Time-series trends appear after at least 2 snapshots.')}
      </div>
    `;
  }

  const W = 720;
  const H = 210;
  const padL = 46;
  const padR = 16;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const allVals = [];
  for (const pt of series) {
    for (const cfg of seriesConfig) {
      const v = cfg.getValue(pt);
      if (v !== null && v !== undefined && Number.isFinite(Number(v))) {
        allVals.push(Number(v));
      }
    }
  }
  const maxVal = Math.max(1, ...allVals) * 1.12;

  const xFor = (i) => padL + (i / Math.max(1, series.length - 1)) * plotW;
  const yFor = (v) => padT + plotH - (Math.max(0, v) / maxVal) * plotH;

  const linesSvg = seriesConfig
    .map((cfg) => {
      const coords = [];
      for (let i = 0; i < series.length; i += 1) {
        const raw = cfg.getValue(series[i]);
        if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) continue;
        coords.push(`${xFor(i).toFixed(1)},${yFor(Number(raw)).toFixed(1)}`);
      }
      if (coords.length < 2) return '';
      return `<polyline fill="none" stroke="${cfg.stroke}" stroke-width="2" ${
        cfg.dashed ? 'stroke-dasharray="5 4"' : ''
      } points="${coords.join(' ')}" />`;
    })
    .join('');

  const yTicks = [0, 0.5, 1].map((f) => {
    const val = maxVal * f;
    const y = yFor(val);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="currentColor" class="text-slate-100 dark:text-slate-800" stroke-width="1" />
      <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="currentColor" class="text-slate-400 font-mono">${cfgTickFmt(seriesConfig[0], val)}</text>
    `;
  });

  const firstTs = series[0]?.recordedAt || series[0]?.bucketHour;
  const midTs = series[Math.floor(series.length / 2)]?.recordedAt || series[Math.floor(series.length / 2)]?.bucketHour;
  const lastTs = series[series.length - 1]?.recordedAt || series[series.length - 1]?.bucketHour;
  const fmtX = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return Number.isNaN(d.getTime())
      ? ''
      : d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  };

  return `
    <div class="space-y-2">
      <div class="flex flex-wrap items-center gap-4 text-[11px] text-slate-600 dark:text-slate-300">
        ${seriesConfig
          .map(
            (cfg) => `
          <span class="inline-flex items-center gap-1.5">
            <span class="inline-block w-4 border-t-2 ${cfg.dashed ? 'border-dashed' : ''}" style="border-color:${cfg.stroke}"></span>
            <span>${esc(cfg.label)}</span>
          </span>
        `
          )
          .join('')}
      </div>
      <div class="overflow-x-auto">
        <svg viewBox="0 0 ${W} ${H}" class="w-full min-w-[440px] h-52">
          ${yTicks.join('')}
          ${linesSvg}
          <text x="${padL}" y="${H - 6}" text-anchor="start" font-size="10" fill="currentColor" class="text-slate-400 font-mono">${esc(fmtX(firstTs))}</text>
          <text x="${padL + plotW / 2}" y="${H - 6}" text-anchor="middle" font-size="10" fill="currentColor" class="text-slate-400 font-mono">${esc(fmtX(midTs))}</text>
          <text x="${W - padR}" y="${H - 6}" text-anchor="end" font-size="10" fill="currentColor" class="text-slate-400 font-mono">${esc(fmtX(lastTs))}</text>
        </svg>
      </div>
    </div>
  `;
}

function cfgTickFmt(cfg, val) {
  if (cfg && typeof cfg.formatTick === 'function') return cfg.formatTick(val);
  return Math.round(val).toString();
}

function renderOverviewSection(data) {
  const k = data.kpis || {};
  const repo = data.repoProductionConfig || {};
  const history = data.history || [];

  const cpuChart = renderLineChartSvg(history, [
    {
      label: 'Process CPU % (Measured)',
      stroke: '#0284c7',
      dashed: false,
      getValue: (p) => p.processCpuPct,
      formatTick: (v) => `${Math.round(v)}%`,
    },
    {
      label: 'Active Users (Measured)',
      stroke: '#16a34a',
      dashed: false,
      getValue: (p) => p.activeUsersCount,
    },
  ]);

  const latChart = renderLineChartSvg(history, [
    {
      label: 'API Avg ms (Measured)',
      stroke: '#0f2547',
      dashed: false,
      getValue: (p) => p.apiAvgMs,
      formatTick: (v) => `${Math.round(v)}ms`,
    },
    {
      label: 'Estimated Histogram P95 ms',
      stroke: '#d97706',
      dashed: true,
      getValue: (p) => p.apiP95Ms,
    },
  ]);

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <!-- 6 Primary Infrastructure KPIs -->
      <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Node.js Process CPU</span>
            ${sourceTag('Measured', 'Computed from process.cpuUsage() normalized by elapsed wall time and effective CPU cores.')}
          </div>
          <div class="font-mono text-2xl font-semibold text-slate-900 dark:text-white mt-1.5 tabular-nums">
            ${k.cpuUsagePct !== null && k.cpuUsagePct !== undefined ? `${Number(k.cpuUsagePct).toFixed(1)}%` : 'Not Available'}
          </div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${fmtNum(k.apiReqPerMin, ' API req/min')} · P95 ${fmtMs(k.apiP95Ms)}</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Process RSS &amp; V8 Heap</span>
            ${sourceTag('Measured', 'process.memoryUsage() RSS and heapUsed vs v8.getHeapStatistics().heap_size_limit.')}
          </div>
          <div class="font-mono text-2xl font-semibold text-slate-900 dark:text-white mt-1.5 tabular-nums">
            ${fmtBytesOrNa(k.ramUsedBytes)}
          </div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">Heap ${fmtBytesOrNa(k.ramHeapUsedBytes)} / ${fmtBytesOrNa(k.ramHeapLimitBytes)}</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Active Users (5m Heartbeat)</span>
            ${sourceTag('Measured', 'Distinct non-Super-Admin users with active heartbeat in user_activity_sessions within 5 minutes.')}
          </div>
          <div class="font-mono text-2xl font-semibold text-slate-900 dark:text-white mt-1.5 tabular-nums">
            ${fmtNum(k.activeUsersNow)}
          </div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${fmtNum(k.totalRegisteredUsers)} registered users</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>PostgreSQL Database Size</span>
            ${sourceTag('Measured', 'pg_database_size(current_database()) live query.')}
          </div>
          <div class="font-mono text-2xl font-semibold text-slate-900 dark:text-white mt-1.5 tabular-nums">
            ${fmtBytesOrNa(k.dbSizeBytes)}
          </div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">
            ${k.dbQuotaBytes ? `Limit ${fmtBytesOrNa(k.dbQuotaBytes)} · ` : ''}${fmtNum(k.dbActiveConns, ' active queries')}
          </div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Tigris Tracked Objects</span>
            ${sourceTag('Measured', 'PostgreSQL content_files metadata sum (raw bucket listing requires s3:ListBucket).')}
          </div>
          <div class="font-mono text-2xl font-semibold text-slate-900 dark:text-white mt-1.5 tabular-nums">
            ${fmtBytesOrNa(k.tigrisTrackedBytes)}
          </div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${fmtNum(k.tigrisTrackedFiles, ' tracked files')} · HEAD ${fmtMs(k.tigrisLatencyMs)}</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Platform Service Health</span>
            ${sourceTag('Measured', 'Aggregated across 11 live ScholarPress subsystem probes.')}
          </div>
          <div class="mt-2">${statusIndicator(k.serverHealth || 'Healthy')}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${fmtNum(k.openAlertsCount)} open/acknowledged alert(s)</div>
        </div>
      </div>

      <!-- Historical Telemetry Charts -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div class="flex items-center justify-between gap-2 mb-3">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Process CPU &amp; Active Users</h3>
            <span class="text-[11px] text-slate-500">${esc(data.environment?.label || '')}</span>
          </div>
          ${cpuChart}
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <div class="flex items-center justify-between gap-2 mb-3">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">API Latency (Avg vs Estimated Histogram P95)</h3>
            <span class="text-[11px] text-slate-500">${esc(data.environment?.label || '')}</span>
          </div>
          ${latChart}
        </div>
      </div>

      <!-- Separate Repository-Declared Production Reference Config (Never Mixed With Preview) -->
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Production Reference Configuration (Repository-Declared)</h3>
            <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${esc(repo.disclaimer || '')}</p>
          </div>
          <span class="text-[11px] font-mono text-slate-500">${esc(repo.sourceLabel || 'render.yaml')}</span>
        </div>
        <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 pt-1 text-xs">
          <div><div class="text-slate-500">Render Web Plan</div><div class="font-mono font-semibold text-slate-900 dark:text-white mt-0.5">${esc(repo.webPlan || 'Not Declared')}</div></div>
          <div><div class="text-slate-500">Declared RAM</div><div class="font-mono font-semibold text-slate-900 dark:text-white mt-0.5">${esc(repo.webRamLimitLabel || 'Not Declared')}</div></div>
          <div><div class="text-slate-500">Declared CPU</div><div class="font-mono font-semibold text-slate-900 dark:text-white mt-0.5">${esc(repo.webCpuLabel || 'Not Declared')}</div></div>
          <div><div class="text-slate-500">Node Heap Flag</div><div class="font-mono font-semibold text-slate-900 dark:text-white mt-0.5">${repo.nodeHeapLimitMb ? `${repo.nodeHeapLimitMb} MB` : 'Default'}</div></div>
          <div><div class="text-slate-500">Declared DB Plan</div><div class="font-mono font-semibold text-slate-900 dark:text-white mt-0.5">${esc(repo.postgresPlan || 'Not Declared')} (${esc(repo.postgresStorageLimitLabel || '—')})</div></div>
          <div><div class="text-slate-500">Provider Live API</div><div class="font-semibold text-slate-500 mt-0.5">Not Available</div></div>
        </div>
      </div>
    </div>
  `;
}

function renderResourcesSection(data) {
  const c = data.current || {};
  const np = c.nodeProcess || {};
  const hc = c.hostContainer || {};
  const dk = c.disk || {};
  const gpu = c.gpu || {};
  const fsInfo = dk.filesystem;
  const repo = data.repoProductionConfig || {};

  const memChart = renderLineChartSvg(data.history || [], [
    {
      label: 'Node.js RSS MB (Measured)',
      stroke: '#0284c7',
      dashed: false,
      getValue: (p) => (p.processRssBytes != null ? p.processRssBytes / (1024 * 1024) : null),
      formatTick: (v) => `${Math.round(v)}MB`,
    },
    {
      label: 'V8 Heap Used MB (Measured)',
      stroke: '#16a34a',
      dashed: false,
      getValue: (p) => (p.processHeapUsedBytes != null ? p.processHeapUsedBytes / (1024 * 1024) : null),
    },
  ]);

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <!-- Node.js Process Scope -->
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Node.js Runtime Process</h3>
            ${sourceTag('Measured', 'Direct V8 and Node.js runtime telemetry for the active container process.')}
          </div>
          <dl class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Process CPU Utilization</dt><dd class="font-mono font-semibold tabular-nums">${np.processCpuPct !== undefined ? `${Number(np.processCpuPct).toFixed(2)}%` : 'Not Available'}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Process RSS (Resident Set)</dt><dd class="font-mono tabular-nums">${fmtBytesOrNa(np.rssBytes)}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">V8 Heap Used / Allocated</dt><dd class="font-mono tabular-nums">${fmtBytesOrNa(np.heapUsedBytes)} / ${fmtBytesOrNa(np.heapTotalBytes)}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">V8 Heap Limit (heap_size_limit)</dt><dd class="font-mono tabular-nums">${fmtBytesOrNa(np.heapLimitBytes)} (${np.heapUtilizationPct ?? '—'}%)</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">External / ArrayBuffers</dt><dd class="font-mono tabular-nums">${fmtBytesOrNa(np.externalBytes)} / ${fmtBytesOrNa(np.arrayBuffersBytes)}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Event Loop Lag (P50 / P95 / Max)</dt><dd class="font-mono tabular-nums">${fmtMs(np.eventLoopP50Ms)} · ${fmtMs(np.eventLoopP95Ms)} · ${fmtMs(np.eventLoopMaxMs)}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Node Version · PID · Uptime</dt><dd class="font-mono tabular-nums">${esc(np.nodeVersion || '—')} · ${esc(np.pid)} · ${fmtDurationSec(np.uptimeSeconds)}</dd></div>
          </dl>
        </div>

        <!-- Host / Container OS Scope -->
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Host / Container OS &amp; Disk</h3>
            ${sourceTag('Measured', `Memory source: ${hc.containerMemSource || 'node:os'}`)}
          </div>
          <dl class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Container Memory (${esc(hc.containerMemSource || 'OS')})</dt><dd class="font-mono tabular-nums">${fmtBytesOrNa(hc.containerMemUsedBytes)} / ${fmtBytesOrNa(hc.containerMemLimitBytes)}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">CPU Cores (Host / Cgroup Limit)</dt><dd class="font-mono tabular-nums">${fmtNum(hc.hostCpuCores)} / ${hc.cgroupCpuLimitCores !== null ? hc.cgroupCpuLimitCores : 'Unlimited'}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">OS Load Avg (1m / 5m / 15m)</dt><dd class="font-mono tabular-nums">${hc.loadAvg1m} · ${hc.loadAvg5m} · ${hc.loadAvg15m}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Ephemeral Filesystem Used / Free</dt><dd class="font-mono tabular-nums">${fsInfo ? `${fmtBytesOrNa(fsInfo.usedBytes)} / ${fmtBytesOrNa(fsInfo.freeBytes)}` : 'Not Available'}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Local storage/ · .thumbs/ · .chunks/</dt><dd class="font-mono tabular-nums">${fmtBytesOrNa(dk.localStorageDir?.bytes)} · ${fmtBytesOrNa(dk.localThumbsDir?.bytes)} · ${fmtBytesOrNa(dk.localChunksDir?.bytes)}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">GPU Accelerator Metrics</dt><dd class="text-slate-500 text-right">${esc(gpu.message || 'Not Available')}</dd></div>
            <div class="py-2 flex justify-between gap-3"><dt class="text-slate-500">Render Provider API</dt><dd class="text-slate-500 text-right">${repo.providerApiConfigured ? 'Connected' : 'Not Available (RENDER_API_KEY unset)'}</dd></div>
          </dl>
        </div>
      </div>

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
        <h3 class="text-sm font-semibold text-slate-900 dark:text-white mb-3">Node.js Process Memory History</h3>
        ${memChart}
      </div>
    </div>
  `;
}

function renderUsersSection(data) {
  const s = data.summary || {};
  const rows = data.users || [];
  const p = data.pagination || { page: 1, totalPages: 1, totalItems: 0 };

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Tracked Users (Excl. Super Admin)</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(s.totalTrackedUsers)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Active · Idle</div>
          <div class="font-mono text-xl font-semibold text-emerald-700 dark:text-emerald-400 mt-1 tabular-nums">${fmtNum(s.activeCount)} <span class="text-sm text-amber-600">· ${fmtNum(s.idleCount)}</span></div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Inactive · Disconnected</div>
          <div class="font-mono text-xl font-semibold text-slate-700 dark:text-slate-300 mt-1 tabular-nums">${fmtNum(s.inactiveCount)} · ${fmtNum(s.disconnectedCount)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">In-Memory LRU Buffer</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(s.inMemoryBufferedUsers)}/500</div>
        </div>
      </div>

      <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120] text-xs text-slate-600 dark:text-slate-300">
        <span class="font-semibold text-amber-700 dark:text-amber-400">Attribution Methodology:</span> ${esc(s.attributionMethodology || '')}
      </div>

      <!-- Search, Filter & Sort Controls -->
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 flex flex-col md:flex-row items-stretch md:items-center gap-2.5">
        <input id="mon-user-search" type="search" value="${esc(state.userSearch)}" placeholder="Search UID, @username, or name..." class="flex-1 px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
        <div class="flex flex-wrap items-center gap-2">
          <select id="mon-user-status" class="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
            <option value="all" ${state.userStatus === 'all' ? 'selected' : ''}>All Statuses</option>
            <option value="active" ${state.userStatus === 'active' ? 'selected' : ''}>Active</option>
            <option value="idle" ${state.userStatus === 'idle' ? 'selected' : ''}>Idle</option>
            <option value="inactive" ${state.userStatus === 'inactive' ? 'selected' : ''}>Inactive</option>
            <option value="disconnected" ${state.userStatus === 'disconnected' ? 'selected' : ''}>Disconnected</option>
          </select>
          <select id="mon-user-sort" class="px-3 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
            <option value="status" ${state.userSort === 'status' ? 'selected' : ''}>Sort: Live Status</option>
            <option value="requests" ${state.userSort === 'requests' ? 'selected' : ''}>Sort: API Requests</option>
            <option value="bandwidth" ${state.userSort === 'bandwidth' ? 'selected' : ''}>Sort: Bandwidth</option>
            <option value="handlerMs" ${state.userSort === 'handlerMs' ? 'selected' : ''}>Sort: Handler Time</option>
            <option value="reading" ${state.userSort === 'reading' ? 'selected' : ''}>Sort: Reading Time</option>
            <option value="uploads" ${state.userSort === 'uploads' ? 'selected' : ''}>Sort: Uploaded Storage</option>
            <option value="cpu" ${state.userSort === 'cpu' ? 'selected' : ''}>Sort: Est. CPU Share</option>
          </select>
          <button type="button" id="mon-user-search-btn" class="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 whitespace-nowrap">Apply</button>
        </div>
      </div>

      <!-- Desktop Table (>=768px) -->
      <div class="hidden md:block bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <table class="w-full min-w-[960px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-3">User / UID</th>
              <th class="px-4 py-3">Status &amp; Session</th>
              <th class="px-4 py-3 text-right">API Req (Measured)</th>
              <th class="px-4 py-3 text-right">Handler ms (Measured)</th>
              <th class="px-4 py-3 text-right">In / Out (Measured)</th>
              <th class="px-4 py-3 text-right">Read · Uploads</th>
              <th class="px-4 py-3 text-right">Est. CPU% · Est. Heap</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              rows.length
                ? rows
                    .map(
                      (u) => `
                  <tr class="hover:bg-slate-50/70 dark:hover:bg-slate-900/35">
                    <td class="px-4 py-3">
                      <div class="font-semibold text-slate-900 dark:text-white">${esc(u.name)}</div>
                      <div class="font-mono text-[11px] text-slate-500">${esc(u.publicUid || '—')}${u.username ? ` · @${esc(u.username)}` : ''}</div>
                    </td>
                    <td class="px-4 py-3">
                      <div>${statusIndicator(u.liveStatus)}</div>
                      <div class="font-mono text-[11px] text-slate-500">${fmtDurationSec(u.sessionDurationSeconds)}${u.lastSeenAt ? ` · ${esc(formatRelativeAge(u.lastSeenAt))}` : ''}</div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums">
                      <div>${fmtNum(u.apiRequests)}</div>
                      ${u.errorRequests > 0 ? `<div class="text-[11px] text-red-600">${u.errorRequests} err</div>` : ''}
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums">${fmtNum(u.handlerDurationMs, ' ms')}</td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums">
                      <div>↓ ${fmtBytesOrNa(u.bytesIn)}</div>
                      <div class="text-[11px] text-slate-500">↑ ${fmtBytesOrNa(u.bytesOut)}</div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums">
                      <div>${fmtDurationSec(u.readingSeconds)}</div>
                      <div class="text-[11px] text-slate-500">${u.uploadedFilesCount} files (${fmtBytesOrNa(u.uploadedBytes)})</div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums" title="Estimated proportional share of shared Node.js process CPU &amp; Heap">
                      <div class="text-amber-700 dark:text-amber-400 font-semibold">${Number(u.estimatedCpuPctShare || 0).toFixed(2)}% <span class="font-sans text-[10px] font-normal">Est.</span></div>
                      <div class="text-[11px] text-slate-500">${fmtBytesOrNa(u.estimatedRamBytesShare)}</div>
                    </td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="7" class="px-4 py-10 text-center text-slate-500">No user activity matched the current filters.</td></tr>`
            }
          </tbody>
        </table>
      </div>

      <!-- Mobile Cards (<768px) -->
      <div class="md:hidden space-y-2.5">
        ${
          rows.length
            ? rows
                .map(
                  (u) => `
              <details class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 text-xs">
                <summary class="flex items-center justify-between gap-2 cursor-pointer list-none">
                  <div class="min-w-0">
                    <div class="font-semibold text-slate-900 dark:text-white truncate">${esc(u.name)}</div>
                    <div class="font-mono text-[11px] text-slate-500">${esc(u.publicUid || '—')} · ${fmtNum(u.apiRequests, ' req')}</div>
                  </div>
                  <div class="text-right shrink-0">${statusIndicator(u.liveStatus)}</div>
                </summary>
                <div class="grid grid-cols-2 gap-2 pt-3 mt-3 border-t border-slate-100 dark:border-slate-800 font-mono text-[11px]">
                  <div><span class="text-slate-500 block font-sans">Handler ms (Measured)</span>${fmtNum(u.handlerDurationMs, ' ms')}</div>
                  <div><span class="text-slate-500 block font-sans">Bandwidth In / Out</span>${fmtBytesOrNa(u.bytesIn)} / ${fmtBytesOrNa(u.bytesOut)}</div>
                  <div><span class="text-slate-500 block font-sans">Reading · Uploads</span>${fmtDurationSec(u.readingSeconds)} · ${fmtBytesOrNa(u.uploadedBytes)}</div>
                  <div><span class="text-slate-500 block font-sans">Est. CPU · Heap</span>${Number(u.estimatedCpuPctShare || 0).toFixed(2)}% · ${fmtBytesOrNa(u.estimatedRamBytesShare)}</div>
                </div>
              </details>
            `
                )
                .join('')
            : `<div class="p-6 text-center text-xs text-slate-500 bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl">No users matched.</div>`
        }
      </div>

      <!-- Pagination -->
      <div class="flex items-center justify-between text-xs text-slate-500">
        <span class="tabular-nums">Page ${p.page} of ${p.totalPages} (${fmtNum(p.totalItems)} users)</span>
        <div class="flex items-center gap-2">
          <button type="button" data-mon-user-page="${Math.max(1, p.page - 1)}" ${p.page <= 1 ? 'disabled' : ''} class="mon-user-page-btn px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-40">Previous</button>
          <button type="button" data-mon-user-page="${Math.min(p.totalPages, p.page + 1)}" ${p.page >= p.totalPages ? 'disabled' : ''} class="mon-user-page-btn px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-40">Next</button>
        </div>
      </div>
    </div>
  `;
}

function renderPerformanceSection(data) {
  const s = data.summary || {};
  const pages = data.pages || [];
  const apis = data.apiEndpoints || [];
  const trendChart = renderLineChartSvg(
    data.trends || [],
    [
      {
        label: 'API Avg ms (Measured)',
        stroke: '#0284c7',
        dashed: false,
        getValue: (p) => p.avgMs,
        formatTick: (v) => `${Math.round(v)}ms`,
      },
      {
        label: 'Estimated Histogram P95 ms',
        stroke: '#d97706',
        dashed: true,
        getValue: (p) => p.estimatedHistogramP95Ms,
      },
    ],
    'Hourly endpoint performance trends will appear once API traffic buckets accumulate.'
  );

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Total API Requests</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(s.totalApiRequests)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Mean API Latency</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtMs(s.avgApiMs)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Estimated Histogram P95</div>
          <div class="font-mono text-xl font-semibold text-amber-700 dark:text-amber-400 mt-1 tabular-nums">${fmtMs(s.estimatedHistogramP95Ms)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">4xx / 5xx Errors</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(s.error4xx)} / <span class="${s.error5xx > 0 ? 'text-red-600' : ''}">${fmtNum(s.error5xx)}</span></div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Timeouts (408 / 504)</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(s.timeoutCount)}</div>
        </div>
      </div>

      <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120] text-xs text-slate-600 dark:text-slate-300">
        ${esc(s.p95Note || '')} Browser Web Vitals capture hard document loads (TTFB, FCP, LCP, page-lifecycle INP, Load) separately from SPA hash transitions (SPA Render Time only).
      </div>

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
        <h3 class="text-sm font-semibold text-slate-900 dark:text-white mb-3">Hourly API Latency Trend</h3>
        ${trendChart}
      </div>

      <!-- Verified ScholarPress Client Pages & Web Vitals -->
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">ScholarPress Page Performance (Verified Routes)</h3>
          ${sourceTag('Measured', 'Collected via PerformanceObserver in real user browsers.')}
        </div>
        <table class="w-full min-w-[820px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Route</th>
              <th class="px-4 py-2.5 text-right">Hard Loads</th>
              <th class="px-4 py-2.5 text-right">TTFB</th>
              <th class="px-4 py-2.5 text-right">FCP</th>
              <th class="px-4 py-2.5 text-right">LCP</th>
              <th class="px-4 py-2.5 text-right">INP</th>
              <th class="px-4 py-2.5 text-right">SPA Navs</th>
              <th class="px-4 py-2.5 text-right">SPA Render</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              pages.length
                ? pages
                    .map(
                      (p) => `
                  <tr class="hover:bg-slate-50/70 dark:hover:bg-slate-900/35">
                    <td class="px-4 py-2.5 font-mono font-medium text-slate-900 dark:text-white">${esc(p.routeKey)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(p.hardLoadCount)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(p.avgTtfbMs)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(p.avgFcpMs)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(p.avgLcpMs)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(p.avgInpMs)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(p.spaTransitionCount)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(p.avgSpaRenderMs)}</td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="8" class="px-4 py-8 text-center text-slate-500">No browser Web Vitals recorded in this window yet. Browse public or admin routes to populate real navigation timings.</td></tr>`
            }
          </tbody>
        </table>
      </div>

      <!-- Express API Endpoints Table -->
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">API Endpoint Latency &amp; Error Breakdown</h3>
          ${sourceTag('Estimated', 'P95 uses Estimated Histogram P95; Count, Avg, Max, Errors, and Bytes are Measured.')}
        </div>
        <table class="w-full min-w-[860px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Method &amp; Route</th>
              <th class="px-4 py-2.5 text-right">Requests</th>
              <th class="px-4 py-2.5 text-right">Avg</th>
              <th class="px-4 py-2.5 text-right">Est. Hist P95</th>
              <th class="px-4 py-2.5 text-right">Max</th>
              <th class="px-4 py-2.5 text-right">Error % (4xx / 5xx)</th>
              <th class="px-4 py-2.5 text-right">Bytes Out</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              apis.length
                ? apis
                    .map(
                      (a) => `
                  <tr class="hover:bg-slate-50/70 dark:hover:bg-slate-900/35">
                    <td class="px-4 py-2.5 font-mono text-slate-900 dark:text-white"><span class="font-semibold text-[#0F2547] dark:text-sky-400">${esc(a.method)}</span> ${esc(a.routeKey)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(a.hitCount)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(a.avgMs)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums text-amber-700 dark:text-amber-400">${fmtMs(a.estimatedHistogramP95Ms)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtMs(a.maxMs)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${a.errorRatePct}% (${a.error4xx}/${a.error5xx})</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtBytesOrNa(a.bytesOut)}</td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="7" class="px-4 py-8 text-center text-slate-500">No API requests recorded in this range yet.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderDatabaseSection(data) {
  const d = data.database || {};
  const pool = d.pool || {};
  const conns = d.connections || {};
  const st = d.stats || {};
  const tables = d.tables || [];

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Database Health &amp; Ping</div>
          <div class="mt-1.5 flex items-center justify-between">${statusIndicator(d.status || 'Unknown')} <span class="font-mono text-xs">${fmtMs(d.pingLatencyMs)}</span></div>
          <div class="text-[11px] text-slate-500 mt-1 truncate">${esc(d.version || 'PostgreSQL')}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Database Size</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtBytesOrNa(d.dbSizeBytes)}</div>
          <div class="text-[11px] text-slate-500 mt-1">${esc(d.quotaNotice || '')}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Pool &amp; Active Queries</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(pool.totalCount)}/${fmtNum(pool.maxConnections)}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">Idle: ${fmtNum(pool.idleCount)} · Waiting: ${fmtNum(pool.waitingCount)} · Server Active: ${fmtNum(conns.active)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Buffer Cache Hit Ratio</div>
          <div class="font-mono text-xl font-semibold text-emerald-700 dark:text-emerald-400 mt-1 tabular-nums">${st.cacheHitRatioPct !== null && st.cacheHitRatioPct !== undefined ? `${st.cacheHitRatioPct}%` : 'Not Available'}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">Commits: ${fmtNum(st.xactCommit)} · Deadlocks: ${fmtNum(st.deadlocks)}</div>
        </div>
      </div>

      <div class="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120] text-xs text-slate-600 dark:text-slate-300">
        ${esc(d.pgStatStatementsNote || '')}
      </div>

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Table Storage &amp; Tuple Statistics (pg_stat_user_tables)</h3>
          ${sourceTag('Measured', 'Live PostgreSQL catalog inspection.')}
        </div>
        <table class="w-full min-w-[780px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Table</th>
              <th class="px-4 py-2.5 text-right">Live Rows</th>
              <th class="px-4 py-2.5 text-right">Dead Rows</th>
              <th class="px-4 py-2.5 text-right">Total Size</th>
              <th class="px-4 py-2.5 text-right">Heap / Indexes</th>
              <th class="px-4 py-2.5 text-right">Seq / Idx Scans</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              tables.length
                ? tables
                    .map(
                      (t) => `
                  <tr class="hover:bg-slate-50/70 dark:hover:bg-slate-900/35">
                    <td class="px-4 py-2.5 font-mono font-medium text-slate-900 dark:text-white">${esc(t.tableName)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(t.liveRows)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(t.deadRows)}</td>
                    <td class="px-4 py-2.5 text-right font-mono font-semibold tabular-nums">${fmtBytesOrNa(t.totalBytes)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtBytesOrNa(t.tableBytes)} / ${fmtBytesOrNa(t.indexBytes)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(t.seqScan)} / ${fmtNum(t.idxScan)}</td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="6" class="px-4 py-8 text-center text-slate-500">Table statistics unavailable.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderStorageSection(data) {
  const st = data.storage || {};
  const inv = st.metadataInventory || {};
  const byType = inv.byFileType || [];
  const leaders = inv.perUserLeaderboard || [];

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="p-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/25 text-xs text-amber-900 dark:text-amber-200">
        <div class="font-semibold">Tigris Bucket Inventory Scope Notice</div>
        <p class="mt-1 leading-relaxed">${esc(st.listBucketNotice || '')}</p>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Tigris Bucket Status</div>
          <div class="mt-1.5 flex items-center justify-between">${statusIndicator(st.connectivityStatus || 'Not Configured')} <span class="font-mono text-xs">${fmtMs(st.headLatencyMs)}</span></div>
          <div class="text-[11px] font-mono text-slate-500 mt-1 truncate">${esc(st.bucket || '—')} · ${esc(st.endpoint || '—')}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Tracked S3 Content Storage</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtBytesOrNa(inv.s3TrackedBytes)}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${fmtNum(inv.s3TrackedFiles)} files · ${fmtNum(inv.s3AvatarRefsCount)} S3 avatars</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Local Disk Tracked Files</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtBytesOrNa(inv.localTrackedBytes)}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${fmtNum(inv.localTrackedFiles)} local files</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Provider Storage Quota</div>
          <div class="font-mono text-lg font-semibold text-slate-700 dark:text-slate-300 mt-1 tabular-nums">${st.quotaBytes ? fmtBytesOrNa(st.quotaBytes) : 'Not Available'}</div>
          <div class="text-[11px] text-slate-500 mt-1">${esc(st.quotaNotice || '')}</div>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white mb-3">Tracked S3 Media by File Type</h3>
          <div class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            ${
              byType.length
                ? byType
                    .map(
                      (b) => `
                  <div class="py-2 flex items-center justify-between">
                    <span class="font-mono uppercase text-slate-800 dark:text-slate-200">${esc(b.fileType)}</span>
                    <span class="font-mono tabular-nums text-slate-600 dark:text-slate-300">${fmtNum(b.fileCount)} files · <strong>${fmtBytesOrNa(b.totalBytes)}</strong></span>
                  </div>
                `
                    )
                    .join('')
                : `<div class="py-6 text-center text-slate-500">No S3-tracked files recorded in PostgreSQL yet.</div>`
            }
          </div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-5">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white mb-3">Top Creators by Tracked Tigris Storage</h3>
          <div class="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            ${
              leaders.length
                ? leaders
                    .map(
                      (u) => `
                  <div class="py-2 flex items-center justify-between gap-2">
                    <div class="min-w-0">
                      <div class="font-medium text-slate-900 dark:text-white truncate">${esc(u.name)}</div>
                      <div class="font-mono text-[11px] text-slate-500">${esc(u.publicUid || '—')} · ${fmtNum(u.fileCount)} files</div>
                    </div>
                    <span class="font-mono font-semibold tabular-nums shrink-0">${fmtBytesOrNa(u.totalBytes)}</span>
                  </div>
                `
                    )
                    .join('')
                : `<div class="py-6 text-center text-slate-500">No creator S3 storage records yet.</div>`
            }
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderNetworkSection(data) {
  const lr = data.liveRate || {};
  const ch = data.channels || {};
  const api = ch.backendExpressApi || {};
  const stat = ch.originStaticSsr || {};
  const cdn = ch.upstreamCdnEdge || {};
  const tig = ch.directTigrisTransfers || {};
  const routes = data.topOriginRoutes || [];

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">${esc(api.label || 'Backend Express API')}</h3>
            ${sourceTag('Measured', 'Measured inside Express HTTP middleware.')}
          </div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white tabular-nums">↓ ${fmtBytesOrNa(api.bytesIn)} · ↑ ${fmtBytesOrNa(api.bytesOut)}</div>
          <div class="text-xs text-slate-500 tabular-nums">${fmtNum(api.hits)} requests in window · Live 1m: ${fmtNum(lr.apiReqPerMin)} req (${fmtBytesOrNa(lr.apiBytesOutPerMin)}/m out)</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">${esc(stat.label || 'Origin Static & SSR')}</h3>
            ${sourceTag('Measured', stat.note || '')}
          </div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white tabular-nums">↑ ${fmtBytesOrNa(stat.bytesOut)}</div>
          <div class="text-xs text-slate-500">${esc(stat.note || '')}</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">${esc(cdn.label || 'Upstream CDN / Edge')}</h3>
            ${sourceTag('Not Available', cdn.note || '')}
          </div>
          <div class="font-mono text-xl font-semibold text-slate-500">Not Available</div>
          <div class="text-xs text-slate-500">${esc(cdn.note || '')}</div>
        </div>

        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-semibold text-slate-900 dark:text-white">${esc(tig.label || 'Direct Tigris Media')}</h3>
            ${sourceTag('Not Available', tig.note || '')}
          </div>
          <div class="font-mono text-xl font-semibold text-slate-500">Raw Egress: Not Available</div>
          <div class="text-xs text-slate-500">${esc(tig.note || '')} <strong class="text-slate-700 dark:text-slate-300">DB-Recorded Uploads: ${fmtNum(tig.dbRecordedNewUploadsCount)} files (${fmtBytesOrNa(tig.dbRecordedNewUploadsBytes)})</strong></div>
        </div>
      </div>

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Highest-Bandwidth Express Origin Endpoints</h3>
        </div>
        <table class="w-full min-w-[680px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Route</th>
              <th class="px-4 py-2.5">Channel</th>
              <th class="px-4 py-2.5 text-right">Hits</th>
              <th class="px-4 py-2.5 text-right">Bytes In</th>
              <th class="px-4 py-2.5 text-right">Bytes Out</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              routes.length
                ? routes
                    .map(
                      (r) => `
                  <tr class="hover:bg-slate-50/70 dark:hover:bg-slate-900/35">
                    <td class="px-4 py-2.5 font-mono text-slate-900 dark:text-white">${esc(r.routeKey)}</td>
                    <td class="px-4 py-2.5 text-slate-500">${esc(r.kind)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtNum(r.hits)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums">${fmtBytesOrNa(r.bytesIn)}</td>
                    <td class="px-4 py-2.5 text-right font-mono tabular-nums font-semibold">${fmtBytesOrNa(r.bytesOut)}</td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="5" class="px-4 py-8 text-center text-slate-500">No origin traffic recorded in this time window yet.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderServicesSection(data) {
  const svcs = data.services || [];
  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div>
          <span class="text-slate-500">Overall Subsystem Status:</span>
          <span class="ml-2">${statusIndicator(data.overallStatus || 'Healthy')}</span>
        </div>
        <div class="font-mono text-slate-500">Probed (30s TTL cache): ${esc(fmtDateTimeShort(data.checkedAt))}</div>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
        ${svcs
          .map(
            (s) => `
          <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <div class="font-semibold text-sm text-slate-900 dark:text-white">${esc(s.name)}</div>
              ${statusIndicator(s.status)}
            </div>
            <div class="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">${esc(s.summary)}</div>
            ${s.latencyMs !== null && s.latencyMs !== undefined ? `<div class="font-mono text-[11px] text-slate-500">Probe latency: ${fmtMs(s.latencyMs)}</div>` : ''}
          </div>
        `
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderCapacitySection(data) {
  const c = data.currentTotals || {};
  const horizons = data.horizons || [];
  const isSufficient = data.projectionStatus === 'Estimated';

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Registered · DAU · MAU</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtNum(c.totalRegisteredUsers)}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">DAU (IST): ${fmtNum(c.dauTodayIst)} · MAU (30d): ${fmtNum(c.mauLast30d)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Avg Storage / User (DB + S3)</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtBytesOrNa((c.perUserDbBytes || 0) + (c.perUserTigrisBytes || 0))}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">DB ${fmtBytesOrNa(c.perUserDbBytes)} · S3 ${fmtBytesOrNa(c.perUserTigrisBytes)}</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">30d Avg Daily Upload Rate</div>
          <div class="font-mono text-xl font-semibold text-slate-900 dark:text-white mt-1 tabular-nums">${fmtBytesOrNa(c.avgDailyUploadBytes30d)}/d</div>
          <div class="text-[11px] text-slate-500 mt-1">${fmtNum(c.totalContents)} active publications</div>
        </div>
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4">
          <div class="text-xs text-slate-500">Forecast Readiness</div>
          <div class="mt-1.5">${statusIndicator(data.projectionStatus || 'Data Insufficient')}</div>
          <div class="text-[11px] text-slate-500 mt-1 tabular-nums">${data.hoursCollected ?? 0}h / 24h baseline collected</div>
        </div>
      </div>

      <div class="p-4 rounded-xl border ${isSufficient ? 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0B1120]' : 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/25'} text-xs text-slate-700 dark:text-slate-200">
        <div class="font-semibold">${isSufficient ? 'Estimated Linear Capacity Forecast' : 'Data Insufficient for Long-Horizon Extrapolation'}</div>
        <p class="mt-1 leading-relaxed">${esc(data.projectionNote || '')}</p>
      </div>

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <table class="w-full min-w-[600px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Horizon</th>
              <th class="px-4 py-2.5 text-right">Projected PostgreSQL Size</th>
              <th class="px-4 py-2.5 text-right">Projected Tigris Tracked Size</th>
              <th class="px-4 py-2.5 text-right">Basis</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${horizons
              .map(
                (h) => `
              <tr>
                <td class="px-4 py-2.5 font-semibold text-slate-900 dark:text-white">${esc(h.label)}</td>
                <td class="px-4 py-2.5 text-right font-mono tabular-nums">${h.projectedDbBytes !== null ? fmtBytesOrNa(h.projectedDbBytes) : 'Data Insufficient (<24h)'}</td>
                <td class="px-4 py-2.5 text-right font-mono tabular-nums">${h.projectedTigrisBytes !== null ? fmtBytesOrNa(h.projectedTigrisBytes) : 'Data Insufficient (<24h)'}</td>
                <td class="px-4 py-2.5 text-right">${sourceTag(isSufficient ? 'Estimated' : 'Not Available')}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderAlertsSection(data) {
  const events = data.events || [];
  const rules = data.rules || [];
  const counts = data.counts || { open: 0, acknowledged: 0, resolved: 0 };

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <div class="flex flex-wrap items-center justify-between gap-2 bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 text-xs">
        <div class="flex flex-wrap gap-1.5">
          ${[
            { id: 'all', label: `All (${counts.open + counts.acknowledged + counts.resolved})` },
            { id: 'open', label: `Open (${counts.open})` },
            { id: 'acknowledged', label: `Acknowledged (${counts.acknowledged})` },
            { id: 'resolved', label: `Resolved (${counts.resolved})` },
          ]
            .map(
              (f) => `
            <button type="button" data-mon-alert-filter="${f.id}" class="mon-alert-filter-btn px-3 py-1.5 rounded-lg font-semibold ${
                state.alertStatus === f.id
                  ? 'bg-[#0F2547] text-white dark:bg-sky-500 dark:text-slate-950'
                  : 'bg-slate-100 dark:bg-[#0B1120] text-slate-600 dark:text-slate-300'
              }">${esc(f.label)}</button>
          `
            )
            .join('')}
        </div>
        <span class="text-slate-500">In-console alerts only · Zero automated emails/SMS</span>
      </div>

      <!-- Alert Events -->
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Environment Alert Events</h3>
        </div>
        <table class="w-full min-w-[780px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Severity &amp; Status</th>
              <th class="px-4 py-2.5">Rule &amp; Summary</th>
              <th class="px-4 py-2.5 text-right">Value / Threshold</th>
              <th class="px-4 py-2.5">Created</th>
              <th class="px-4 py-2.5 text-right">Actions</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              events.length
                ? events
                    .map(
                      (ev) => `
                  <tr>
                    <td class="px-4 py-3 whitespace-nowrap">
                      <div>${statusIndicator(ev.severity)}</div>
                      <div class="text-[11px] text-slate-500 capitalize">${esc(ev.status)}</div>
                    </td>
                    <td class="px-4 py-3">
                      <div class="font-semibold text-slate-900 dark:text-white">${esc(ev.title)}</div>
                      <div class="text-slate-600 dark:text-slate-300">${esc(ev.message)}</div>
                    </td>
                    <td class="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">${ev.metricValue ?? '—'} / ${ev.thresholdValue ?? '—'}</td>
                    <td class="px-4 py-3 font-mono text-slate-500 whitespace-nowrap">${esc(fmtDateTimeShort(ev.createdAt))}</td>
                    <td class="px-4 py-3 text-right whitespace-nowrap space-x-2">
                      ${
                        ev.status === 'open'
                          ? `<button type="button" data-mon-ack="${ev.id}" class="mon-alert-ack px-2.5 py-1 rounded border border-slate-300 dark:border-slate-700 font-semibold hover:bg-slate-100 dark:hover:bg-slate-800">Acknowledge</button>`
                          : ''
                      }
                      ${
                        ev.status !== 'resolved'
                          ? `<button type="button" data-mon-res="${ev.id}" class="mon-alert-res px-2.5 py-1 rounded bg-emerald-700 text-white font-semibold hover:bg-emerald-800">Resolve</button>`
                          : `<span class="text-slate-400">Resolved</span>`
                      }
                    </td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="5" class="px-4 py-8 text-center text-slate-500">No alert events in this filter for ${esc(data.environment?.label || 'this environment')}.</td></tr>`
            }
          </tbody>
        </table>
      </div>

      <!-- Configurable Alert Rules -->
      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Threshold Rules (${esc(data.environment?.label || '')})</h3>
        </div>
        <table class="w-full min-w-[760px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Rule</th>
              <th class="px-4 py-2.5">Warning</th>
              <th class="px-4 py-2.5">Critical</th>
              <th class="px-4 py-2.5">Enabled</th>
              <th class="px-4 py-2.5 text-right">Update</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              rules.length
                ? rules
                    .map(
                      (r) => `
                  <tr data-rule-row="${esc(r.ruleKey)}">
                    <td class="px-4 py-3">
                      <div class="font-semibold text-slate-900 dark:text-white">${esc(r.title)}</div>
                      <div class="font-mono text-[11px] text-slate-500">${esc(r.service)} · ${esc(r.ruleKey)} (${esc(r.unit)})</div>
                    </td>
                    <td class="px-4 py-3"><input type="number" step="0.1" min="0" data-rule-warn="${esc(r.ruleKey)}" value="${r.warningThreshold}" class="w-24 px-2 py-1 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" /></td>
                    <td class="px-4 py-3"><input type="number" step="0.1" min="0" data-rule-crit="${esc(r.ruleKey)}" value="${r.criticalThreshold}" class="w-24 px-2 py-1 text-xs font-mono rounded border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" /></td>
                    <td class="px-4 py-3"><input type="checkbox" data-rule-enabled="${esc(r.ruleKey)}" ${r.enabled ? 'checked' : ''} class="h-4 w-4 rounded" /></td>
                    <td class="px-4 py-3 text-right"><button type="button" data-save-rule="${esc(r.ruleKey)}" class="mon-save-rule px-3 py-1.5 rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 font-semibold">Save</button></td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="5" class="px-4 py-8 text-center text-slate-500">Rules are paused until MONITORING_ENV is configured.</td></tr>`
            }
          </tbody>
        </table>
      </div>
    </div>
  `;
}

function renderLogsSection(data) {
  const logs = data.logs || [];
  const services = data.services || [];
  const categories = data.categories || [];
  const p = data.pagination || { page: 1, totalPages: 1, totalItems: 0 };

  return `
    <div class="space-y-5">
      ${renderEnvWarningBanner(data)}

      <form id="mon-logs-filter-form" class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-3.5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 text-xs">
        <select name="severity" class="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
          <option value="all" ${state.logSeverity === 'all' ? 'selected' : ''}>All Severities</option>
          <option value="info" ${state.logSeverity === 'info' ? 'selected' : ''}>Info</option>
          <option value="warn" ${state.logSeverity === 'warn' ? 'selected' : ''}>Warn</option>
          <option value="error" ${state.logSeverity === 'error' ? 'selected' : ''}>Error</option>
          <option value="critical" ${state.logSeverity === 'critical' ? 'selected' : ''}>Critical</option>
        </select>
        <select name="service" class="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
          <option value="all">All Services</option>
          ${services.map((s) => `<option value="${esc(s)}" ${state.logService === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>
        <select name="category" class="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
          <option value="all">All Categories</option>
          ${categories.map((c) => `<option value="${esc(c)}" ${state.logCategory === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}
        </select>
        <input name="from" type="date" value="${esc(state.logFrom)}" class="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
        <input name="q" type="search" value="${esc(state.logQ)}" placeholder="Search message or code..." class="px-2.5 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]" />
        <button type="submit" class="px-3.5 py-2 rounded-lg bg-[#0F2547] dark:bg-sky-500 text-white dark:text-slate-950 font-semibold">Filter Logs</button>
      </form>

      <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto touch-scroll-x">
        <div class="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
          <h3 class="text-sm font-semibold text-slate-900 dark:text-white">Allowlisted Diagnostic Logs</h3>
          <span class="text-slate-500">${esc(data.source || '')}</span>
        </div>
        <table class="w-full min-w-[780px] text-left text-xs">
          <thead class="text-[11px] uppercase tracking-wider text-slate-500 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B1120]/60">
            <tr>
              <th class="px-4 py-2.5">Time</th>
              <th class="px-4 py-2.5">Severity</th>
              <th class="px-4 py-2.5">Service / Category</th>
              <th class="px-4 py-2.5">Message</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100 dark:divide-slate-800">
            ${
              logs.length
                ? logs
                    .map(
                      (l) => `
                  <tr class="hover:bg-slate-50/70 dark:hover:bg-slate-900/35">
                    <td class="px-4 py-2.5 font-mono text-slate-500 whitespace-nowrap">${esc(fmtDateTimeShort(l.createdAt))}</td>
                    <td class="px-4 py-2.5 whitespace-nowrap">${statusIndicator(l.severity)}</td>
                    <td class="px-4 py-2.5 whitespace-nowrap font-mono">${esc(l.service)} · ${esc(l.category)}</td>
                    <td class="px-4 py-2.5 text-slate-800 dark:text-slate-200">
                      <div>${esc(l.message)}</div>
                      ${l.metaJson ? `<div class="font-mono text-[11px] text-slate-400 mt-0.5">${esc(JSON.stringify(l.metaJson))}</div>` : ''}
                    </td>
                  </tr>
                `
                    )
                    .join('')
                : `<tr><td colspan="4" class="px-4 py-8 text-center text-slate-500">No diagnostic log entries match this filter.</td></tr>`
            }
          </tbody>
        </table>
      </div>

      <div class="flex items-center justify-between text-xs text-slate-500">
        <span class="tabular-nums">Page ${p.page} of ${p.totalPages} (${fmtNum(p.totalItems)} entries)</span>
        <div class="flex items-center gap-2">
          <button type="button" data-mon-log-page="${Math.max(1, p.page - 1)}" ${p.page <= 1 ? 'disabled' : ''} class="mon-log-page-btn px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-40">Previous</button>
          <button type="button" data-mon-log-page="${Math.min(p.totalPages, p.page + 1)}" ${p.page >= p.totalPages ? 'disabled' : ''} class="mon-log-page-btn px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 disabled:opacity-40">Next</button>
        </div>
      </div>
    </div>
  `;
}

async function fetchActiveSectionData() {
  const r = encodeURIComponent(state.range);
  switch (state.section) {
    case 'overview':
      return apiFetch(`/api/admin/monitoring/overview?range=${r}`, { noCache: true });
    case 'resources':
      return apiFetch(`/api/admin/monitoring/resources?range=${r}`, { noCache: true });
    case 'users': {
      const qs = new URLSearchParams({
        range: state.range,
        search: state.userSearch,
        status: state.userStatus,
        sort: state.userSort,
        dir: state.userDir,
        page: String(state.userPage),
        pageSize: '20',
      });
      return apiFetch(`/api/admin/monitoring/users?${qs.toString()}`, { noCache: true });
    }
    case 'performance':
      return apiFetch(`/api/admin/monitoring/performance?range=${r}`, { noCache: true });
    case 'database':
      return apiFetch('/api/admin/monitoring/database', { noCache: true });
    case 'storage':
      return apiFetch('/api/admin/monitoring/storage', { noCache: true });
    case 'network':
      return apiFetch(`/api/admin/monitoring/network?range=${r}`, { noCache: true });
    case 'services':
      return apiFetch('/api/admin/monitoring/services', { noCache: true });
    case 'capacity':
      return apiFetch('/api/admin/monitoring/capacity', { noCache: true });
    case 'alerts':
      return apiFetch(`/api/admin/monitoring/alerts?status=${encodeURIComponent(state.alertStatus)}`, {
        noCache: true,
      });
    case 'logs': {
      const qs = new URLSearchParams({
        severity: state.logSeverity,
        service: state.logService,
        category: state.logCategory,
        q: state.logQ,
        from: state.logFrom,
        to: state.logTo,
        page: String(state.logPage),
        pageSize: '30',
      });
      return apiFetch(`/api/admin/monitoring/logs?${qs.toString()}`, { noCache: true });
    }
    default:
      return apiFetch(`/api/admin/monitoring/overview?range=${r}`, { noCache: true });
  }
}

function renderActiveSectionBody(data) {
  switch (state.section) {
    case 'overview':
      return renderOverviewSection(data);
    case 'resources':
      return renderResourcesSection(data);
    case 'users':
      return renderUsersSection(data);
    case 'performance':
      return renderPerformanceSection(data);
    case 'database':
      return renderDatabaseSection(data);
    case 'storage':
      return renderStorageSection(data);
    case 'network':
      return renderNetworkSection(data);
    case 'services':
      return renderServicesSection(data);
    case 'capacity':
      return renderCapacitySection(data);
    case 'alerts':
      return renderAlertsSection(data);
    case 'logs':
      return renderLogsSection(data);
    default:
      return renderOverviewSection(data);
  }
}

export async function renderMonitoringShell(subParam = null) {
  if (subParam && SECTIONS.some((s) => s.id === subParam)) {
    state.section = subParam;
  }
  const initialData = await fetchActiveSectionData();
  const env = initialData.environment || { label: 'AI Studio Preview', valid: true };
  const envTone = !env.valid
    ? 'bg-red-100 text-red-800 dark:bg-red-950/50 dark:text-red-300 border-red-300 dark:border-red-800'
    : env.environment === 'production'
    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
    : 'bg-sky-100 text-sky-900 dark:bg-sky-950/50 dark:text-sky-300 border-sky-300 dark:border-sky-800';

  return {
    initialData,
    html: `
      <div class="space-y-4">
        <!-- Monitoring Header & Environment Banner -->
        <div class="bg-white dark:bg-[#111A2E] border border-slate-200 dark:border-slate-800 rounded-xl p-4 sm:p-5 space-y-4">
          <div class="flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2.5">
                <h1 class="font-display text-xl sm:text-2xl font-semibold text-slate-900 dark:text-white tracking-tight">Server &amp; Infrastructure Monitoring</h1>
                <span class="px-2.5 py-0.5 text-xs font-mono font-semibold rounded-md border ${envTone}">${esc(env.label)}</span>
              </div>
              <div id="mon-meta-line" class="text-xs text-slate-500 dark:text-slate-400">
                Collection started: <span class="font-mono">${esc(formatDate(initialData.collectionStartedAt))}</span> · Last updated: <span class="font-mono" id="mon-last-updated">${esc(fmtDateTimeShort(initialData.lastUpdatedAt))}</span>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <div class="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-[#0B1120]">
                ${RANGES.map(
                  (r) => `
                  <button type="button" data-mon-range="${r.id}" class="mon-range-btn px-2.5 py-1 text-xs font-semibold rounded-md whitespace-nowrap ${
                    state.range === r.id
                      ? 'bg-white dark:bg-[#111A2E] text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400'
                  }">${esc(r.label)}</button>
                `
                ).join('')}
              </div>

              <select id="mon-auto-refresh" class="px-2.5 py-2 text-xs rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-[#0B1120]">
                ${REFRESH_OPTIONS.map(
                  (o) => `<option value="${o.ms}" ${state.refreshMs === o.ms ? 'selected' : ''}>${esc(o.label)}</option>`
                ).join('')}
              </select>

              <button type="button" id="mon-refresh-now" class="px-3.5 py-2 text-xs font-semibold rounded-lg bg-[#0F2547] hover:bg-[#1B3B6F] dark:bg-sky-500 dark:hover:bg-sky-400 text-white dark:text-slate-950 whitespace-nowrap">
                Refresh
              </button>
            </div>
          </div>

          <!-- 11-Section Monitoring Sub-Navigation -->
          <div class="flex gap-1.5 overflow-x-auto no-scrollbar touch-scroll-x pt-1 border-t border-slate-100 dark:border-slate-800">
            ${SECTIONS.map(
              (s) => `
              <button type="button" data-mon-sec="${s.id}" class="mon-sec-btn px-3 py-2 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 transition-colors ${
                state.section === s.id
                  ? 'bg-[#0F2547] text-white dark:bg-sky-500 dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }">${esc(s.label)}</button>
            `
            ).join('')}
          </div>
        </div>

        <!-- In-Place Updatable Monitoring Workspace -->
        <div id="mon-section-body">
          ${renderActiveSectionBody(initialData)}
        </div>
      </div>
    `,
  };
}

export function wireMonitoringHandlers(container) {
  stopMonitoringAutoRefresh();

  const reloadInPlace = async (showSpinner = false) => {
    const bodyEl = document.getElementById('mon-section-body');
    if (!bodyEl || !bodyEl.isConnected) {
      stopMonitoringAutoRefresh();
      return;
    }
    if (showSpinner) {
      bodyEl.innerHTML = `<div class="py-12 text-center text-xs font-mono text-slate-500">Refreshing ${esc(state.section)} telemetry...</div>`;
    }
    try {
      const data = await fetchActiveSectionData();
      if (!bodyEl.isConnected) return;
      bodyEl.innerHTML = renderActiveSectionBody(data);
      const tsEl = document.getElementById('mon-last-updated');
      if (tsEl) tsEl.textContent = fmtDateTimeShort(data.lastUpdatedAt);
      wireSectionSpecificControls();
    } catch (err) {
      if (bodyEl.isConnected) {
        showToast(err.message || 'Unable to refresh monitoring telemetry.', 'error');
      }
    }
  };

  const wireSectionSpecificControls = () => {
    // Users search / filter / pagination
    document.getElementById('mon-user-search-btn')?.addEventListener('click', () => {
      state.userSearch = document.getElementById('mon-user-search')?.value || '';
      state.userStatus = document.getElementById('mon-user-status')?.value || 'all';
      state.userSort = document.getElementById('mon-user-sort')?.value || 'status';
      state.userPage = 1;
      reloadInPlace(true);
    });
    document.getElementById('mon-user-search')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('mon-user-search-btn')?.click();
      }
    });
    document.getElementById('mon-user-status')?.addEventListener('change', () => {
      state.userStatus = document.getElementById('mon-user-status')?.value || 'all';
      state.userPage = 1;
      reloadInPlace(true);
    });
    document.getElementById('mon-user-sort')?.addEventListener('change', () => {
      state.userSort = document.getElementById('mon-user-sort')?.value || 'status';
      state.userPage = 1;
      reloadInPlace(true);
    });
    container.querySelectorAll('.mon-user-page-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.userPage = Number(btn.dataset.monUserPage || 1);
        reloadInPlace(true);
      });
    });

    // Alerts filters & actions
    container.querySelectorAll('.mon-alert-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.alertStatus = btn.dataset.monAlertFilter || 'all';
        reloadInPlace(true);
      });
    });
    container.querySelectorAll('.mon-alert-ack').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/admin/monitoring/alerts/${btn.dataset.monAck}/acknowledge`, {
            method: 'POST',
          });
          showToast('Alert acknowledged.', 'success');
          reloadInPlace(false);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
    container.querySelectorAll('.mon-alert-res').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await apiFetch(`/api/admin/monitoring/alerts/${btn.dataset.monRes}/resolve`, {
            method: 'POST',
          });
          showToast('Alert resolved.', 'success');
          reloadInPlace(false);
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
    container.querySelectorAll('.mon-save-rule').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.saveRule;
        const warnInput = container.querySelector(`[data-rule-warn="${key}"]`);
        const critInput = container.querySelector(`[data-rule-crit="${key}"]`);
        const enInput = container.querySelector(`[data-rule-enabled="${key}"]`);
        try {
          await apiFetch(`/api/admin/monitoring/alerts/rules/${encodeURIComponent(key)}`, {
            method: 'PATCH',
            body: {
              warningThreshold: Number(warnInput?.value),
              criticalThreshold: Number(critInput?.value),
              enabled: Boolean(enInput?.checked),
            },
          });
          showToast('Alert threshold saved.', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });

    // Logs filter & pagination
    document.getElementById('mon-logs-filter-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      state.logSeverity = String(fd.get('severity') || 'all');
      state.logService = String(fd.get('service') || 'all');
      state.logCategory = String(fd.get('category') || 'all');
      state.logFrom = String(fd.get('from') || '');
      state.logQ = String(fd.get('q') || '');
      state.logPage = 1;
      reloadInPlace(true);
    });
    container.querySelectorAll('.mon-log-page-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.logPage = Number(btn.dataset.monLogPage || 1);
        reloadInPlace(true);
      });
    });
  };

  // Top Sub-Section buttons
  container.querySelectorAll('.mon-sec-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.section = btn.dataset.monSec || 'overview';
      container.querySelectorAll('.mon-sec-btn').forEach((b) => {
        const active = b.dataset.monSec === state.section;
        b.className = `mon-sec-btn px-3 py-2 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 transition-colors ${
          active
            ? 'bg-[#0F2547] text-white dark:bg-sky-500 dark:text-slate-950'
            : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
        }`;
      });
      reloadInPlace(true);
    });
  });

  // Time Range buttons
  container.querySelectorAll('.mon-range-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.range = btn.dataset.monRange || '24h';
      container.querySelectorAll('.mon-range-btn').forEach((b) => {
        const active = b.dataset.monRange === state.range;
        b.className = `mon-range-btn px-2.5 py-1 text-xs font-semibold rounded-md whitespace-nowrap ${
          active
            ? 'bg-white dark:bg-[#111A2E] text-slate-900 dark:text-white shadow-sm'
            : 'text-slate-600 dark:text-slate-400'
        }`;
      });
      reloadInPlace(true);
    });
  });

  // Manual refresh button
  document.getElementById('mon-refresh-now')?.addEventListener('click', () => {
    reloadInPlace(false);
  });

  // Configurable Auto-Refresh interval
  const applyTimer = () => {
    stopMonitoringAutoRefresh();
    if (state.refreshMs > 0) {
      refreshTimerId = setInterval(() => {
        reloadInPlace(false);
      }, state.refreshMs);
    }
  };
  document.getElementById('mon-auto-refresh')?.addEventListener('change', (e) => {
    state.refreshMs = Number(e.target.value || 0);
    applyTimer();
  });
  applyTimer();
  wireSectionSpecificControls();
}
