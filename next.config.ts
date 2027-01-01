import { withSentryConfig } from "@sentry/nextjs/config";
import path from "node:path";
import type { WebpackConfigContext } from "next/dist/server/config-shared";
import { HTML_LIMITED_BOT_UA_RE } from "next/dist/shared/lib/router/utils/html-bots";
import packageJson from "./package.json" with { type: "json" };
import { createNextImagesConfig } from "./src/lib/config/next/image-config";
import {
  applyReleaseEnvironment,
  resolveProductionReleaseId,
  resolveStaticGenerationMaxConcurrency,
  resolveTurbopackRoot,
} from "./src/lib/config/next/release-identity";
import {
  buildNextHeaders,
  buildNextRewrites,
  HISTORICAL_URL_REDIRECTS,
} from "./src/lib/config/next/routing-rules";
import { createSentryWebpackPluginOptions } from "./src/lib/config/next/sentry-options";

process.env.NEXT_PUBLIC_APP_VERSION = packageJson.version;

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

const STATIC_PAGE_GENERATION_TIMEOUT_SECONDS = 300;
const PUBLIC_ASSET_SOURCES = [
  "/images/:path*",
  "/fonts/:path*",
  "/scripts/:path*",
  "/favicon.ico",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
];
const LOCAL_IMAGE_PATTERNS = [
  { pathname: "/images/**" },
  { pathname: "/api/assets/**" },
  { pathname: "/api/cache/images" },
  { pathname: "/api/books/cover/**" },
  { pathname: "/api/logo" },
  { pathname: "/api/logo/invert" },
  { pathname: "/api/og-image" },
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
      return buildNextHeaders(PUBLIC_ASSET_SOURCES);
    },
    // `next dev --webpack` (pnpm-workspace.yaml); production builds use Turbopack.
    webpack: (
      webpackConfig: {
        module: { rules: unknown[] };
        resolve: { alias: Record<string, string | false | string[]> };
      },
      { nextRuntime }: Pick<WebpackConfigContext, "nextRuntime">,
    ) => {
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
        ...HISTORICAL_URL_REDIRECTS.map(([source, destination]) => ({
          source,
          destination,
          permanent: true,
        })),
      ];
    },
    async rewrites() {
      return buildNextRewrites();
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
    images: createNextImagesConfig(openNextWorkerBuild, LOCAL_IMAGE_PATTERNS),
    ...(process.env.NODE_ENV === "production" ? { cacheMaxMemorySize: 0 } : {}),
    staticPageGenerationTimeout: STATIC_PAGE_GENERATION_TIMEOUT_SECONDS,
  };
}

export default function configureNext(phase: string) {
  const releaseId = resolveProductionReleaseId(phase);
  applyReleaseEnvironment(releaseId);
  const nextConfig = createNextConfig(releaseId);
  if (process.env.OPEN_NEXT_BUILD === "1" && process.env.SENTRY_DISABLE_BUILD === "true") {
    return nextConfig;
  }
  const { authToken, ...sentryOptions } = createSentryWebpackPluginOptions(releaseId);
  return withSentryConfig(nextConfig, {
    ...sentryOptions,
    ...(authToken === undefined ? {} : { authToken }),
  });
}
