/**
 * @fileoverview Boundary tests scoping clerkMiddleware away from public routes
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest as NextRequestType, NextResponse as NextResponseType } from "next/server";
import type { ClerkMiddlewareAuth } from "@clerk/nextjs/server";

type ClerkCallback = (
  auth: ClerkMiddlewareAuth,
  request: NextRequestType,
) => Promise<NextResponseType>;
type RouteMatcher = (request: NextRequestType) => boolean;

const HTML_ACCEPT_HEADER = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";

function compilePattern(pattern: string): RegExp {
  return new RegExp("^" + pattern.replace(/(?<!\.)\*/g, ".*") + "$");
}

async function loadTestHarness(sessionClaims: unknown) {
  const { NextRequest, NextResponse } = await import("next/server");
  const clerkHandlerCalls: string[] = [];
  const protectSpy = vi.fn<() => Promise<{ userId: string; sessionClaims: unknown }>>(async () => ({
    userId: "user_test",
    sessionClaims,
  }));

  const createRouteMatcher = vi.fn<(patterns: string[]) => RouteMatcher>((patterns) => {
    const regexes = patterns.map(compilePattern);
    return (request: NextRequestType) => {
      const path = request.nextUrl?.pathname ?? new URL(request.url).pathname;
      return regexes.some((regex) => regex.test(path));
    };
  });

  const clerkMiddleware = vi.fn<
    (callback: ClerkCallback) => (request: NextRequestType) => Promise<NextResponseType>
  >((callback) => {
    return async (request: NextRequestType): Promise<NextResponseType> => {
      clerkHandlerCalls.push(request.nextUrl.pathname);
      const accept = request.headers.get("accept") ?? "";
      const cookie = request.headers.get("cookie") ?? "";
      if (accept.includes("text/html") && !cookie.includes("__clerk_db_jwt=")) {
        return NextResponse.redirect(
          "https://example.clerk.accounts.dev/v1/client/handshake?__clerk_hs_reason=dev-browser-missing",
          307,
        );
      }
      const auth = { protect: protectSpy } as unknown as ClerkMiddlewareAuth;
      return callback(auth, request);
    };
  });

  vi.doMock("@clerk/nextjs/server", () => ({
    clerkMiddleware,
    createRouteMatcher,
  }));

  const buildRequest = (url: string, headers: Record<string, string> = {}): NextRequestType => {
    const request = new NextRequest(url, { method: "GET", headers });
    Object.defineProperty(request, "nextUrl", { value: new URL(url) });
    return request;
  };

  const { proxy } = await import("@/proxy");

  return { proxy, buildRequest, clerkHandlerCalls, protectSpy };
}

describe("proxy Clerk middleware route scoping", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      NODE_ENV: "production",
      NEXT_PUBLIC_SITE_URL: "https://dev.example.com",
      NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_test_example",
      CLERK_SECRET_KEY: "sk_test_example",
    };
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("@clerk/nextjs/server");
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it.each(["/", "/blog/example-post", "/api/health"])(
    "skips clerkMiddleware on public route %s even with Accept: text/html",
    async (pathname) => {
      const { proxy, buildRequest, clerkHandlerCalls, protectSpy } = await loadTestHarness(null);

      const response = await proxy(
        buildRequest(`https://dev.example.com${pathname}`, { accept: HTML_ACCEPT_HEADER }),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeUndefined();
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("content-security-policy")).toBeTruthy();
      expect(clerkHandlerCalls).toEqual([]);
      expect(protectSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["/admin", "/admin/upload", "/api/admin/upload", "/upload-file", "/api/upload"])(
    "invokes clerkMiddleware and rejects non-admin requests with 403 on %s",
    async (pathname) => {
      const { proxy, buildRequest, clerkHandlerCalls, protectSpy } = await loadTestHarness({});

      const response = await proxy(
        buildRequest(`https://dev.example.com${pathname}`, { cookie: "__clerk_db_jwt=present" }),
      );

      expect(clerkHandlerCalls).toEqual([pathname]);
      expect(protectSpy).toHaveBeenCalledOnce();
      expect(response.status).toBe(403);
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("cache-control")).toContain("no-store");
    },
  );

  it.each(["/admin", "/admin/upload", "/api/admin/upload", "/upload-file", "/api/upload"])(
    "allows admin requests through clerkMiddleware on %s",
    async (pathname) => {
      const { proxy, buildRequest, clerkHandlerCalls, protectSpy } = await loadTestHarness({
        metadata: { role: "admin" },
      });

      const response = await proxy(
        buildRequest(`https://dev.example.com${pathname}`, { cookie: "__clerk_db_jwt=present" }),
      );

      expect(clerkHandlerCalls).toEqual([pathname]);
      expect(protectSpy).toHaveBeenCalledOnce();
      expect(response.status).toBe(200);
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(response.headers.get("content-security-policy")).toBeTruthy();
    },
  );

  it.each([
    "/sign-in",
    "/sign-in/sso-callback",
    "/api/bookmarks/refresh-production",
    "/api/books/ingest",
    "/api/github-activity/refresh-production",
  ])("invokes clerkMiddleware on auth-aware route %s", async (pathname) => {
    const { proxy, buildRequest, clerkHandlerCalls, protectSpy } = await loadTestHarness(null);

    const response = await proxy(
      buildRequest(`https://dev.example.com${pathname}`, { accept: HTML_ACCEPT_HEADER }),
    );

    expect(clerkHandlerCalls).toEqual([pathname]);
    expect(protectSpy).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toContain("dev-browser-missing");
  });
});
