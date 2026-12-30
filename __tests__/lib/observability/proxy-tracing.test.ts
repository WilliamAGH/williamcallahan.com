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

  it("propagates incoming traceparent, logs proxy_duration_ms/trace_id/span_id, and records an internal proxy span", async () => {
    const capturedSpans: CompletedSpan[] = [];
    registerSpanSink((span) => capturedSpans.push(span));

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const { proxy } = await import("@/proxy");

    const incomingTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const request = buildProxyRequest("https://williamcallahan.com/blog/some-post-slug", {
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
      name: "proxy GET /blog/:slug",
      kind: "internal",
      status: "unset",
      attributes: {
        component: "proxy",
        "http.request.method": "GET",
        "http.route": "/blog/:slug",
      },
    });
    expect(capturedSpans[0]?.attributes).not.toHaveProperty("http.response.status_code");

    expect(logSpy).toHaveBeenCalledOnce();
    const parsedLog = JSON.parse(String(logSpy.mock.calls[0]?.[0])) as {
      type: string;
      trace_id?: string;
      span_id?: string;
      proxy_duration_ms?: number;
      duration_ms?: number;
      data: { path: string };
    };
    expect(parsedLog.type).toBe("server_pageview");
    expect(parsedLog.trace_id).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(parsedLog.span_id).toBe(childSpanId);
    expect(typeof parsedLog.proxy_duration_ms).toBe("number");
    expect(parsedLog.proxy_duration_ms).toBeGreaterThanOrEqual(0);
    expect(parsedLog.duration_ms).toBeUndefined();
    expect(parsedLog.data.path).toBe("/blog/some-post-slug");
  });

  it("normalizes unknown methods/routes, records status only when terminated, and omits traceparent on cacheable responses", async () => {
    const capturedSpans: CompletedSpan[] = [];
    registerSpanSink((span) => capturedSpans.push(span));
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { proxy } = await import("@/proxy");

    // Unknown route + invalid method normalizes to low-cardinality bucket; cache-control is no-store for non-dot path.
    const probeRequest = new NextRequest("https://williamcallahan.com/wp-login.php", {
      method: "PROPFIND",
      headers: {
        "x-request-id": "invalid id with spaces\r\n",
      },
    });
    Object.defineProperty(probeRequest, "nextUrl", {
      value: new URL("https://williamcallahan.com/wp-login.php"),
    });
    const probeResponse = await proxy(probeRequest);
    expect(capturedSpans[0]?.name).toBe("proxy _OTHER /:other");
    // Path with a dot bypasses setCacheHeaders so proxy does not echo traceparent onto cacheable responses.
    expect(probeResponse.headers.get("traceparent")).toBeUndefined();

    // Terminated debug endpoint in production records status code and echoes traceparent.
    const debugResponse = await proxy(
      buildProxyRequest("https://williamcallahan.com/api/debug/posts", {}),
    );
    expect(debugResponse.status).toBe(404);
    expect(debugResponse.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(capturedSpans[1]).toMatchObject({
      name: "proxy GET /api/debug",
      kind: "internal",
      status: "ok",
      attributes: {
        component: "proxy",
        "http.request.method": "GET",
        "http.route": "/api/debug",
        "http.response.status_code": 404,
      },
    });

    // Edge cache helper strips traceparent on storable responses and keeps it on no-store responses.
    const { withEdgeCachePolicy } = await import("@/lib/worker-edge-cache.mjs");
    const cachedOg = withEdgeCachePolicy(
      new Request("https://williamcallahan.com/api/og/blog"),
      new Response("ok", {
        status: 200,
        headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      }),
      { NEXT_PUBLIC_SITE_URL: "https://williamcallahan.com" },
    );
    expect(cachedOg.headers.get("traceparent")).toBeNull();

    const uncachedAdmin = withEdgeCachePolicy(
      new Request("https://williamcallahan.com/admin"),
      new Response("ok", {
        status: 200,
        headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
      }),
      { NEXT_PUBLIC_SITE_URL: "https://williamcallahan.com" },
    );
    expect(uncachedAdmin.headers.get("traceparent")).toBe(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );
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
      proxy_duration_ms?: number;
    };
    expect(parsedLog.trace_id).toBe(parts[1]);
    expect(parsedLog.span_id).toBe(parts[2]);
    expect(typeof parsedLog.proxy_duration_ms).toBe("number");
  });
});
