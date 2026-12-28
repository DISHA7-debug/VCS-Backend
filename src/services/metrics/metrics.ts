import type { NextFunction, Request, Response } from "express";
import { isDatabaseReady } from "../../db/connection";
import { isRedisReady } from "../cache/redis";

const DURATION_BUCKETS_MS = [10, 25, 50, 100, 250, 500, 1000, 2500] as const;

interface RouteMetricBucket {
  count: number;
  sumMs: number;
  leCounts: number[];
}

const requestCounts = new Map<string, number>();
const errorCounts = new Map<string, number>();
const durationByGroup = new Map<string, RouteMetricBucket>();

function normalizeRouteGroup(path: string): string {
  if (path === "/healthz" || path === "/readyz" || path === "/metrics" || path === "/docs") {
    return path;
  }
  if (!path.startsWith("/api/v1/")) {
    return "other";
  }
  const parts = path.split("/");
  // /api/v1/<resource>
  return `/api/v1/${parts[3] || "root"}`;
}

function getOrCreateDurationBucket(group: string): RouteMetricBucket {
  let bucket = durationByGroup.get(group);
  if (!bucket) {
    bucket = {
      count: 0,
      sumMs: 0,
      leCounts: new Array<number>(DURATION_BUCKETS_MS.length).fill(0),
    };
    durationByGroup.set(group, bucket);
  }
  return bucket;
}

export function recordHttpMetric(params: {
  method: string;
  path: string;
  statusCode: number;
  durationMs: number;
}): void {
  const method = params.method.toUpperCase();
  const statusClass = `${Math.floor(params.statusCode / 100)}xx`;
  const group = normalizeRouteGroup(params.path);
  const reqKey = `${method}|${group}|${statusClass}`;

  requestCounts.set(reqKey, (requestCounts.get(reqKey) ?? 0) + 1);
  if (params.statusCode >= 500) {
    errorCounts.set(reqKey, (errorCounts.get(reqKey) ?? 0) + 1);
  }

  const bucket = getOrCreateDurationBucket(group);
  bucket.count += 1;
  bucket.sumMs += params.durationMs;
  for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
    if (params.durationMs <= DURATION_BUCKETS_MS[i]!) {
      bucket.leCounts[i] = (bucket.leCounts[i] ?? 0) + 1;
    }
  }
}

export function metricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  res.on("finish", () => {
    const elapsedNs = Number(process.hrtime.bigint() - startedAt);
    const durationMs = elapsedNs / 1_000_000;
    recordHttpMetric({
      method: req.method,
      path: req.path || "/",
      statusCode: res.statusCode,
      durationMs,
    });
  });
  next();
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function renderPrometheusMetrics(): string {
  const lines: string[] = [];
  const mem = process.memoryUsage();

  lines.push("# HELP process_uptime_seconds Process uptime in seconds");
  lines.push("# TYPE process_uptime_seconds gauge");
  lines.push(`process_uptime_seconds ${process.uptime().toFixed(2)}`);

  lines.push("# HELP process_resident_memory_bytes Resident set size in bytes");
  lines.push("# TYPE process_resident_memory_bytes gauge");
  lines.push(`process_resident_memory_bytes ${mem.rss}`);

  lines.push("# HELP nodejs_heap_used_bytes Node.js heap used bytes");
  lines.push("# TYPE nodejs_heap_used_bytes gauge");
  lines.push(`nodejs_heap_used_bytes ${mem.heapUsed}`);

  lines.push("# HELP reposphere_mongodb_connected Whether MongoDB connection is ready (1 or 0)");
  lines.push("# TYPE reposphere_mongodb_connected gauge");
  lines.push(`reposphere_mongodb_connected ${isDatabaseReady() ? 1 : 0}`);

  lines.push("# HELP reposphere_redis_connected Whether Redis client is connected (1 or 0)");
  lines.push("# TYPE reposphere_redis_connected gauge");
  lines.push(`reposphere_redis_connected ${isRedisReady() ? 1 : 0}`);

  lines.push("# HELP http_requests_total Total HTTP requests handled");
  lines.push("# TYPE http_requests_total counter");
  for (const [key, count] of requestCounts.entries()) {
    const [method, route, statusClass] = key.split("|");
    lines.push(
      `http_requests_total{method="${escapeLabel(method!)}",route="${escapeLabel(route!)}",status_class="${escapeLabel(statusClass!)}"} ${count}`
    );
  }

  lines.push("# HELP http_server_errors_total Total HTTP 5xx responses");
  lines.push("# TYPE http_server_errors_total counter");
  for (const [key, count] of errorCounts.entries()) {
    const [method, route, statusClass] = key.split("|");
    lines.push(
      `http_server_errors_total{method="${escapeLabel(method!)}",route="${escapeLabel(route!)}",status_class="${escapeLabel(statusClass!)}"} ${count}`
    );
  }

  lines.push("# HELP http_request_duration_ms HTTP request latency distribution in milliseconds");
  lines.push("# TYPE http_request_duration_ms histogram");
  for (const [route, bucket] of durationByGroup.entries()) {
    for (let i = 0; i < DURATION_BUCKETS_MS.length; i += 1) {
      lines.push(
        `http_request_duration_ms_bucket{route="${escapeLabel(route)}",le="${DURATION_BUCKETS_MS[i]}"} ${bucket.leCounts[i]}`
      );
    }
    lines.push(
      `http_request_duration_ms_bucket{route="${escapeLabel(route)}",le="+Inf"} ${bucket.count}`
    );
    lines.push(
      `http_request_duration_ms_sum{route="${escapeLabel(route)}"} ${bucket.sumMs.toFixed(2)}`
    );
    lines.push(`http_request_duration_ms_count{route="${escapeLabel(route)}"} ${bucket.count}`);
  }

  return `${lines.join("\n")}\n`;
}

export function resetMetricsForTests(): void {
  requestCounts.clear();
  errorCounts.clear();
  durationByGroup.clear();
}
