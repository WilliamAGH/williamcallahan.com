/**
 * Lightweight, opt-in, non-blocking OTLP/HTTP JSON exporter for traces and logs.
 *
 * Node-only module registered from `src/instrumentation-node.ts` only outside
 * `phase-production-build` and Cloudflare Workers. Uses native `fetch` with
 * bounded ring-like arrays, `.unref()` flush timers, and `Symbol.for` singleton
 * coordination so bundled Next.js chunks share one exporter without adding any
 * OpenTelemetry SDK auto-detectors that could trigger `next-prerender-crypto`.
 *
 * @module lib/observability/otlp-exporter.server
 */

import { z } from "zod/v4";
import { registerSpanSink } from "@/lib/observability/trace-context";
import { resolveSentryEnvironment } from "@/lib/sentry/resolve-environment";
import { registerShutdownCleanup } from "@/lib/server/shutdown-cleanup";
import { registerLogSink } from "@/lib/utils/logger";
import type { EmittedLogLevel, LogSinkEvent } from "@/types/logging";
import type {
  CompletedSpan,
  ExporterStore,
  OtlpAnyValue,
  OtlpAttributeValue,
  OtlpExporterHandle,
  OtlpKeyValue,
  SpanKindValue,
  SpanStatusValue,
} from "@/types/observability";

const EXPORTER_SYMBOL = Symbol.for("williamcallahan.otlpExporter");
const DEFAULT_SERVICE_NAME = "williamcallahan-web";
const MAX_BUFFERED_ITEMS = 512;
const FLUSH_INTERVAL_MS = 5_000;
const EXPORT_TIMEOUT_MS = 3_000;
const FAILURE_LOG_INTERVAL_MS = 60_000;
const NANOS_PER_MS = 1_000_000n;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_CHAR_PATTERN = /[\r\n\0]/;

const otlpEndpointSchema = z
  .url()
  .refine((candidate) => candidate.startsWith("http://") || candidate.startsWith("https://"), {
    message: "OTLP endpoint must use http or https protocol",
  });

const SPAN_KIND_CODE: Record<SpanKindValue, number> = {
  internal: 1,
  server: 2,
};

const SPAN_STATUS_CODE: Record<SpanStatusValue, number> = {
  unset: 0,
  ok: 1,
  error: 2,
};

const SEVERITY_MAP: Record<EmittedLogLevel, { number: number; text: string }> = {
  debug: { number: 5, text: "DEBUG" },
  verbose: { number: 7, text: "DEBUG3" },
  info: { number: 9, text: "INFO" },
  warn: { number: 13, text: "WARN" },
  error: { number: 17, text: "ERROR" },
};

function parseEndpointEnv(envKey: string): string | null {
  const raw = process.env[envKey]?.trim();
  if (!raw) return null;

  const parsed = otlpEndpointSchema.safeParse(raw);
  if (!parsed.success) {
    console.warn(`[OtlpExporter] Ignoring invalid URL in ${envKey}.`);
    return null;
  }
  return parsed.data;
}

function safeDecodeHeaderValue(rawValue: string): string | null {
  try {
    return decodeURIComponent(rawValue);
  } catch {
    // Malformed percent-encoding is rejected and counted by parseOtlpHeaders without logging secret values.
    return null;
  }
}

/**
 * Parse W3C/OTel `OTEL_EXPORTER_OTLP_HEADERS` (`k1=v1,k2=v2`) with URL decoding.
 * Never logs raw header values because they may contain credentials.
 */
export function parseOtlpHeaders(rawHeaders: string | undefined): { [key: string]: string } {
  const parsedHeaders: { [key: string]: string } = {};
  if (!rawHeaders?.trim()) return parsedHeaders;

  let skippedCount = 0;
  for (const entry of rawHeaders.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex <= 0) {
      skippedCount += 1;
      continue;
    }

    const name = trimmed.slice(0, equalsIndex).trim();
    const rawValue = trimmed.slice(equalsIndex + 1).trim();
    const decoded = safeDecodeHeaderValue(rawValue);

    if (
      !HEADER_NAME_PATTERN.test(name) ||
      decoded === null ||
      decoded.length === 0 ||
      CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      skippedCount += 1;
      continue;
    }

    parsedHeaders[name] = decoded;
  }

  if (skippedCount > 0) {
    console.warn(
      `[OtlpExporter] Ignored ${skippedCount} malformed entry/entries in OTEL_EXPORTER_OTLP_HEADERS.`,
    );
  }
  return parsedHeaders;
}

function toOtlpValue(value: OtlpAttributeValue): OtlpAnyValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  return { stringValue: value };
}

function toAttributeList(attributes: { [key: string]: unknown }): OtlpKeyValue[] {
  const result: OtlpKeyValue[] = [];
  for (const [key, rawValue] of Object.entries(attributes)) {
    if (rawValue === null || rawValue === undefined) continue;
    if (
      typeof rawValue === "string" ||
      typeof rawValue === "boolean" ||
      (typeof rawValue === "number" && Number.isFinite(rawValue))
    ) {
      result.push({ key, value: toOtlpValue(rawValue) });
    } else {
      result.push({ key, value: { stringValue: String(rawValue) } });
    }
  }
  return result;
}

function msToUnixNanoString(epochMs: number): string {
  const safeMs = Number.isFinite(epochMs) && epochMs >= 0 ? epochMs : 0;
  return (BigInt(Math.round(safeMs)) * NANOS_PER_MS).toString();
}

