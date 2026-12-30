/**
 * @fileoverview Boundary tests for W3C traceparent propagation and standardized proxy logs
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { registerSpanSink } from "@/lib/observability/trace-context";
import type { CompletedSpan } from "@/types/observability";

function buildProxyRequest(url: string, headers: Record<string, string>): NextRequest {
  const request = new NextRequest(url, { method: "GET", headers });
  Object.defineProperty(request, "nextUrl", { value: new URL(url) });
  return request;
}

describe("proxy tracing and structured request logs", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: "production",
      NEXT_PUBLIC_SITE_URL: "https://williamcallahan.com",
    };
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    delete process.env.CLERK_SECRET_KEY;
    registerSpanSink(null);
    vi.resetModules();
  });

  afterEach(() => {
    registerSpanSink(null);
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("propagates incoming traceparent, logs duration_ms/trace_id/span_id, and records a server span when active", async () => {
    const capturedSpans: CompletedSpan[] = [];
    registerSpanSink((span) => capturedSpans.push(span));

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { proxy } = await import("@/proxy");

    const incomingTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const request = buildProxyRequest("https://williamcallahan.com/blog", {
      traceparent: incomingTraceparent,
      "user-agent": "Vitest",
    });

    const response = await proxy(request);
    const responseTraceparent = response.headers.get("traceparent");

    expect(responseTraceparent).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    const childSpanId = responseTraceparent?.split("-")[2];
    expect(childSpanId).not.toBe("00f067aa0ba902b7");

    expect(capturedSpans).toHaveLength(1);
    expect(capturedSpans[0]).toMatchObject({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      parentSpanId: "00f067aa0ba902b7",
      spanId: childSpanId,
      name: "GET /blog",
      kind: "server",
      status: "ok",
    });

    expect(logSpy).toHaveBeenCalledOnce();
    const parsedLog = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      type: string;
      trace_id?: string;
      span_id?: string;
      duration_ms?: number;
      data: { path: string };
    };
    expect(parsedLog.type).toBe("server_pageview");
    expect(parsedLog.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(parsedLog.span_id).toBe(childSpanId);
    expect(typeof parsedLog.duration_ms).toBe("number");
    expect(parsedLog.duration_ms).toBeGreaterThanOrEqual(0);
    expect(parsedLog.data.path).toBe("/blog");
  });

  it("generates an unsampled root traceparent when absent and no span sink is active", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { proxy } = await import("@/proxy");

    const response = await proxy(
      buildProxyRequest("https://williamcallahan.com/about", { "user-agent": "Vitest" }),
    );
    const responseTraceparent = response.headers.get("traceparent");

    expect(responseTraceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-00$/);
    const parts = responseTraceparent?.split("-") ?? [];
    const parsedLog = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      trace_id?: string;
      span_id?: string;
      duration_ms?: number;
    };
    expect(parsedLog.trace_id).toBe(parts[1]);
    expect(parsedLog.span_id).toBe(parts[2]);
    expect(typeof parsedLog.duration_ms).toBe("number");
  });
});
