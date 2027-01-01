/**
 * @fileoverview Unit tests for the canonical structured logger and consolidated debug utility
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("structured logger", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("emits structured JSON with ISO timestamp, level, category, and request context in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "info");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { createLogger } = await import("@/lib/utils/logger");
    const { withRequestContext } = await import("@/lib/utils/request-context");
    const bookLogger = createLogger({ category: "Books" });

    await withRequestContext(
      { requestId: "req-123", operation: "ingest-epub", userId: "user_1" },
      async () => {
        bookLogger.info("Indexed EPUB chunks", { chunks: 12 });
      },
    );

    expect(logSpy).toHaveBeenCalledOnce();
    const raw = String(logSpy.mock.calls[0]?.[0]);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.message).toBe("Indexed EPUB chunks");
    expect(parsed.category).toBe("Books");
    expect(parsed.requestId).toBe("req-123");
    expect(parsed.operation).toBe("ingest-epub");
    expect(parsed.userId).toBe("user_1");
    expect(parsed.data).toEqual({ chunks: 12 });
    expect(typeof parsed.timestamp).toBe("string");
    expect(Number.isNaN(Date.parse(String(parsed.timestamp)))).toBe(false);
  });

  it("filters messages below configured LOG_LEVEL and respects setSilent", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "warn");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const { default: logger } = await import("@/lib/utils/logger");
    logger.debug("hidden debug");
    logger.info("hidden info");
    logger.warn("visible warn");
    logger.error("visible error", new Error("boom"));

    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledOnce();

    const errEntry = JSON.parse(String(errorSpy.mock.calls[0]?.[0])) as {
      err?: { name: string; message: string };
    };
    expect(errEntry.err?.name).toBe("Error");
    expect(errEntry.err?.message).toBe("boom");

    logger.setSilent(true);
    logger.error("suppressed error");
    expect(errorSpy).toHaveBeenCalledOnce();
    logger.setSilent(false);
  });

  it("handles circular references safely without throwing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { default: logger } = await import("@/lib/utils/logger");
    const payload: Record<string, unknown> = { label: "loop" };
    payload.self = payload;

    expect(() => logger.info("Circular payload", payload)).not.toThrow();
    const raw = String(logSpy.mock.calls[0]?.[0]);
    expect(raw).toContain("[Circular]");
  });

  it("routes debug utility through the canonical structured logger when DEBUG=true", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEBUG", "true");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { debug, debugLog } = await import("@/lib/utils/debug");
    debug("Cache miss", { key: "books" });
    debugLog("Fallback activated", "warn", { reason: "timeout" });

    expect(logSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledOnce();
    expect<unknown>(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toHaveProperty("level", "debug");
    expect<unknown>(JSON.parse(String(warnSpy.mock.calls[0]?.[0]))).toHaveProperty("level", "warn");
  });

  it("propagates trace_id, span_id, and duration_ms without mutating caller data and forwards to log sink", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "info");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const {
      default: logger,
      emitStructuredEvent,
      registerLogSink,
    } = await import("@/lib/utils/logger");
    const { withRequestContext } = await import("@/lib/utils/request-context");

    const received: Array<{
      body: string;
      traceId?: string;
      spanId?: string;
      attributes: { [key: string]: unknown };
    }> = [];
    registerLogSink((event) => received.push(event));

    try {
      await withRequestContext(
        {
          requestId: "req-trace",
          traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
          spanId: "00f067aa0ba902b7",
        },
        async () => {
          logger.info("Chat completed", { durationMs: 85, tokens: 120 });
          emitStructuredEvent("info", { type: "server_pageview", duration_ms: 12 });
        },
      );
    } finally {
      registerLogSink(null);
    }

    const structured = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      trace_id?: string;
      span_id?: string;
      duration_ms?: number;
      data?: { durationMs: number; tokens: number };
    };
    expect(structured.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(structured.span_id).toBe("00f067aa0ba902b7");
    expect(structured.duration_ms).toBe(85);
    expect(structured.data).toEqual({ durationMs: 85, tokens: 120 });

    const pageview = JSON.parse(String(logSpy.mock.calls[1]?.[0])) as {
      type: string;
      trace_id?: string;
      span_id?: string;
      duration_ms?: number;
    };
    expect(pageview.type).toBe("server_pageview");
    expect(pageview.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(pageview.span_id).toBe("00f067aa0ba902b7");
    expect(pageview.duration_ms).toBe(12);

    expect(received).toHaveLength(2);
    expect(received[0]?.body).toBe("Chat completed");
    expect(received[0]?.attributes.duration_ms).toBe(85);
    expect(received[1]?.body).toBe("server_pageview");
    expect(received[1]?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  });

  it("ignores empty trace_id and survives a throwing log sink with a single warning", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOG_LEVEL", "info");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { emitStructuredEvent, registerLogSink } = await import("@/lib/utils/logger");
    const received: Array<{ traceId?: string; spanId?: string }> = [];
    registerLogSink((event) => received.push(event));

    try {
      emitStructuredEvent("info", { type: "empty_trace", trace_id: "", span_id: "" });
      expect(received[0]?.traceId).toBeUndefined();
      expect(received[0]?.spanId).toBeUndefined();

      registerLogSink(() => {
        throw new Error("sink failure");
      });
      expect(() => emitStructuredEvent("info", { type: "event_one" })).not.toThrow();
      expect(() => emitStructuredEvent("info", { type: "event_two" })).not.toThrow();
      expect(warnSpy).toHaveBeenCalledOnce();
    } finally {
      registerLogSink(null);
    }
  });
});
