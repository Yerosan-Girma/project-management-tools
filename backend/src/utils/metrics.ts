interface RouteStats {
  count: number;
  errors: number;
  slowCount: number;
  totalMs: number;
  maxMs: number;
  totalDbMs: number;
  totalDbQueries: number;
  samples: number[];
}

const MAX_SAMPLES = 200;
const MAX_ROUTES = 100;
const routeMetrics = new Map<string, RouteStats>();
const startedAt = new Date().toISOString();

function normalizeRouteKey(method: string, path: string): string {
  const normalizedPath = path
    .split('?')[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id');
  return `${method.toUpperCase()} ${normalizedPath}`;
}

export function recordRequestMetrics(params: {
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
  dbDurationMs: number;
  dbQueryCount: number;
  slowThresholdMs: number;
}): void {
  const key = normalizeRouteKey(params.method, params.path);
  let stats = routeMetrics.get(key);
  if (!stats) {
    if (routeMetrics.size >= MAX_ROUTES) {
      const oldestKey = routeMetrics.keys().next().value;
      if (oldestKey) routeMetrics.delete(oldestKey);
    }
    stats = {
      count: 0,
      errors: 0,
      slowCount: 0,
      totalMs: 0,
      maxMs: 0,
      totalDbMs: 0,
      totalDbQueries: 0,
      samples: [],
    };
    routeMetrics.set(key, stats);
  }

  stats.count += 1;
  if (params.statusCode >= 500) stats.errors += 1;
  if (params.durationMs >= params.slowThresholdMs) stats.slowCount += 1;
  stats.totalMs += params.durationMs;
  if (params.durationMs > stats.maxMs) stats.maxMs = params.durationMs;
  stats.totalDbMs += params.dbDurationMs;
  stats.totalDbQueries += params.dbQueryCount;

  if (stats.samples.length >= MAX_SAMPLES) {
    stats.samples.shift();
  }
  stats.samples.push(params.durationMs);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 10) / 10;
}

export function getMetricsSnapshot() {
  const routes = Array.from(routeMetrics.entries())
    .map(([route, s]) => {
      const sorted = [...s.samples].sort((a, b) => a - b);
      return {
        route,
        count: s.count,
        errors: s.errors,
        slowCount: s.slowCount,
        avgMs: Math.round((s.totalMs / s.count) * 10) / 10,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        maxMs: Math.round(s.maxMs * 10) / 10,
        avgDbMs: Math.round((s.totalDbMs / s.count) * 10) / 10,
        avgDbQueries: Math.round((s.totalDbQueries / s.count) * 10) / 10,
      };
    })
    .sort((a, b) => b.p95Ms - a.p95Ms);

  return {
    startedAt,
    uptimeSeconds: Math.round(process.uptime()),
    memoryRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
    routes,
  };
}
