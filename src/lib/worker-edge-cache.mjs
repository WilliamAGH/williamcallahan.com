/**
 * Edge cache policy for the williamcallahan.com Cloudflare Worker.
 *
 * The Worker runs in front of the zone cache, so Cache Rules never see its responses. Workers
 * Caching (`cache.enabled` in `wrangler.jsonc`) sits in front of the Worker instead and obeys only
 * response headers. It also stores a response that carries no Cache-Control, and its key ignores
 * cookies and host. `/admin` answers without that header, so every response leaves here marked
 * `no-store` unless a rule below names its path.
 */

const EDGE_CACHE_HEADER = "cloudflare-cdn-cache-control";
const NEVER_STORE = "no-store";

// `s-maxage` and `must-revalidate` would disable stale serving at the edge, so rules use `max-age`.
const GENERATED_DOCUMENT = "max-age=600, stale-while-revalidate=86400, stale-if-error=604800";
const ONE_DAY = "max-age=86400, stale-while-revalidate=604800";
const ONE_WEEK = "max-age=604800, stale-while-revalidate=86400";
const ONE_YEAR = "max-age=31536000";

const GENERATED_DOCUMENT_PATHS = new Set([
  "/bookmarks-sitemap.xml",
  "/feed.xml",
  "/llms.txt",
  "/robots.txt",
  "/sitemap.xml",
]);

/** @type {ReadonlyArray<{ prefix: string, policy: string, redirects?: boolean }>} */
const PREFIX_RULES = [
  { prefix: "/_next/static/", policy: ONE_YEAR },
  { prefix: "/_next/image", policy: ONE_YEAR },
  { prefix: "/api/assets/", policy: ONE_WEEK },
  { prefix: "/api/cache/images", policy: ONE_WEEK },
  { prefix: "/api/twitter-image", policy: ONE_WEEK },
  { prefix: "/api/og/", policy: ONE_DAY },
  { prefix: "/api/og-image", policy: ONE_DAY, redirects: true },
];

const REFUSES_STORAGE = /\b(?:no-store|private|no-cache)\b/i;

/**
 * @param {Request} request
 * @param {Response} response
 * @param {string | undefined} siteUrl
 * @returns {string}
 */
export function edgeCachePolicy(request, response, siteUrl) {
  if (request.method !== "GET" && request.method !== "HEAD") return NEVER_STORE;
  const url = new URL(request.url);
  // Alternate hosts answer with `X-Robots-Tag: noindex`; the key ignores host, so a copy stored
  // from one of them would be served on the canonical host.
  if (!siteUrl || url.host !== new URL(siteUrl).host) return NEVER_STORE;
  if (response.headers.has("set-cookie")) return NEVER_STORE;
  // A degraded image or a missing asset says so here; a rule never overrides that.
  const originPolicy = response.headers.get("cache-control") ?? "";
  if (REFUSES_STORAGE.test(originPolicy)) return NEVER_STORE;

  if (GENERATED_DOCUMENT_PATHS.has(url.pathname)) {
    return response.status === 200 ? GENERATED_DOCUMENT : NEVER_STORE;
  }
  const rule = PREFIX_RULES.find(({ prefix }) => url.pathname.startsWith(prefix));
  if (!rule) return NEVER_STORE;
  const storable = response.status === 200 || (rule.redirects && response.status === 302);
  return storable ? rule.policy : NEVER_STORE;
}

/**
 * @param {Request} request
 * @param {Response} response
 * @param {{ readonly NEXT_PUBLIC_SITE_URL?: string } | undefined} env
 * @returns {Response}
 */
export function withEdgeCachePolicy(request, response, env) {
  if (response.status === 101) return response;
  const policy = edgeCachePolicy(request, response, env?.NEXT_PUBLIC_SITE_URL);
  const headers = new Headers(response.headers);
  headers.set(EDGE_CACHE_HEADER, policy);
  // Next adds its router headers to every Vary; only negotiated images differ by request header.
  if (policy !== NEVER_STORE && !/\baccept\b(?!-)/i.test(headers.get("vary") ?? "")) {
    headers.set("vary", "Accept-Encoding");
  }
  // Never store request-scoped trace identifiers in shared edge caches.
  if (policy !== NEVER_STORE) {
    headers.delete("traceparent");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
