import { withSentryConfig } from "@sentry/nextjs/config";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PHASE_PRODUCTION_SERVER } from "next/constants";
import type { RemotePattern } from "next/dist/shared/lib/image-config";
import { HTML_LIMITED_BOT_UA_RE } from "next/dist/shared/lib/router/utils/html-bots";
import packageJson from "./package.json" with { type: "json" };
import { parseS3Endpoint } from "./src/types/schemas/s3-config";

const VALID_DEPLOYMENT_ID = /^[A-Za-z0-9_-]+$/;

// URLs that search engines and links still hold for pages that now live elsewhere: posts first
// published under their MDX filename, projects slugged before the current name-derived scheme,
// and WordPress-era posts with a migrated equivalent.
const LEGACY_URL_REDIRECTS: ReadonlyArray<readonly [source: string, destination: string]> = [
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

// Turbopack resolves modules and runs webpack loaders (Sentry's, @svgr) only inside its root, and pnpm's
// global virtual store sits outside the project, so the root is the closest directory holding both.
function resolveTurbopackRoot(): string {
  const packageStoreDir = realpathSync("node_modules/next");
  let root = process.cwd();
  while (path.relative(root, packageStoreDir).startsWith("..")) root = path.dirname(root);
  return root;
}

function requireUrlSafeReleaseId(value: string, source: string): string {
  if (!VALID_DEPLOYMENT_ID.test(value)) {
    throw new Error(
      `[next.config] ${source} may contain only letters, numbers, hyphens, and underscores.`,
    );
  }
  return value;
}

function resolveProductionReleaseId(phase: string): string | null {
  if (process.env.NODE_ENV !== "production") return null;

  const deploymentId = process.env.NEXT_DEPLOYMENT_ID?.trim();
  if (deploymentId) return requireUrlSafeReleaseId(deploymentId, "NEXT_DEPLOYMENT_ID");

  let releaseIdError: unknown;
  if (phase === PHASE_PRODUCTION_SERVER) {
    // The Git-free image carries its build commit here. Never use .next/BUILD_ID,
    // which is Next's generated build identity rather than the source revision.
    try {
      const releaseFile = readFileSync(".next/RELEASE_ID", "utf8").trim();
      return requireUrlSafeReleaseId(releaseFile, "build-time .next/RELEASE_ID");
    } catch (error) {
      // A local production server may have Git but no built release artifact.
      // An unreadable or malformed artifact must not silently select another identity.
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
        throw error;
      }
      releaseIdError = error;
    }
  }

  let gitError: unknown;
  try {
    const gitHead = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const releaseId = requireUrlSafeReleaseId(gitHead, "local git HEAD");
    console.warn("[next.config] NEXT_DEPLOYMENT_ID is unset; using local git HEAD.");
    return releaseId;
  } catch (error) {
    gitError = error;
  }

  if (phase !== PHASE_PRODUCTION_SERVER) {
    throw new Error(
      "[next.config] Production builds require a URL-safe NEXT_DEPLOYMENT_ID or local git HEAD.",
      { cause: gitError },
    );
  }

  const gitMessage = gitError instanceof Error ? gitError.message : String(gitError);
  const releaseIdMessage =
    releaseIdError instanceof Error ? releaseIdError.message : String(releaseIdError);
  throw new Error(
    `[next.config] Production requires NEXT_DEPLOYMENT_ID, local git HEAD, or a build-time .next/RELEASE_ID. Git failed: ${gitMessage}. RELEASE_ID failed: ${releaseIdMessage}.`,
    { cause: releaseIdError },
  );
}

process.env.NEXT_PUBLIC_APP_VERSION = packageJson.version;
function applyReleaseEnvironment(releaseId: string | null): void {
  if (releaseId) {
    // Next 16 reads this value for `?dpl=`; generateBuildId uses the same identity.
    process.env.NEXT_DEPLOYMENT_ID = releaseId;
    process.env.NEXT_PUBLIC_GIT_HASH = releaseId;
    process.env.SENTRY_RELEASE = releaseId;
  }
}

const telemetryBundledPackages = [
  "resolve",
  "require-in-the-middle",
  "@opentelemetry/api",
  "@opentelemetry/instrumentation",
  "@opentelemetry/context-async-hooks",
];
const baseTranspilePackages =
  process.env.NODE_ENV === "production" ? ["next-mdx-remote", "swr"] : [];
