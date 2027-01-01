/**
 * Structured Production Logger
 *
 * Zero-native-dependency structured logger compatible with Node.js, Vitest,
 * and Cloudflare Workers (`workerd`). Emits single-line structured JSON with
 * ISO timestamps, log levels, request-context correlation, and safe error /
 * circular-reference serialization in production, and concise human-readable
 * output during local development.
 *
 * @module lib/utils/logger
 */

import { getRequestContext } from "./request-context";
import type {
  EmittedLogLevel,
  LogSink,
  LogSinkEvent,
  LogSinkStore,
  LoggerBindings,
  SerializedLogError,
  StructuredLogEntry,
  StructuredLogLevel,
  StructuredLogger,
} from "@/types/logging";

const LOG_SINK_SYMBOL = Symbol.for("williamcallahan.otlpLogSink");
let logSinkErrorLogged = false;

function getActiveLogSink(): LogSink | undefined {
  return (globalThis as LogSinkStore)[LOG_SINK_SYMBOL];
}

function forwardToLogSink(logSink: LogSink, event: LogSinkEvent): void {
  try {
    logSink(event);
  } catch (error) {
    if (!logSinkErrorLogged) {
      logSinkErrorLogged = true;
      const reason = error instanceof Error ? error.name : "error";
      console.warn(`[Logger] Log sink threw (${reason}); dropping log event.`);
    }
  }
}

/** Register or clear the process-wide structured log exporter sink. */
export function registerLogSink(sink: LogSink | null): void {
  const store = globalThis as LogSinkStore;
  if (sink) {
    store[LOG_SINK_SYMBOL] = sink;
    logSinkErrorLogged = false;
  } else {
    delete store[LOG_SINK_SYMBOL];
  }
}

const LOG_LEVEL_WEIGHT: Record<StructuredLogLevel, number> = {
  debug: 10,
  verbose: 20,
  info: 30,
  warn: 40,
  error: 50,
  silent: 100,
};

const VALID_LOG_LEVELS = new Set<string>(Object.keys(LOG_LEVEL_WEIGHT));

let globalSilent = false;

function readEnv(key: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  return process.env[key];
}

function isProductionStructuredMode(): boolean {
  return readEnv("NODE_ENV") === "production" || readEnv("LOG_FORMAT") === "json";
}

function resolveActiveLogLevel(): StructuredLogLevel {
  if (globalSilent) return "silent";

  const configured = readEnv("LOG_LEVEL")?.trim().toLowerCase();
  if (configured && VALID_LOG_LEVELS.has(configured)) {
    return configured as StructuredLogLevel;
  }

  if (readEnv("DEBUG") === "true") return "debug";
  if (readEnv("VERBOSE") === "true") return "verbose";
  return "info";
}

function shouldEmit(level: EmittedLogLevel, forceEmit = false): boolean {
  if (globalSilent) return false;
  if (forceEmit) return true;
  const activeLevel = resolveActiveLogLevel();
  return LOG_LEVEL_WEIGHT[level] >= LOG_LEVEL_WEIGHT[activeLevel];
}

function serializeError(error: Error, seen: WeakSet<object>): SerializedLogError {
  const serialized: SerializedLogError = {
    name: error.name,
    message: error.message,
    ...(error.stack ? { stack: error.stack } : {}),
  };

  if ("code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") {
      serialized.code = code;
    }
  }

  if ("cause" in error && error.cause !== undefined) {
    serialized.cause = sanitizeLogValue(error.cause, seen);
  }

  return serialized;
}

function sanitizeObjectEntries(source: object, seen: WeakSet<object>): { [key: string]: unknown } {
  const pairs: Array<[string, unknown]> = [];
  const entries: [string, unknown][] = Object.entries(source);
  for (const [key, entry] of entries) {
    pairs.push([key, sanitizeLogValue(entry, seen)]);
  }
  return Object.fromEntries(pairs);
}

/**
 * Recursively converts values into JSON-safe structures, preserving Error
 * metadata and breaking circular references safely.
 */
export function sanitizeLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;

  const valueType = typeof value;
  if (valueType === "string" || valueType === "number" || valueType === "boolean") {
    return value;
  }
  if (valueType === "bigint") {
    return value.toString();
  }
  if (valueType === "symbol" || valueType === "function") {
    return String(value);
  }

  if (value instanceof Error) {
    if (seen.has(value)) return "[Circular Error]";
    seen.add(value);
    return serializeError(value, seen);
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }

  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item: unknown) => sanitizeLogValue(item, seen));
    }

    try {
      return sanitizeObjectEntries(value, seen);
    } catch {
      return "[Unserializable Object]";
    }
  }

  return String(value);
}

