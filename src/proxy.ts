/**
 * Proxy for handling request logging, security headers, and authentication (Next.js 16)
 * @module proxy
 * @description
 * Handles Clerk authentication, request logging, and security headers for all non-static routes.
 * Applies security headers and route-specific cache policy for proxy-matched requests.
 * Protected routes (/admin/*, /api/admin/*) require authentication when Clerk is configured.
 * Uses the Next.js 16 proxy file convention.
 *
 * @see https://clerk.com/docs/references/nextjs/clerk-middleware
 */

// Runtime configuration notes for Proxy (Edge).
// Next.js v15+ expects runtime to be specified within the exported `config` object.
// See: https://nextjs.org/docs/app/getting-started/proxy
// Using `edge` here (not deprecated `experimental-edge`).

import { PRODUCTION_HOSTNAME } from "@/lib/config/site-identity";
import { getEnvironment } from "@/lib/config/environment";
import { buildCspHeader } from "@/lib/middleware/csp-header";
import { NextResponse, type NextRequest } from "next/server";
import { sitewideRateLimitMiddleware } from "@/lib/middleware/sitewide-rate-limit";
import { hasClerkAdminRole } from "@/lib/utils/api-utils";
import { getClientIp, shouldApplyHtmlCachePolicy } from "@/lib/utils/request-utils";
import { emitStructuredEvent } from "@/lib/utils/logger";
import { withRequestContext } from "@/lib/utils/request-context";
import {
  emitSpan,
  formatTraceparent,
  hasActiveSpanSink,
  resolveOrCreateTraceContext,
} from "@/lib/observability/trace-context";
import type { ClerkMiddlewareAuth } from "@clerk/nextjs/server";
import type { ProxyFunction } from "@/types/middleware";

const hasEnvValue = (key: string): boolean => Boolean(process.env[key]?.trim());
const hasClerkPublishableKey = hasEnvValue("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY");
const hasClerkSecretKey = hasEnvValue("CLERK_SECRET_KEY");
const isClerkConfigured = hasClerkPublishableKey && hasClerkSecretKey;
const isClerkPartiallyConfigured = hasClerkPublishableKey !== hasClerkSecretKey;

import type { RequestLog } from "@/types/lib";

const NON_LOGGED_PATHS = new Set(["/favicon.ico", "/robots.txt", "/sitemap.xml"]);
const NON_LOGGED_PREFIXES = ["/_next/", "/api/"] as const;
const DURATION_PRECISION_FACTOR = 100;
const HTTP_SERVER_ERROR_STATUS = 500;

