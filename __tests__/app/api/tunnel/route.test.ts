// @vitest-environment node
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/tunnel/route";

// Use the installed request/response implementation rather than the lightweight route mock.
vi.mock("next/server", async () => ({
  ...(await import("next/dist/server/web/spec-extension/request")),
  ...(await import("next/dist/server/web/spec-extension/response")),
}));

const SENTRY_KEY = "publickey1234567890abcdef";
const SENTRY_HOST = "o4509274058391557.ingest.us.sentry.io";
const SENTRY_PROJECT_ID = "4509274059309056";
const TEST_DSN = `https://${SENTRY_KEY}@${SENTRY_HOST}/${SENTRY_PROJECT_ID}`;

function createTunnelRequest(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("https://williamcallahan.com/api/tunnel", {
    method: "POST",
    headers: {
      "content-type": "application/x-sentry-envelope",
      ...headers,
    },
    body: '{"event_id":"abc123"}\n',
  });
}

describe("POST /api/tunnel", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", TEST_DSN);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([500, 503])(
    "logs structured non-secret error context when upstream returns HTTP %i without altering the mirrored response",
    async (status) => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          new Response(`upstream error ${status}`, {
            status,
            statusText: "Service Unavailable",
            headers: {
              "content-type": "text/plain",
              "content-encoding": "gzip",
              "content-length": "999",
              "cf-ray": "upstream-ray-503",
              "retry-after": "30",
              "x-sentry-rate-limits": "60:error",
            },
          }),
        ),
      );

      const response = await POST(createTunnelRequest({ "cf-ray": "a6396697c81ef7aa" }));

      expect(response.status).toBe(status);
      expect(await response.text()).toBe(`upstream error ${status}`);
      expect(response.headers.get("content-encoding")).toBeNull();
      expect(response.headers.get("content-length")).toBeNull();
      expect(response.headers.get("x-sentry-rate-limits")).toBe("60:error");
      expect(response.headers.get("retry-after")).toBe("30");

      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const serializedLog = consoleErrorSpy.mock.calls[0]
        ?.map((part) => (typeof part === "string" ? part : JSON.stringify(part)))
        .join(" ");
      expect(serializedLog).toContain(SENTRY_HOST);
      expect(serializedLog).toContain(SENTRY_PROJECT_ID);
      expect(serializedLog).toContain("a6396697c81ef7aa");
      expect(serializedLog).toContain("upstream-ray-503");
      expect(serializedLog).toContain(String(status));
      expect(serializedLog).not.toContain(SENTRY_KEY);
    },
  );

  it.each([200, 400])(
    "mirrors upstream HTTP %i without emitting an upstream error log",
    async (status) => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(new Response(`body ${status}`, { status })),
      );

      const response = await POST(createTunnelRequest());

      expect(response.status).toBe(status);
      expect(await response.text()).toBe(`body ${status}`);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    },
  );

  it("preserves 429 rate-limit handling with Retry-After", async () => {
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "45" },
        }),
      ),
    );

    const response = await POST(createTunnelRequest());

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("45");
    expect(await response.json()).toMatchObject({
      error: "Sentry rate limit exceeded",
      retryAfter: 45,
    });
    expect(consoleWarnSpy).toHaveBeenCalledTimes(1);
  });

  it("returns 500 without logging DSN credentials or query tokens when NEXT_PUBLIC_SENTRY_DSN is malformed", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "https://secret_token@bad host/456?token=abc");

    const response = await POST(createTunnelRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Invalid NEXT_PUBLIC_SENTRY_DSN format" });
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

    const loggedOutput = consoleErrorSpy.mock.calls[0]
      ?.map((part) => (typeof part === "string" ? part : inspect(part)))
      .join(" ");
    expect(loggedOutput).toBe("Failed to parse NEXT_PUBLIC_SENTRY_DSN: Invalid URL");
    expect(loggedOutput).not.toContain("secret_token");
    expect(loggedOutput).not.toContain("token=abc");
    expect(loggedOutput).not.toContain("bad host");
  });

  it("returns 502 when the upstream fetch throws", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockRejectedValue(new Error("connect ECONNREFUSED")),
    );

    const response = await POST(createTunnelRequest());

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Failed to forward event" });
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "Failed to forward Sentry event:",
      "connect ECONNREFUSED",
    );
  });
});