/**
 * Circular-reference-safe JSON stringifier shared across logging utilities.
 */
export function safeJsonStringify<T>(
  data: T,
  indent?: number,
): undefined extends T ? string | undefined : string;
export function safeJsonStringify(data: unknown, indent?: number): string | undefined {
  try {
    return JSON.stringify(sanitizeLogValue(data), null, indent);
  } catch {
    if (typeof data === "object" && data !== null) {
      try {
        const keys = Object.keys(data);
        const maxPreviewKeys = 3;
        return `{${keys.length} props: ${keys.slice(0, maxPreviewKeys).join(", ")}${keys.length > maxPreviewKeys ? "..." : ""}}`;
      } catch {
        return "[Unserializable Object]";
      }
    }
    return String(data);
  }
}

function extractDurationMs(source: unknown): number | undefined {
  if (typeof source !== "object" || source === null || Array.isArray(source)) {
    return undefined;
  }
  const durations: { duration_ms?: unknown; durationMs?: unknown } = source;
  const snakeValue = durations.duration_ms;
  if (typeof snakeValue === "number" && Number.isFinite(snakeValue) && snakeValue >= 0) {
    return snakeValue;
  }
  const camelValue = durations.durationMs;
  if (typeof camelValue === "number" && Number.isFinite(camelValue) && camelValue >= 0) {
    return camelValue;
  }
  return undefined;
}

function serializeSinkAttribute(value: unknown): string | number | boolean | undefined {
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return safeJsonStringify(value);
}

function toLogSinkEventFromRecord(record: StructuredLogEntry): LogSinkEvent {
  const attributes: { [key: string]: unknown } = {};
  if (record.category) attributes.category = record.category;
  if (record.requestId) attributes.requestId = record.requestId;
  if (record.operation) attributes.operation = record.operation;
  if (record.userId) attributes.userId = record.userId;
  if (record.duration_ms !== undefined) attributes.duration_ms = record.duration_ms;
  if (record.metadata) attributes.metadata = safeJsonStringify(record.metadata);
  if (record.data !== undefined) attributes.data = serializeSinkAttribute(record.data);
  if (record.err) attributes.err = safeJsonStringify(record.err);

  return {
    timestamp: record.timestamp,
    level: record.level,
    body: record.message,
    ...(record.trace_id ? { traceId: record.trace_id } : {}),
    ...(record.span_id ? { spanId: record.span_id } : {}),
    attributes,
  };
}

function buildLogRecord(
  level: EmittedLogLevel,
  message: string,
  optionalParams: unknown[],
  bindings: LoggerBindings,
): StructuredLogEntry {
  const requestContext = getRequestContext();
  const { category, ...extraBindings } = bindings;
  const hasExtraBindings = Object.keys(extraBindings).length > 0;

  let err: SerializedLogError | undefined;
  const dataItems: unknown[] = [];

  for (const param of optionalParams) {
    if (!err && param instanceof Error) {
      err = serializeError(param, new WeakSet<object>());
    } else if (param !== undefined) {
      dataItems.push(sanitizeLogValue(param));
    }
  }

  let logData: unknown;
  if (dataItems.length === 1) {
    logData = dataItems[0];
  } else if (dataItems.length > 1) {
    logData = dataItems;
  }

  const sanitizedBindings = hasExtraBindings
    ? sanitizeObjectEntries(extraBindings, new WeakSet<object>())
    : undefined;

  const mergedMetadata =
    requestContext?.metadata || sanitizedBindings
      ? {
          ...requestContext?.metadata,
          ...sanitizedBindings,
        }
      : undefined;

  const durationMs = extractDurationMs(sanitizedBindings) ?? extractDurationMs(logData);

  return {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(category ? { category } : {}),
    ...(requestContext?.requestId ? { requestId: requestContext.requestId } : {}),
    ...(requestContext?.operation ? { operation: requestContext.operation } : {}),
    ...(requestContext?.userId ? { userId: requestContext.userId } : {}),
    ...(requestContext?.traceId ? { trace_id: requestContext.traceId } : {}),
    ...(requestContext?.spanId ? { span_id: requestContext.spanId } : {}),
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
    ...(logData !== undefined ? { data: logData } : {}),
    ...(err ? { err } : {}),
  };
}

function getConsoleMethod(level: EmittedLogLevel): (...args: unknown[]) => void {
  if (level === "error") return console.error;
  if (level === "warn") return console.warn;
  return console.log;
}