const transpilePackages = Array.from(
  new Set([...baseTranspilePackages, ...telemetryBundledPackages]),
);

const CALLAHAN_IMAGE_HOSTS = [
  "s3-storage.callahan.cloud",
  "williamcallahan.com",
  "*.williamcallahan.com",
  "*.callahan.cloud",
  "*.digitaloceanspaces.com",
  "*.sfo3.digitaloceanspaces.com",
];

function buildRemotePattern(url: URL, hostnamePrefix = ""): RemotePattern {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("[next.config] Image CDN URLs must use HTTP or HTTPS.");
  }
  const protocol = url.protocol === "http:" ? "http" : "https";
  return {
    protocol,
    hostname: `${hostnamePrefix}${url.hostname}`,
    port: url.port,
    pathname: "/**",
  };
}

function buildCdnRemotePatterns(): RemotePattern[] {
  const patterns = CALLAHAN_IMAGE_HOSTS.map<RemotePattern>((hostname) => ({
    protocol: "https",
    hostname,
    pathname: "/**",
  }));
  const cdnUrl = process.env.NEXT_PUBLIC_S3_CDN_URL?.trim();
  if (cdnUrl) patterns.push(buildRemotePattern(new URL(cdnUrl)));

  const serverUrl = parseS3Endpoint(process.env.S3_SERVER_URL);
  if (serverUrl) {
    const endpoint = new URL(serverUrl);
    patterns.push(buildRemotePattern(endpoint));
    const bucket = process.env.S3_BUCKET?.trim();
    if (bucket) patterns.push(buildRemotePattern(endpoint, `${bucket}.`));
  }
  return patterns;
}

function resolveStaticGenerationMaxConcurrency(): number {
  const raw = process.env.STATIC_GEN_CONCURRENCY;
  const parsed = raw ? Number(raw) : Number.NaN;
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 16) return parsed;

  try {
    return os.cpus().length >= 2 ? 2 : 1;
  } catch (error) {
    console.warn(
      "[next.config] Could not determine CPU count; using one static generation worker.",
      error,
    );
    return 1;
  }
}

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
const PUBLIC_ASSET_SOURCES = [
  "/images/:path*",
  "/fonts/:path*",
  "/scripts/:path*",
  "/favicon.ico",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
];

