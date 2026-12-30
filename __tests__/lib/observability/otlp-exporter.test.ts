/**
 * @fileoverview Unit tests for W3C trace context parsing and the opt-in OTLP/HTTP JSON exporter
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  emitSpan,
  formatTraceparent,
  hasActiveSpanSink,
  parseTraceparent,
  registerSpanSink,
  resolveOrCreateTraceContext,
} from "@/lib/observability/trace-context";
import { registerLogSink } from "@/lib/utils/logger";

describe("W3C trace context", () => {
  it("parses valid traceparent headers and rejects invalid versions or zero IDs", () => {
    const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    expect(parseTraceparent(valid)).toEqual({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    });

    expect(
      parseTraceparent("01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00-extra"),
    ).toEqual({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "00",
    });

    expect(parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01")).toBeNull();
    expect(parseTraceparent("00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01")).toBeNull();
    expect(
      parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra"),
    ).toBeNull();
    expect(parseTraceparent(null)).toBeNull();
  });

  it("derives child span contexts from incoming traceparent and formats version 00", () => {
    const incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const child = resolveOrCreateTraceContext(incoming, { sampledByDefault: false });

    expect(child.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(child.parentSpanId).toBe("00f067aa0ba902b7");
    expect(child.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(child.spanId).not.toBe("00f067aa0ba902b7");
    expect(child.traceFlags).toBe("01");
    expect(formatTraceparent(child)).toBe(`00-4bf92f3577b34da6a3ce929d0e0e4736-${child.spanId}-01`);

    const root = resolveOrCreateTraceContext(undefined, { sampledByDefault: false });
    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(root.parentSpanId).toBeUndefined();
    expect(root.traceFlags).toBe("00");
  });
});

describe("OTLP/HTTP JSON exporter", () => {
  const ORIGINAL_ENV = { ...process.env };
  const EXPORTER_SYMBOL = Symbol.for("williamcallahan.otlpExporter");

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: "production",
      NEXT_PUBLIC_SITE_URL: "https://williamcallahan.com",
    };
    delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
    delete process.env.OTEL_SERVICE_NAME;
    delete (globalThis as Record<symbol, unknown>)[EXPORTER_SYMBOL];
    registerSpanSink(null);
    registerLogSink(null);
    vi.resetModules();
  });

  afterEach(async () => {
    const existing = (globalThis as Record<symbol, { shutdown: () => Promise<void> } | undefined>)[
      EXPORTER_SYMBOL
    ];
    if (existing) {
      await existing.shutdown();
    }
    registerSpanSink(null);
    registerLogSink(null);
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("stays disabled when no OTLP endpoints are configured", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { installOtlpExporter } = await import("@/lib/observability/otlp-exporter.server");

    const handle = installOtlpExporter();

    expect(handle.enabled).toBe(false);
    expect(hasActiveSpanSink()).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("parses OTLP headers with URL decoding while dropping malformed values without leaking secrets", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { parseOtlpHeaders } = await import("@/lib/observability/otlp-exporter.server");

    const headers = parseOtlpHeaders(
      "Authorization=Bearer%20secret%3Dtoken, x-tenant=web, broken, bad-enc=%E0%A4%A, crlf=val%0D%0Ainjected",
    );

    expect(headers).toEqual({
      Authorization: "Bearer secret=token",
      "x-tenant": "web",
    });
    expect(warnSpy).toHaveBeenCalledOnce();
    const warning = String(warnSpy.mock.calls[0]?.[0]);
    expect(warning).not.toContain("secret");
    expect(warning).not.toContain("injected");
  });

  it("exports batched spans and correlated structured logs as OTLP/HTTP JSON and flushes on shutdown", async () => {
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "https://collector.example.test/v1/traces";
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = "https://collector.example.test/v1/logs";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Bearer%20abc%3D123";
    process.env.OTEL_SERVICE_NAME = "williamcallahan-web";

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));

    const { installOtlpExporter } = await import("@/lib/observability/otlp-exporter.server");
    const { default: logger } = await import("@/lib/utils/logger");
    const { withRequestContext } = await import("@/lib/utils/request-context");

    const handle = installOtlpExporter();
    expect(handle.enabled).toBe(true);
    expect(hasActiveSpanSink()).toBe(true);

    emitSpan({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      name: "GET /blog",
      kind: "server",
      startTimeMs: 1_700_000_000_000,
      endTimeMs: 1_700_000_000_042,
      status: "ok",
      attributes: {
        "http.request.method": "GET",
        "http.response.status_code": 200,
      },
    });

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await withRequestContext(
      {
        requestId: "req-42",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
      },
      async () => {
        logger.info("Rendered page", { duration_ms: 42 });
      },
    );

    await handle.shutdown();

    expect(hasActiveSpanSink()).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const callsByUrl = new Map(
      fetchSpy.mock.calls.map(([url, init]) => [String(url), init as RequestInit]),
    );

    const traceInit = callsByUrl.get("https://collector.example.test/v1/traces");
    expect(traceInit?.method).toBe("POST");
    expect(traceInit?.headers).toEqual({
      "content-type": "application/json",
      Authorization: "Bearer abc=123",
    });
    const traceBody = JSON.parse(String(traceInit?.body)) as {
      resourceSpans: Array<{
        resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> };
        scopeSpans: Array<{
          spans: Array<{
            traceId: string;
            spanId: string;
            name: string;
            kind: number;
            startTimeUnixNano: string;
            endTimeUnixNano: string;
            status: { code: number };
          }>;
        }>;
      }>;
    };
    const exportedSpan = traceBody.resourceSpans[0]?.scopeSpans[0]?.spans[0];
    expect(exportedSpan?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(exportedSpan?.kind).toBe(2);
    expect(exportedSpan?.startTimeUnixNano).toBe("1700000000000000000");
    expect(exportedSpan?.endTimeUnixNano).toBe("1700000000042000000");
    expect(exportedSpan?.status.code).toBe(1);

    const logInit = callsByUrl.get("https://collector.example.test/v1/logs");
    const logBody = JSON.parse(String(logInit?.body)) as {
      resourceLogs: Array<{
        scopeLogs: Array<{
          logRecords: Array<{
            severityNumber: number;
            severityText: string;
            traceId?: string;
            spanId?: string;
            body: { stringValue: string };
            attributes: Array<{ key: string; value: { intValue?: string; stringValue?: string } }>;
          }>;
        }>;
      }>;
    };
    const exportedLog = logBody.resourceLogs[0]?.scopeLogs[0]?.logRecords[0];
    expect(exportedLog?.severityNumber).toBe(9);
    expect(exportedLog?.severityText).toBe("INFO");
    expect(exportedLog?.body.stringValue).toBe("Rendered page");
    expect(exportedLog?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(exportedLog?.spanId).toBe("00f067aa0ba902b7");
    expect(exportedLog?.attributes).toContainEqual({
      key: "duration_ms",
      value: { intValue: "42" },
    });
  });

  it("rejects non-http endpoints without throwing or registering sinks", async () => {
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "ftp://collector.example.test/v1/traces";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { installOtlpExporter } = await import("@/lib/observability/otlp-exporter.server");

    const handle = installOtlpExporter();

    expect(handle.enabled).toBe(false);
    expect(hasActiveSpanSink()).toBe(false);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  it("throttles failed export warnings and never invokes logger recursively", async () => {
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = "https://collector.example.test/v1/logs";
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "Authorization=Bearer%20top-secret";

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 503 }));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { installOtlpExporter } = await import("@/lib/observability/otlp-exporter.server");
    const { default: logger } = await import("@/lib/utils/logger");

    const handle = installOtlpExporter();
    logger.info("First event");
    await handle.flush();
    logger.info("Second event");
    await handle.flush();

    expect(logSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("HTTP 503");
    expect(String(warnSpy.mock.calls[0]?.[0])).not.toContain("top-secret");
  });
});
