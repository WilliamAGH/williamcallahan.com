/**
 * Home-first placement wrapper for the williamcallahan.com Cloudflare Worker.
 *
 * Kept self-contained because this repository's CI does not carry private `@aventurevc/*`
 * registry credentials. Mirrors the OriginLink failover contract:
 * - Self-hosted `workerd` copies set `HOME_WORKER=1` and never dial `ORIGIN_LINK`.
 * - Eligible `GET`/`HEAD` requests try `ORIGIN_LINK` first under a strict timeout and
 *   automatically fall back to Worker-local execution on 502/503/504, timeout, or error.
 */

export interface OriginLinkBinding {
  fetch(request: Request): Promise<Response>;
}

export interface PlacementEnv {
  readonly ORIGIN_LINK?: OriginLinkBinding;
  readonly HOME_WORKER?: string;
}

export interface WorkerHandler<E extends PlacementEnv, C> {
  fetch(request: Request, env: E, ctx: C): Promise<Response>;
}

export const PLACEMENT_MARKER_HEADER = "x-wc-origin-placed";
const DEFAULT_ATTEMPT_TIMEOUT_MS = 1_500;
const RETRYABLE_STATUSES = new Set([502, 503, 504]);

export function isEligibleForOriginPlacement(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (request.headers.get(PLACEMENT_MARKER_HEADER) === "1") return false;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return false;
  const url = new URL(request.url);
  if (url.pathname === "/api/health") return false;
  if (url.pathname.startsWith("/_next/static/")) return false;
  return true;
}

export async function routeWithOriginPlacement<E extends PlacementEnv, C>(
  request: Request,
  env: E,
  ctx: C,
  localHandler: WorkerHandler<E, C>,
  timeoutMs: number = DEFAULT_ATTEMPT_TIMEOUT_MS,
): Promise<Response> {
  if (env.HOME_WORKER !== undefined || !env.ORIGIN_LINK || !isEligibleForOriginPlacement(request)) {
    return localHandler.fetch(request, env, ctx);
  }

  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set(PLACEMENT_MARKER_HEADER, "1");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = new Request(request.url, {
      method: request.method,
      headers: forwardedHeaders,
      redirect: "manual",
      signal: controller.signal,
    });
    const response = await env.ORIGIN_LINK.fetch(upstream);
    if (!RETRYABLE_STATUSES.has(response.status)) {
      const headers = new Headers(response.headers);
      headers.set("x-wc-placement", "home");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    await response.body?.cancel().catch(() => {});
  } catch {
    // Fall back to Worker-local execution on timeout or transport error.
  } finally {
    clearTimeout(timer);
  }

  const fallback = await localHandler.fetch(request, env, ctx);
  const headers = new Headers(fallback.headers);
  headers.set("x-wc-placement", "cloudflare");
  return new Response(fallback.body, {
    status: fallback.status,
    statusText: fallback.statusText,
    headers,
  });
}