function shouldLogRequest(pathname: string, method: string): boolean {
  if (method !== "GET") return false;
  if (NON_LOGGED_PATHS.has(pathname)) return false;
  if (NON_LOGGED_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return false;
  return pathname === "/" || !pathname.includes(".");
}

const SECURITY_HEADERS = {
  "X-DNS-Prefetch-Control": "on",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "X-Frame-Options": "SAMEORIGIN",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(), interest-cohort=()",
} as const;

const NO_CACHE_VALUE = "no-store, no-cache, must-revalidate, proxy-revalidate" as const;
const ANALYTICS_CACHE_HEADERS = {
  "Cache-Control": NO_CACHE_VALUE,
  Pragma: "no-cache",
  Expires: "0",
  "CDN-Cache-Control": "no-store, max-age=0",
  "Cloudflare-CDN-Cache-Control": "no-store, max-age=0",
} as const;

// Loopback hosts serve local production probes; every other host is a non-canonical deployment.
const INDEXABLE_HOSTNAMES = new Set([PRODUCTION_HOSTNAME, "localhost", "127.0.0.1", "[::1]"]);

function getRequestHostname(request: NextRequest): string {
  const host = request.headers.get("host") ?? request.nextUrl.hostname;
  const firstHost = host.split(",")[0] ?? "";
  return firstHost.trim().replace(/:\d+$/, "").toLowerCase();
}

function isExcludedFromSearchIndexing(request: NextRequest): boolean {
  if (getEnvironment() !== "production") return true;
  const hostname = getRequestHostname(request);
  return hostname !== "" && !INDEXABLE_HOSTNAMES.has(hostname);
}

function setSecurityHeaders(response: NextResponse): void {
  for (const [header, value] of Object.entries(SECURITY_HEADERS)) {
    response.headers.set(header, value);
  }
}

function retiredAnalyticsResponse(pathname: string): NextResponse | null {
  if (pathname !== "/api/send" && pathname !== "/stats" && !pathname.startsWith("/stats/")) {
    return null;
  }

  return new NextResponse(null, { status: 410, headers: ANALYTICS_CACHE_HEADERS });
}

function setCacheHeaders(response: NextResponse, url: string, isDev: boolean): void {
  if (isDev) {
    response.headers.set("Cache-Control", NO_CACHE_VALUE);
    response.headers.set("Pragma", "no-cache");
    response.headers.set("Expires", "0");
    return;
  }

  if (url.includes("/_next/image")) {
    // Next's optimizer owns success caching; a proxy cannot know its eventual status.
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.set("Accept-CH", "DPR, Width, Viewport-Width");
    return;
  }

  if (shouldApplyHtmlCachePolicy(url)) {
    response.headers.set("Cache-Control", NO_CACHE_VALUE);
    response.headers.set("CDN-Cache-Control", NO_CACHE_VALUE);
    response.headers.set("Cloudflare-CDN-Cache-Control", NO_CACHE_VALUE);
  }
}

/**
 * Internal proxy handler for request logging and security headers.
 * This function is wrapped by clerkMiddleware for authentication.
 * Runs on all non-static routes as defined in the matcher.
 * @param request - The incoming Nextjs request
 * @returns The modified response with added headers
 */
async function proxyHandler(request: NextRequest): Promise<NextResponse> {
  const startedAt = performance.now();
  const { pathname } = request.nextUrl;
  const tracingActive = hasActiveSpanSink();
  const traceContext = resolveOrCreateTraceContext(request.headers.get("traceparent"), {
    sampledByDefault: tracingActive,
  });
  const traceparent = formatTraceparent(traceContext);
  const requestId = request.headers.get("x-request-id")?.trim() || traceContext.traceId;

  const finalizeResponse = (response: NextResponse): NextResponse => {
    response.headers.set("traceparent", traceparent);
    if (tracingActive) {
      const endedAt = performance.now();
      emitSpan({
        traceId: traceContext.traceId,
        spanId: traceContext.spanId,
        ...(traceContext.parentSpanId ? { parentSpanId: traceContext.parentSpanId } : {}),
        name: `${request.method} ${pathname}`,
        kind: "server",
        startTimeMs: performance.timeOrigin + startedAt,
        endTimeMs: performance.timeOrigin + endedAt,
        status: response.status >= HTTP_SERVER_ERROR_STATUS ? "error" : "ok",
        attributes: {
          "http.request.method": request.method,
          "url.path": pathname,
          "http.response.status_code": response.status,
        },
      });
    }
    return response;
  };

  return withRequestContext(
    {
      requestId,
      operation: `${request.method} ${pathname}`,
      traceId: traceContext.traceId,
      spanId: traceContext.spanId,
      traceFlags: traceContext.traceFlags,
    },
    async () => {
      const rateLimitResponse = sitewideRateLimitMiddleware(request);
      if (rateLimitResponse) return finalizeResponse(rateLimitResponse);
      // SECURITY: Block debug endpoints in production
      if (pathname.startsWith("/api/debug") && process.env.NODE_ENV === "production") {
        return finalizeResponse(NextResponse.json({ error: "Not found" }, { status: 404 }));
      }

      const analyticsResponse = retiredAnalyticsResponse(pathname);

      // If the request is for a .map file, let Next.js handle it directly
      // without applying our custom headers or logic.
      if (pathname.endsWith(".map") && !analyticsResponse) {
        return NextResponse.next(); // Pass through without modifications
      }

      const forwardedHeaders = new Headers(request.headers);
      forwardedHeaders.set("traceparent", traceparent);
      const response =
        analyticsResponse ?? NextResponse.next({ request: { headers: forwardedHeaders } });
      const ip = getClientIp(request.headers);

      setSecurityHeaders(response);
      if (isExcludedFromSearchIndexing(request)) {
        response.headers.set("X-Robots-Tag", "noindex, nofollow, noarchive");
      }

      const csp = await buildCspHeader();
      response.headers.set("Content-Security-Policy", csp);

      // Apply cache headers only to routes covered by the proxy matcher.
      const url = request.nextUrl.pathname;
      const isDev = process.env.NODE_ENV === "development";

      if (!analyticsResponse) setCacheHeaders(response, url, isDev);

      if (shouldLogRequest(pathname, request.method)) {
        const durationMs =
          Math.round(Math.max(0, performance.now() - startedAt) * DURATION_PRECISION_FACTOR) /
          DURATION_PRECISION_FACTOR;
        const log: RequestLog = {
          timestamp: new Date().toISOString(),
          type: "server_pageview",
          duration_ms: durationMs,
          trace_id: traceContext.traceId,
          span_id: traceContext.spanId,
          data: {
            path: request.nextUrl.pathname,
            fullPath: request.nextUrl.pathname + request.nextUrl.search,
            method: request.method,
            clientIp: ip,
            userAgent: request.headers.get("user-agent") || "unknown",
            referer: request.headers.get("referer") || "direct",
          },
        };

        emitStructuredEvent("info", { ...log });
      }

      return finalizeResponse(response);
    },
  );
}

/** Create the proxy handler - conditionally wraps with Clerk if configured. */
async function createProxy(): Promise<ProxyFunction> {
  if (isClerkPartiallyConfigured) {
    throw new Error(
      "[Proxy] Clerk is partially configured; both NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY are required.",
    );
  }

  if (!isClerkConfigured) {
    return (request: NextRequest) => proxyHandler(request);
  }

  // Clerk is configured - dynamically import and wrap with auth
  const { clerkMiddleware, createRouteMatcher } = await import("@clerk/nextjs/server");

  const isProtectedRoute = createRouteMatcher([
    "/admin(.*)",
    "/api/admin(.*)",
    "/upload-file(.*)",
    "/api/upload(.*)",
  ]);

  const clerkHandler = clerkMiddleware(
    async (auth: ClerkMiddlewareAuth, request: NextRequest) => {
      if (isProtectedRoute(request)) {
        const { sessionClaims } = await auth.protect();
        if (!hasClerkAdminRole(sessionClaims)) {
          const forbiddenResponse = NextResponse.json({ error: "Forbidden" }, { status: 403 });
          setSecurityHeaders(forbiddenResponse);
          forbiddenResponse.headers.set("Cache-Control", NO_CACHE_VALUE);
          return forbiddenResponse;
        }
      }
      return proxyHandler(request);
    },
    { signInUrl: "/sign-in" },
  );
  return (async (...args: Parameters<typeof clerkHandler>): Promise<NextResponse> => {
    const result = await clerkHandler(...args);
    if (result instanceof NextResponse) return result;
    if (result instanceof Response) return new NextResponse(result.body, result);
    // Void result is never expected — surface as a hard failure ([RC0b])
    throw new Error("[Proxy] clerkMiddleware returned void; potential auth bypass");
  }) as ProxyFunction;
}

// Lazy singleton with race-safe initialization
let proxyInstance: ProxyFunction | null = null;
let proxyInitPromise: Promise<ProxyFunction> | null = null;

/** Main proxy export. Lazy-initializes Clerk middleware on first request. */
async function proxy(request: NextRequest): Promise<NextResponse> {
  // Extract assignment from expression to comply with linting rules
  proxyInitPromise ??= createProxy();
  proxyInstance ??= await proxyInitPromise;

  return proxyInstance(request);
}

/**
 * Route matcher configuration
 * Includes image optimization routes and API routes for Clerk authentication.
 * Excludes static files from proxy processing.
 */
// Export both named and default exports for Next.js 16 proxy compatibility
export { proxy };
export default proxy;

export const config = {
  // Note: Edge runtime is NOT supported in proxy.ts in Next.js 16
  // Using nodejs runtime (which is the default and only option for proxy)
  // runtime: "nodejs", // This is implicit and cannot be configured
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - favicon.ico (favicon file)
     * - robots.txt
     * - sitemap.xml and bookmarks-sitemap.xml
     * But include:
     * - api routes (for Clerk auth and other APIs)
     * - api/debug (for security checks)
     * - _next/image (image optimization files)
     * - all other paths
     */
    "/((?!_next/static|favicon.ico|robots.txt|sitemap.xml|bookmarks-sitemap.xml|api/ai/chat|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api(?!/ai/chat)|trpc)(.*)",
    "/_next/image(.*)",
    "/stats/:path*",
  ],
};