function writeLogEntry(
  level: EmittedLogLevel,
  message: string,
  optionalParams: unknown[],
  bindings: LoggerBindings,
  forceEmit = false,
): void {
  if (!shouldEmit(level, forceEmit)) return;

  const consoleMethod = getConsoleMethod(level);
  const logSink = getActiveLogSink();

  if (isProductionStructuredMode()) {
    const record = buildLogRecord(level, message, optionalParams, bindings);
    consoleMethod(safeJsonStringify(record));
    if (logSink) {
      forwardToLogSink(logSink, toLogSinkEventFromRecord(record));
    }
    return;
  }

  if (logSink) {
    forwardToLogSink(
      logSink,
      toLogSinkEventFromRecord(buildLogRecord(level, message, optionalParams, bindings)),
    );
  }

  const requestContext = getRequestContext();
  const prefixes: string[] = [];
  if (level !== "info") {
    prefixes.push(`[${level.toUpperCase()}]`);
  }
  if (bindings.category) {
    prefixes.push(`[${bindings.category}]`);
  }
  if (requestContext?.requestId) {
    prefixes.push(`[${requestContext.requestId}]`);
  }
  if (requestContext?.operation) {
    prefixes.push(`[${requestContext.operation}]`);
  }

  const formattedMessage = prefixes.length > 0 ? `${prefixes.join(" ")} ${message}` : message;
  consoleMethod(formattedMessage, ...optionalParams);
}

/**
 * Create a structured logger instance with optional persistent bindings
 * (such as `category` or subsystem fields).
 */
export function createLogger(bindings: LoggerBindings = {}): StructuredLogger {
  return {
    debug: (message: string, ...optionalParams: unknown[]): void => {
      writeLogEntry("debug", message, optionalParams, bindings);
    },
    info: (message: string, ...optionalParams: unknown[]): void => {
      writeLogEntry("info", message, optionalParams, bindings);
    },
    verbose: (message: string, ...optionalParams: unknown[]): void => {
      writeLogEntry("verbose", message, optionalParams, bindings);
    },
    warn: (message: string, ...optionalParams: unknown[]): void => {
      writeLogEntry("warn", message, optionalParams, bindings);
    },
    error: (message: string, ...optionalParams: unknown[]): void => {
      writeLogEntry("error", message, optionalParams, bindings);
    },
    child: (childBindings: LoggerBindings): StructuredLogger =>
      createLogger({ ...bindings, ...childBindings }),
    setSilent: (silent: boolean): void => {
      globalSilent = silent;
    },
  };
}

/**
 * Emit a pre-built structured JSON event directly (used for analytics/pageviews).
 */
export function emitStructuredEvent(
  level: EmittedLogLevel,
  payload: Record<string, unknown>,
): void {
  if (globalSilent) return;
  const requestContext = getRequestContext();
  const hasTraceId = typeof payload.trace_id === "string" && payload.trace_id.length > 0;
  const hasSpanId = typeof payload.span_id === "string" && payload.span_id.length > 0;
  const enrichedPayload =
    requestContext &&
    ((!hasTraceId && requestContext.traceId) || (!hasSpanId && requestContext.spanId))
      ? {
          ...payload,
          ...(!hasTraceId && requestContext.traceId ? { trace_id: requestContext.traceId } : {}),
          ...(!hasSpanId && requestContext.spanId ? { span_id: requestContext.spanId } : {}),
        }
      : payload;

  getConsoleMethod(level)(safeJsonStringify(enrichedPayload));

  const logSink = getActiveLogSink();
  if (!logSink) return;

  const attributes: { [key: string]: unknown } = {};
  for (const [key, entry] of Object.entries(enrichedPayload)) {
    if (key === "timestamp" || key === "trace_id" || key === "span_id") continue;
    attributes[key] = serializeSinkAttribute(entry);
  }
  const timestamp =
    typeof enrichedPayload.timestamp === "string"
      ? enrichedPayload.timestamp
      : new Date().toISOString();
  const body =
    typeof enrichedPayload.message === "string"
      ? enrichedPayload.message
      : typeof enrichedPayload.type === "string"
        ? enrichedPayload.type
        : "structured_event";

  const traceId =
    typeof enrichedPayload.trace_id === "string" && enrichedPayload.trace_id.length > 0
      ? enrichedPayload.trace_id
      : undefined;
  const spanId =
    typeof enrichedPayload.span_id === "string" && enrichedPayload.span_id.length > 0
      ? enrichedPayload.span_id
      : undefined;

  forwardToLogSink(logSink, {
    timestamp,
    level,
    body,
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    attributes,
  });
}

const logger: StructuredLogger = createLogger();

export default logger;
