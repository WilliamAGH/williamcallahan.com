import { describe, expect, it } from "vitest";
import { withEdgeCachePolicy } from "@/lib/worker-edge-cache.mjs";

const SITE = "https://williamcallahan.com";
const EDGE_HEADER = "cloudflare-cdn-cache-control";
const NEXT_VARY = "rsc, next-router-state-tree, next-router-prefetch, Accept-Encoding";
const IMMUTABLE = "public, max-age=31536000, immutable";

const store = (
  path: string,
  headers: Record<string, string> = {},
  {
    status = 200,
    method = "GET",
    host = SITE,
  }: { status?: number; method?: string; host?: string } = {},
) =>
  withEdgeCachePolicy(
    new Request(`${host}${path}`, { method }),
    new Response(null, { status, headers }),
    { NEXT_PUBLIC_SITE_URL: SITE },
  );

describe("edge cache policy", () => {
  it.each([
    ["an admin redirect that sends no Cache-Control", "/admin", {}, { status: 307 }],
    ["a page that sends no Cache-Control", "/account", {}, {}],
    ["an API response that sends no Cache-Control", "/api/anything", {}, {}],
    ["a sitemap outage", "/bookmarks-sitemap.xml", {}, { status: 500 }],
    ["a missing asset", "/_next/static/chunks/gone.js", {}, { status: 404 }],
    [
      "a degraded image the origin refuses to cache",
      "/api/og/blog",
      { "cache-control": "no-store" },
      {},
    ],
    ["a response that sets a cookie", "/robots.txt", { "set-cookie": "session=1" }, {}],
    ["a write", "/sitemap.xml", {}, { method: "POST" }],
    [
      "a noindex copy from an alternate host",
      "/llms.txt",
      {},
      { host: "https://web.example.workers.dev" },
    ],
  ])("never stores %s", (_name, path, headers, options) => {
    expect(store(path, headers, options).headers.get(EDGE_HEADER)).toBe("no-store");
  });

  it.each(["/sitemap.xml", "/bookmarks-sitemap.xml", "/robots.txt", "/llms.txt", "/feed.xml"])(
    "serves %s from the edge while it refreshes, without changing what browsers see",
    (path) => {
      const browserPolicy = "public, max-age=0, must-revalidate";
      const response = store(path, { "cache-control": browserPolicy, vary: NEXT_VARY });
      const edgePolicy = response.headers.get(EDGE_HEADER) ?? "";

      expect(edgePolicy).toMatch(/max-age=[1-9]/);
      expect(edgePolicy).toContain("stale-while-revalidate");
      // Either directive turns stale serving off at the edge.
      expect(edgePolicy).not.toMatch(/s-maxage|must-revalidate/);
      expect(response.headers.get("cache-control")).toBe(browserPolicy);
      expect(response.headers.get("vary")).toBe("Accept-Encoding");
    },
  );

  it("stores hashed assets and images, keeping one copy per image format", () => {
    const script = store("/_next/static/chunks/a1.js", { "cache-control": IMMUTABLE });
    const image = store("/_next/image?url=x&w=640", { "cache-control": IMMUTABLE, vary: "Accept" });

    expect(script.headers.get(EDGE_HEADER)).toMatch(/max-age=[1-9]/);
    expect(image.headers.get(EDGE_HEADER)).toMatch(/max-age=[1-9]/);
    expect(image.headers.get("vary")).toBe("Accept");
  });

  it("stores a social image redirect but not a redirect elsewhere", () => {
    const target = { location: "https://cdn.example.com/a.png" };

    expect(
      store("/api/og-image?input=a", target, { status: 302 }).headers.get(EDGE_HEADER),
    ).toMatch(/max-age=[1-9]/);
    expect(store("/api/assets/a", target, { status: 302 }).headers.get(EDGE_HEADER)).toBe(
      "no-store",
    );
  });
});