function createNextConfig(releaseId: string | null) {
  const openNextWorkerBuild = process.env.OPEN_NEXT_BUILD === "1";
  return {
    ...(openNextWorkerBuild
      ? { output: "standalone" as const, outputFileTracingRoot: process.cwd() }
      : {}),
    typescript: { ignoreBuildErrors: true },
    ...(openNextWorkerBuild ? {} : { outputFileTracingIncludes: { "/": ["./data/**/*"] } }),
    async headers() {
      // Development keeps Next's revalidate-everything behavior so in-place asset edits show up.
      if (process.env.NODE_ENV !== "production") return [];
      return [
        ...PUBLIC_ASSET_SOURCES.map((source) => ({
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
    },
    // `next dev --webpack` (pnpm-workspace.yaml); production builds use Turbopack.
    webpack: (webpackConfig, { nextRuntime }) => {
      webpackConfig.module.rules.push({ test: /\.svg$/i, use: ["@svgr/webpack"] });
      if (nextRuntime === "edge" || nextRuntime === undefined) {
        webpackConfig.resolve.alias["@opentelemetry/api"] = path.resolve(
          "src/lib/edge-polyfills/opentelemetry.ts",
        );
      }
      if (openNextWorkerBuild) {
        webpackConfig.resolve.alias["sharp"] = false;
        webpackConfig.resolve.alias["plaiceholder"] = false;
        webpackConfig.resolve.alias["systeminformation"] = false;
        webpackConfig.resolve.alias["epub2"] = false;
        webpackConfig.resolve.alias["@react-pdf/renderer"] = false;
        if (nextRuntime === "nodejs" || nextRuntime === "edge") {
          webpackConfig.resolve.alias["@sentry/nextjs"] = path.resolve(
            "src/lib/sentry/workers-sentry.ts",
          );
        }
      }
      return webpackConfig;
    },
    turbopack: {
      root: openNextWorkerBuild ? process.cwd() : resolveTurbopackRoot(),
      rules: { "*.svg": { loaders: ["@svgr/webpack"], as: "*.js" } },
      resolveExtensions: [".mdx", ".tsx", ".ts", ".jsx", ".js", ".mjs", ".json"],
      resolveAlias: {
        swr$: "./node_modules/swr/dist/index/index.js",
        "swr/infinite": "./node_modules/swr/infinite/dist/index.js",
        "swr/_internal": "./node_modules/swr/_internal/dist/index.js",
        "hoist-non-react-statics$":
          "./node_modules/hoist-non-react-statics/dist/hoist-non-react-statics.cjs.js",
        "@opentelemetry/api": {
          browser: "./src/lib/edge-polyfills/opentelemetry.ts",
          edge: "./src/lib/edge-polyfills/opentelemetry.ts",
        },
        ...(process.env.NODE_ENV === "development" && process.env.S3_FORCE_WRITE !== "true"
          ? { "@aws-sdk/client-s3": "./src/lib/stubs/aws-s3-stub.ts" }
          : {}),
      },
    },
    transpilePackages: openNextWorkerBuild ? baseTranspilePackages : transpilePackages,
    async redirects() {
      return [
        {
          source: "/bookmarks/page/:pageNumber(\\d+)",
          destination: "/bookmarks",
          permanent: true,
        },
        ...LEGACY_URL_REDIRECTS.map(([source, destination]) => ({
          source,
          destination,
          permanent: true,
        })),
      ];
    },
    // A start-first rollout, or a replica of the other CPU architecture, can render a document
    // whose hashed chunks or media only another image holds. The image build archives both
    // to the CDN bucket before rollout (scripts/archive-static-assets.ts); an asset this replica
    // lacks is answered by the archive relay route on the same relative path.
    async rewrites() {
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
    },
    // `null` delegates development build IDs to Next; production always has releaseId.
    generateBuildId: async () => releaseId,
    poweredByHeader: false,
    // AGENTS.md is the repository's only agent rule source; Next 16.4 would append its own block on every dev run.
    agentRules: false,
    reactStrictMode: true,
    cacheComponents: true,
    partialPrefetching: false,
    // Next streams metadata into <body> for any user agent this pattern misses, while matched
    // user agents skip the PPR static shell (app-page-runtime.js:347) so <title>, robots, OpenGraph,
    // and rel=canonical resolve inside <head>. Cover search, AI, SEO-audit, and CLI user agents
    // while keeping instant PPR static shells for interactive browsers on Node.js.
    // On Cloudflare Workers (OPEN_NEXT_BUILD=1), Next 16.4 PPR postponed-shell resume deadlocks
    // workerd (error 1101 / 103 hang) and fails React resume slots, so route all user agents
    // through the full dynamic SSR path while keeping "use cache" + R2 intact.
    htmlLimitedBots: openNextWorkerBuild
      ? /.*/
      : new RegExp(
          `${HTML_LIMITED_BOT_UA_RE.source}|Googlebot|Google-InspectionTool|Storebot-Google|AdsBot-Google|Mediapartners-Google|OAI-SearchBot|ChatGPT-User|GPTBot|ClaudeBot|Claude-Web|Claude-SearchBot|anthropic-ai|PerplexityBot|Perplexity-User|YouBot|DuckAssistBot|Amazonbot|Bytespider|CCBot|Applebot|Yandex|Baiduspider|PetalBot|Sogou|Exabot|ia_archiver|SEO-Skill|Screaming Frog|AhrefsBot|SemrushBot|MJ12bot|DotBot|Rogerbot|SeznamBot|curl|wget|python-urllib|python-requests|Go-http-client|HeadlessChrome`,
          "i",
        ),
    serverExternalPackages: openNextWorkerBuild
      ? ["@chroma-core/default-embed", "chromadb", "image-js"]
      : [
          "@chroma-core/default-embed",
          "chromadb",
          "image-js",
          "epub2",
          "systeminformation",
          "sharp",
          "plaiceholder",
          "@react-pdf/renderer",
          "pdf-parse",
        ],
    experimental: {
      taint: true,
      serverMinification: process.env.NODE_ENV === "production",
      proxyClientMaxBodySize: "100mb",
      serverActions: { bodySizeLimit: "100mb" },
      preloadEntriesOnStart: false,
      serverSourceMaps: !openNextWorkerBuild,
      optimizePackageImports:
        process.env.NODE_ENV === "production"
          ? openNextWorkerBuild
            ? ["lucide-react"]
            : ["lucide-react", "@sentry/nextjs"]
          : [],
      optimizeCss: true,
      staticGenerationMaxConcurrency: resolveStaticGenerationMaxConcurrency(),
      optimizeServerReact: true,
    },
    images: {
      ...(openNextWorkerBuild ? { unoptimized: true } : {}),
      dangerouslyAllowSVG: true,
      contentDispositionType: "inline",
      formats: ["image/webp", "image/avif"],
      qualities: [75, 80, 85, 90, 100],
      minimumCacheTTL: 60 * 60 * 24 * 30,
      // Absolute in deployed builds so a copy of the HTML rendered from another origin (TRMNL)
      // still resolves image URLs; the optimizer route itself stays /_next/image.
      path: `${(process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_SITE_URL) || ""}/_next/image`,
      localPatterns: [
        { pathname: "/images/**" },
        { pathname: "/api/assets/**" },
        { pathname: "/api/cache/images" },
        { pathname: "/api/books/cover/**" },
        { pathname: "/api/logo" },
        { pathname: "/api/logo/invert" },
        { pathname: "/api/og-image" },
      ],
      remotePatterns: [
        ...buildCdnRemotePatterns(),
        { protocol: "https", hostname: "cdn.discordapp.com" },
        { protocol: "https", hostname: "media.discordapp.net" },
        { protocol: "https", hostname: "avatars.githubusercontent.com" },
        { protocol: "https", hostname: "github.githubassets.com" },
        { protocol: "https", hostname: "raw.githubusercontent.com" },
        { protocol: "https", hostname: "pbs.twimg.com" },
        { protocol: "https", hostname: "abs.twimg.com" },
        { protocol: "https", hostname: "media.licdn.com" },
        { protocol: "https", hostname: "static.licdn.com" },
        { protocol: "https", hostname: "cdn.bsky.app" },
        { protocol: "https", hostname: "cdn.bsky.social" },
        { protocol: "https", hostname: "images.unsplash.com" },
        { protocol: "https", hostname: "icons.duckduckgo.com" },
        { protocol: "https", hostname: "www.google.com" },
        { protocol: "https", hostname: "external-content.duckduckgo.com" },
      ],
      deviceSizes: [640, 750, 800, 828, 1080, 1200, 1600, 1920],
      imageSizes: [48, 64, 96, 128, 256, 384],
    },
    ...(process.env.NODE_ENV === "production" ? { cacheMaxMemorySize: 0 } : {}),
    staticPageGenerationTimeout: 300,
  };
}

function createSentryWebpackPluginOptions(releaseId: string | null) {
  return {
    silent: true,
    org: "williamcallahan-com",
    project: "williamcallahan-com",
    authToken: process.env.SENTRY_AUTH_TOKEN,
    // Webpack (dev) would wrap every server component in a Sentry scope whose UUID
    // breaks cacheComponents prerendering; Turbopack never wraps them.
    webpack: { autoInstrumentAppDirectory: false },
    ...(releaseId ? { release: { name: releaseId, deploy: { env: process.env.NODE_ENV } } } : {}),
    dryRun: process.env.NODE_ENV === "development",
    // Turbopack builds upload through Sentry's after-compile hook, which hands each asset path to
    // sentry-cli as one artifact bundle. Its defaults (`.next/server`, `.next/static/chunks`) keep
    // every chunk beside its map; separate `*.js` and `*.js.map` globs split them into two bundles,
    // and Sentry resolves a debug ID to only its newest bundle, so no stack trace symbolicated.
    // The hook also deletes the browser maps after upload.
    ...(process.env.NODE_ENV === "development" ? { sourcemaps: { disable: true } } : {}),
  };
}

export default function configureNext(phase: string) {
  const releaseId = resolveProductionReleaseId(phase);
  applyReleaseEnvironment(releaseId);
  const nextConfig = createNextConfig(releaseId);
  if (process.env.OPEN_NEXT_BUILD === "1" && process.env.SENTRY_DISABLE_BUILD === "true") {
    return nextConfig;
  }
  return withSentryConfig(nextConfig, createSentryWebpackPluginOptions(releaseId));
}
