/**
 * Prometheus Text Exposition Format (0.0.4) encoder for `/api/health/metrics`.
 *
 * Pure formatter with zero Node-only imports so it runs identically on both
 * Node.js and Cloudflare Workers (`workerd`).
 *
 * @module lib/health/prometheus-metrics
 */

import type { NextRequest } from "next/server";
import type { SystemMetrics } from "@/types/health";

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const MS_PER_SECOND = 1_000;
const MICROSECONDS_PER_SECOND = 1_000_000;
const PROMETHEUS_MEDIA_TYPES = new Set(["text/plain", "application/openmetrics-text"]);
const QVALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

function parseQualityFactor(parameters: string[]): number | null {
  for (const parameter of parameters) {
    if (!parameter.startsWith("q=")) continue;
    const rawValue = parameter.slice(2);
    if (!QVALUE_PATTERN.test(rawValue)) return null;
    const quality = Number(rawValue);
    if (!Number.isFinite(quality) || quality < 0 || quality > 1) return null;
    return quality;
  }
  return 1;
}

/**
 * Returns true when the caller requests Prometheus exposition text via
 * `?format=prometheus` or an `Accept` header preferring `text/plain` or
 * `application/openmetrics-text` over `application/json` and wildcard ranges.
 * Ties default to JSON.
 */
export function wantsPrometheusFormat(request: NextRequest): boolean {
  const searchParams = request.nextUrl?.searchParams ?? new URL(request.url).searchParams;
  const formatParam = searchParams.get("format")?.trim().toLowerCase();
  if (formatParam === "prometheus") return true;

  const acceptHeader = request.headers.get("accept");
  if (!acceptHeader) return false;

  let maxPrometheusQ = 0;
  let maxJsonQ = 0;
  let maxWildcardQ = 0;

  for (const mediaRange of acceptHeader.split(",")) {
    const parts = mediaRange.split(";").map((part) => part.trim().toLowerCase());
    const mediaType = parts[0] ?? "";
    if (!mediaType) continue;

    const quality = parseQualityFactor(parts.slice(1));
    if (quality === null || quality <= 0) continue;

    if (PROMETHEUS_MEDIA_TYPES.has(mediaType)) {
      maxPrometheusQ = Math.max(maxPrometheusQ, quality);
    } else if (mediaType === "application/json") {
      maxJsonQ = Math.max(maxJsonQ, quality);
    } else if (mediaType === "*/*" || mediaType === "application/*") {
      maxWildcardQ = Math.max(maxWildcardQ, quality);
    }
  }

  const effectiveJsonQ = Math.max(maxJsonQ, maxWildcardQ);
  return maxPrometheusQ > 0 && maxPrometheusQ > effectiveJsonQ;
}

function escapeLabelValue(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("\n", "\\n").replaceAll('"', '\\"');
}

function pushGauge(lines: string[], name: string, help: string, value: string | number): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} gauge`);
  lines.push(`${name} ${value}`);
}

function pushCounter(lines: string[], name: string, help: string, value: number): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} counter`);
  lines.push(`${name} ${value}`);
}

/** Format runtime system metrics as Prometheus text exposition format 0.0.4. */
export function formatSystemMetricsPrometheus(metrics: SystemMetrics): string {
  const runtimeLabel = escapeLabelValue(metrics.runtime);
  const lines: string[] = [
    "# HELP williamcallahan_health_up 1 when runtime metrics collection succeeded.",
    "# TYPE williamcallahan_health_up gauge",
    "williamcallahan_health_up 1",
    "# HELP williamcallahan_runtime_info Active server runtime identifier.",
    "# TYPE williamcallahan_runtime_info gauge",
    `williamcallahan_runtime_info{runtime="${runtimeLabel}"} 1`,
  ];

  pushGauge(
    lines,
    "williamcallahan_metrics_timestamp_seconds",
    "Sample wall-clock timestamp in seconds since the Unix epoch.",
    metrics.ts / MS_PER_SECOND,
  );

  if (metrics.runtime === "nodejs") {
    const userCpuSeconds = metrics.cpuUsage.user / MICROSECONDS_PER_SECOND;
    const systemCpuSeconds = metrics.cpuUsage.system / MICROSECONDS_PER_SECOND;

    pushGauge(
      lines,
      "process_resident_memory_bytes",
      "Resident memory size in bytes.",
      metrics.memory.rss,
    );
    pushGauge(
      lines,
      "nodejs_heap_size_total_bytes",
      "Total V8 heap size in bytes.",
      metrics.memory.heapTotal,
    );
    pushGauge(
      lines,
      "nodejs_heap_size_used_bytes",
      "Used V8 heap size in bytes.",
      metrics.memory.heapUsed,
    );
    pushGauge(
      lines,
      "nodejs_external_memory_bytes",
      "Memory used by C++ objects bound to JavaScript in bytes.",
      metrics.memory.external,
    );
    pushGauge(
      lines,
      "williamcallahan_array_buffers_bytes",
      "Memory allocated for ArrayBuffers and SharedArrayBuffers in bytes.",
      metrics.memory.arrayBuffers,
    );
    pushGauge(
      lines,
      "process_uptime_seconds",
      "Node.js process uptime in seconds.",
      metrics.uptimeSeconds,
    );
    pushCounter(
      lines,
      "process_cpu_user_seconds_total",
      "Total user CPU time spent in seconds.",
      userCpuSeconds,
    );
    pushCounter(
      lines,
      "process_cpu_system_seconds_total",
      "Total system CPU time spent in seconds.",
      systemCpuSeconds,
    );
    pushCounter(
      lines,
      "process_cpu_seconds_total",
      "Total user and system CPU time spent in seconds.",
      userCpuSeconds + systemCpuSeconds,
    );
  }

  return `${lines.join("\n")}\n`;
}

/** Format an unavailable metrics response as Prometheus text exposition format 0.0.4. */
export function formatUnavailableMetricsPrometheus(): string {
  return [
    "# HELP williamcallahan_health_up 1 when runtime metrics collection succeeded.",
    "# TYPE williamcallahan_health_up gauge",
    "williamcallahan_health_up 0",
    "",
  ].join("\n");
}