function buildResourceAttributes(): OtlpKeyValue[] {
  const serviceName = process.env.OTEL_SERVICE_NAME?.trim() || DEFAULT_SERVICE_NAME;
  const version =
    process.env.SENTRY_RELEASE?.trim() ||
    process.env.NEXT_PUBLIC_GIT_HASH?.trim() ||
    process.env.NEXT_PUBLIC_APP_VERSION?.trim();

  const attributes: { [key: string]: string } = {
    "service.name": serviceName,
    "deployment.environment.name": resolveSentryEnvironment(),
  };
  if (version) {
    attributes["service.version"] = version;
  }
  return toAttributeList(attributes);
}

function formatTraceBatch(resourceAttributes: OtlpKeyValue[], spans: CompletedSpan[]): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: resourceAttributes },
        scopeSpans: [
          {
            scope: { name: "williamcallahan.observability" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: SPAN_KIND_CODE[span.kind],
              startTimeUnixNano: msToUnixNanoString(span.startTimeMs),
              endTimeUnixNano: msToUnixNanoString(span.endTimeMs),
              attributes: toAttributeList(span.attributes),
              status: { code: SPAN_STATUS_CODE[span.status] },
            })),
          },
        ],
      },
    ],
  });
}

function formatLogBatch(resourceAttributes: OtlpKeyValue[], entries: LogSinkEvent[]): string {
  return JSON.stringify({
    resourceLogs: [
      {
        resource: { attributes: resourceAttributes },
        scopeLogs: [
          {
            scope: { name: "williamcallahan.logger" },
            logRecords: entries.map((entry) => {
              const severity = SEVERITY_MAP[entry.level];
              const parsedEpochMs = Date.parse(entry.timestamp);
              const timestampMs = Number.isNaN(parsedEpochMs) ? 0 : parsedEpochMs;
              return {
                timeUnixNano: msToUnixNanoString(timestampMs),
                severityNumber: severity.number,
                severityText: severity.text,
                body: { stringValue: entry.body },
                attributes: toAttributeList(entry.attributes),
                ...(entry.traceId ? { traceId: entry.traceId } : {}),
                ...(entry.spanId ? { spanId: entry.spanId } : {}),
              };
            }),
          },
        ],
      },
    ],
  });
}

function enqueueBounded<T>(queue: T[], entry: T): void {
  if (queue.length >= MAX_BUFFERED_ITEMS) {
    queue.shift();
  }
  queue.push(entry);
}

/**
 * Install the opt-in OTLP/HTTP JSON exporter when either signal endpoint env var
 * is configured. Returns a handle with `enabled: false` when disabled.
 */
export function installOtlpExporter(): OtlpExporterHandle {
  const store = globalThis as ExporterStore;
  const existing = store[EXPORTER_SYMBOL];
  if (existing) return existing;

  const tracesEndpoint = parseEndpointEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
  const logsEndpoint = parseEndpointEnv("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT");
  if (!tracesEndpoint && !logsEndpoint) {
    return {
      enabled: false,
      flush: async () => undefined,
      shutdown: async () => undefined,
    };
  }

  const headers = {
    "content-type": "application/json",
    ...parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
  };
  const resourceAttributes = buildResourceAttributes();
  const spanQueue: CompletedSpan[] = [];
  const logQueue: LogSinkEvent[] = [];
  const lastFailureWarnAt: { traces: number; logs: number } = {
    traces: -FAILURE_LOG_INTERVAL_MS,
    logs: -FAILURE_LOG_INTERVAL_MS,
  };
  const inFlight: { traces: boolean; logs: boolean } = { traces: false, logs: false };

  const warnThrottled = (signal: "traces" | "logs", detail: string): void => {
    const now = performance.now();
    if (now - lastFailureWarnAt[signal] < FAILURE_LOG_INTERVAL_MS) return;
    lastFailureWarnAt[signal] = now;
    // Write directly to console.warn, never logger.*, to avoid recursive OTLP log export.
    console.warn(`[OtlpExporter] Failed to export ${signal}: ${detail}`);
  };

  const postBatch = async (
    signal: "traces" | "logs",
    endpoint: string,
    body: string,
  ): Promise<void> => {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
      });
      if (!response.ok) {
        warnThrottled(signal, `HTTP ${response.status}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.name : "request error";
      warnThrottled(signal, message);
    }
  };

  const flushTraces = async (): Promise<void> => {
    if (!tracesEndpoint || inFlight.traces || spanQueue.length === 0) return;
    const batch = spanQueue.splice(0, spanQueue.length);
    inFlight.traces = true;
    try {
      await postBatch("traces", tracesEndpoint, formatTraceBatch(resourceAttributes, batch));
    } finally {
      inFlight.traces = false;
    }
  };

  const flushLogs = async (): Promise<void> => {
    if (!logsEndpoint || inFlight.logs || logQueue.length === 0) return;
    const batch = logQueue.splice(0, logQueue.length);
    inFlight.logs = true;
    try {
      await postBatch("logs", logsEndpoint, formatLogBatch(resourceAttributes, batch));
    } finally {
      inFlight.logs = false;
    }
  };

  const flush = async (): Promise<void> => {
    await Promise.all([flushTraces(), flushLogs()]);
  };

  if (tracesEndpoint) {
    registerSpanSink((span) => enqueueBounded(spanQueue, span));
  }
  if (logsEndpoint) {
    registerLogSink((entry) => enqueueBounded(logQueue, entry));
  }

  const timer = setInterval(() => {
    void flush();
  }, FLUSH_INTERVAL_MS);
  timer.unref();

  const handle: OtlpExporterHandle = {
    enabled: true,
    flush,
    shutdown: async () => {
      clearInterval(timer);
      if (tracesEndpoint) registerSpanSink(null);
      if (logsEndpoint) registerLogSink(null);
      await flush();
      delete store[EXPORTER_SYMBOL];
    },
  };

  store[EXPORTER_SYMBOL] = handle;
  registerShutdownCleanup("otlp:exporter", () => handle.shutdown());
  return handle;
}
