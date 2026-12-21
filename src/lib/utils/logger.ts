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
  LoggerBindings,
  SerializedLogError,
  StructuredLogEntry,
  StructuredLogLevel,
  StructuredLogger,
} from "@/types/logging";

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
  for (const [key, entry] of Object.entries(source)) {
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
      return value.map((item) => sanitizeLogValue(item, seen));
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
export function safeJsonStringify(data: unknown, indent?: number): string {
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

  return {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(category ? { category } : {}),
    ...(requestContext?.requestId ? { requestId: requestContext.requestId } : {}),
    ...(requestContext?.operation ? { operation: requestContext.operation } : {}),
    ...(requestContext?.userId ? { userId: requestContext.userId } : {}),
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

  if (isProductionStructuredMode()) {
    const record = buildLogRecord(level, message, optionalParams, bindings);
    consoleMethod(safeJsonStringify(record));
    return;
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
  getConsoleMethod(level)(safeJsonStringify(payload));
}

const logger: StructuredLogger = createLogger();

export default logger;
