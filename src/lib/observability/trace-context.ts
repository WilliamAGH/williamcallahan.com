/**
 * W3C Trace Context parsing, propagation, and lightweight span dispatch.
 *
 * Uses only Web Crypto (`globalThis.crypto.getRandomValues`) and `Symbol.for`
 * so it stays compatible with Node.js, Cloudflare Workers (`workerd`), and
 * Vitest. Random ID generation must only be called at request time outside
 * static prerendering so Next.js 16 Cache Components never trigger
 * `next-prerender-crypto`.
 *
 * @module lib/observability/trace-context
 */

import type { CompletedSpan, SpanSink, SpanSinkStore, TraceContext } from "@/types/observability";

const INVALID_TRACE_ID = "00000000000000000000000000000000";
const INVALID_SPAN_ID = "0000000000000000";
const TRACEPARENT_V0 = "00";
const TRACEPARENT_INVALID_VERSION = "ff";
const TRACEPARENT_V0_LENGTH = 55;
const TRACE_ID_BYTES = 16;
const SPAN_ID_BYTES = 8;
const HEX_PAD_LENGTH = 2;
const HEX_RADIX = 16;
const MAX_ID_ATTEMPTS = 4;

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(?:-.*)?$/;

const SPAN_SINK_SYMBOL = Symbol.for("williamcallahan.otlpSpanSink");
let spanSinkErrorLogged = false;

function getSpanSinkStore(): SpanSinkStore {
  return globalThis;
}

function bytesToHex(bytes: Uint8Array): string {
  let output = "";
  for (const byte of bytes) {
    output += byte.toString(HEX_RADIX).padStart(HEX_PAD_LENGTH, "0");
  }
  return output;
}

function generateNonZeroHexId(byteLength: number, invalidHex: string): string {
  const buffer = new Uint8Array(byteLength);
  for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt += 1) {
    globalThis.crypto.getRandomValues(buffer);
    const candidate = bytesToHex(buffer);
    if (candidate !== invalidHex) {
      return candidate;
    }
  }
  throw new Error("Failed to generate a non-zero W3C trace identifier.");
}

/** Generate a random 128-bit lowercase hex W3C trace ID. Call only outside static prerendering. */
export function generateTraceId(): string {
  return generateNonZeroHexId(TRACE_ID_BYTES, INVALID_TRACE_ID);
}

/** Generate a random 64-bit lowercase hex W3C span ID. Call only outside static prerendering. */
export function generateSpanId(): string {
  return generateNonZeroHexId(SPAN_ID_BYTES, INVALID_SPAN_ID);
}

/**
 * Parse a W3C `traceparent` header per Trace Context Level 1.
 * Returns `null` when missing, malformed, version `ff`, or carrying all-zero IDs.
 */
export function parseTraceparent(headerValue: string | null | undefined): TraceContext | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const match = TRACEPARENT_PATTERN.exec(trimmed);
  if (!match) return null;

  const [, version, traceId, spanId, traceFlags] = match;
  if (!version || !traceId || !spanId || !traceFlags) return null;
  if (version === TRACEPARENT_INVALID_VERSION) return null;
  if (version === TRACEPARENT_V0 && trimmed.length !== TRACEPARENT_V0_LENGTH) return null;
  if (traceId === INVALID_TRACE_ID || spanId === INVALID_SPAN_ID) return null;

  return { traceId, spanId, traceFlags };
}

/** Format a TraceContext as a W3C `traceparent` version `00` header value. */
export function formatTraceparent(context: TraceContext): string {
  return `${TRACEPARENT_V0}-${context.traceId}-${context.spanId}-${context.traceFlags}`;
}

/**
 * Derive a child TraceContext from an incoming `traceparent` header, or create
 * a fresh root TraceContext when absent or invalid.
 */
export function resolveOrCreateTraceContext(
  headerValue: string | null | undefined,
  options: { sampledByDefault: boolean },
): TraceContext {
  const incoming = parseTraceparent(headerValue);
  if (incoming) {
    return {
      traceId: incoming.traceId,
      parentSpanId: incoming.spanId,
      spanId: generateSpanId(),
      traceFlags: incoming.traceFlags,
    };
  }

  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    traceFlags: options.sampledByDefault ? "01" : "00",
  };
}

/** Register or clear the process-wide completed span sink. */
export function registerSpanSink(sink: SpanSink | null): void {
  const store = getSpanSinkStore();
  if (sink) {
    store[SPAN_SINK_SYMBOL] = sink;
    spanSinkErrorLogged = false;
  } else {
    delete store[SPAN_SINK_SYMBOL];
  }
}

/** Returns true when a span exporter sink is currently registered. */
export function hasActiveSpanSink(): boolean {
  return typeof getSpanSinkStore()[SPAN_SINK_SYMBOL] === "function";
}

/** Forward a completed span to the active sink without throwing or blocking request handling. */
export function emitSpan(span: CompletedSpan): void {
  const sink = getSpanSinkStore()[SPAN_SINK_SYMBOL];
  if (typeof sink !== "function") return;
  try {
    sink(span);
  } catch (error) {
    if (!spanSinkErrorLogged) {
      spanSinkErrorLogged = true;
      const reason = error instanceof Error ? error.name : "error";
      console.warn(`[TraceContext] Span sink threw (${reason}); dropping span.`);
    }
  }
}
