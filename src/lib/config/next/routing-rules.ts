// URLs that search engines and links still hold for pages that now live elsewhere: posts first
// published under their MDX filename, projects slugged before the current name-derived scheme,
// and WordPress-era posts with a migrated equivalent.
export const HISTORICAL_URL_REDIRECTS: ReadonlyArray<
  readonly [source: string, destination: string]
> = [
  ["/blog/how-to-add-a-symlink-file", "/blog/how-to-add-a-symlink-file-from-one-to-another"],
  [
    "/blog/introducing-google-jules-ai-agent-and-usage-with-pnpm-bun-yarn",
    "/blog/google-jules-ai-agent-launched-and-pnpm-bun-yarn-environment-setup",
  ],
  [
    "/blog/set-digitalocean-s3-bucket-public-by-default",
    "/blog/set-digitalocean-s3-bucket-public-by-default-the-right-way",
  ],
  ["/projects/aventurevc", "/projects/aventure-vc"],
  ["/projects/book-finder-findmybooknet", "/projects/book-finder-findmybook-net"],
  ["/projects/company-research-tui-tui-aventure-vc", "/projects/company-research-tui"],
  ["/projects/apple-maps-java-sdk-apple-maps-java", "/projects/apple-maps-java-sdk"],
  [
    "/a-poem-about-angellist-investing",
    "/blog/a-poem-about-angellist-and-venture-capital-investing",
  ],
  [
    "/the-dangers-of-proximity-signaling-in-venture-capital",
    "/blog/proximity-bias-in-venture-capital",
  ],
];

// Public assets are served by Next's `send` with `Cache-Control: public, max-age=0`,
// forcing Cloudflare to revalidate every request. Give them an explicit policy instead:
// browsers keep the effective 4h TTL; the edge keeps objects for 1 day. Keys are
// overwritten in place (e.g. blog cover images), so these must never be `immutable`.
// `infra/cloudflare/cache-rules.json` owns the matching status_code_ttl guard that keeps
// error responses for these paths out of the edge cache.
const PUBLIC_ASSET_CACHE_HEADERS = [
  { key: "Cache-Control", value: "public, max-age=14400" },
  { key: "CDN-Cache-Control", value: "public, max-age=86400" },
];

export function buildNextHeaders(publicAssetSources: readonly string[]) {
  // Development keeps Next's revalidate-everything behavior so in-place asset edits show up.
  if (process.env.NODE_ENV !== "production") return [];
  return [
    ...publicAssetSources.map((source) => ({
      source,
      headers: PUBLIC_ASSET_CACHE_HEADERS,
    })),
    // Fonts load in CORS mode. Renderers that screenshot a copy of the HTML from another
    // origin (TRMNL's Screenshot plugin loads it into about:blank) drop Inter without this.
    {
      source: "/_next/static/media/:path*",
      headers: [{ key: "Access-Control-Allow-Origin", value: "*" }],
    },
    // Crawlers read the sitemap; Google had indexed it as a search result.
    { source: "/sitemap.xml", headers: [{ key: "X-Robots-Tag", value: "noindex" }] },
  ];
}

// A start-first rollout, or a replica of the other CPU architecture, can render a document
// whose hashed chunks or media only another image holds. The image build archives both
// to the CDN bucket before rollout (scripts/archive-static-assets.ts); an asset this replica
// lacks is answered by the archive relay route on the same relative path.
export function buildNextRewrites() {
  if (process.env.NODE_ENV !== "production") return [];
  return {
    beforeFiles: [],
    afterFiles: [],
    fallback: [
      {
        source: "/_next/static/chunks/:path*",
        destination: "/api/static-archive/chunks/:path*",
      },
      { source: "/_next/static/media/:path*", destination: "/api/static-archive/media/:path*" },
    ],
  };
}
