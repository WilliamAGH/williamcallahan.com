// @vitest-environment node
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import vm from "node:vm";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import {
  buildCopiedHtmlSnapshotScript,
  resolveCopiedHtmlSiteOrigin,
} from "@/lib/seo/copied-html-snapshot";

const clearDeploymentId = () => Reflect.deleteProperty(process.env, "NEXT_DEPLOYMENT_ID");
async function loadNextConfig(phase = PHASE_PRODUCTION_BUILD) {
  vi.resetModules();
  vi.doMock("@sentry/nextjs/config", () => ({
    withSentryConfig: <T>(nextConfig: T): T => nextConfig,
  }));
  const configPath = "../../next.config";
  const configModule = await import(configPath);
  return configModule.default(phase);
}
describe("next.config static asset delivery", () => {
  const ORIGINAL_ENV = { ...process.env };
  beforeEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    for (const id of ["@sentry/nextjs/config", "node:child_process", "node:fs"]) vi.doUnmock(id);
    vi.resetModules();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
  });
  describe("next.config release identity", () => {
    it("delegates development build identity to Next", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "development");
      await expect(loadNextConfig().then((config) => config.generateBuildId())).resolves.toBeNull();
    });
    it("preserves an explicit S3 endpoint protocol and port in image patterns", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("S3_BUCKET", "media-bucket");
      vi.stubEnv("S3_SERVER_URL", "http://storage.example.com:9000");
      vi.stubEnv("NEXT_PUBLIC_S3_CDN_URL", "https://images.example.com/assets");

      const nextConfig = await loadNextConfig();

      expect(nextConfig.images.remotePatterns).toEqual(
        expect.arrayContaining([
          { protocol: "https", hostname: "images.example.com", port: "", pathname: "/**" },
          { protocol: "http", hostname: "storage.example.com", port: "9000", pathname: "/**" },
          {
            protocol: "http",
            hostname: "media-bucket.storage.example.com",
            port: "9000",
            pathname: "/**",
          },
        ]),
      );
    });
    const missingFile = (filePath: string): never => {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), {
        code: "ENOENT",
      });
    };

    it("uses a URL-safe production deployment ID as the release identity", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_DEPLOYMENT_ID", "release_2026-07-13");
      const nextConfig = await loadNextConfig();
      await expect(nextConfig.generateBuildId()).resolves.toBe("release_2026-07-13");
      expect(process.env.NEXT_PUBLIC_GIT_HASH).toBe("release_2026-07-13");
      expect(process.env.SENTRY_RELEASE).toBe("release_2026-07-13");
    });
    it("rejects a production deployment ID that is not URL-safe", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_DEPLOYMENT_ID", "release/id");
      await expect(loadNextConfig()).rejects.toThrow(
        "[next.config] NEXT_DEPLOYMENT_ID may contain only letters, numbers, hyphens, and underscores.",
      );
    });
    it("uses local Git when the deployment ID and server artifact are missing", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "production");
      const expectedReleaseId = execFileSync("git", ["rev-parse", "--short", "HEAD"])
        .toString()
        .trim();
      const nextConfig = await loadNextConfig();
      await expect(nextConfig.generateBuildId()).resolves.toBe(expectedReleaseId);
      expect(process.env.NEXT_DEPLOYMENT_ID).toBe(expectedReleaseId);
      vi.doMock("node:fs", () => ({ realpathSync, readFileSync: missingFile }));
      clearDeploymentId();
      const runtimeConfig = await loadNextConfig(PHASE_PRODUCTION_SERVER);
      await expect(runtimeConfig.generateBuildId()).resolves.toBe(expectedReleaseId);
    });

    it("uses the built server identity without invoking Git", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "production");
      const expectedReleaseId = "image_commit-123";
      const gitProbe = vi.fn<() => never>(() => {
        throw new Error("Git must not be probed");
      });
      vi.doMock("node:child_process", () => ({ execFileSync: gitProbe }));
      // Path-aware on purpose: a mock that answers for any path would stay green if
      // the runtime were pointed back at .next/BUILD_ID.
      vi.doMock("node:fs", () => ({
        realpathSync,
        readFileSync: (filePath: unknown) =>
          String(filePath).endsWith(".next/RELEASE_ID")
            ? `${expectedReleaseId}\n`
            : missingFile(String(filePath)),
      }));
      const runtimeConfig = await loadNextConfig(PHASE_PRODUCTION_SERVER);
      await expect(runtimeConfig.generateBuildId()).resolves.toBe(expectedReleaseId);
      expect(process.env.NEXT_PUBLIC_GIT_HASH).toBe(expectedReleaseId);
      expect(process.env.SENTRY_RELEASE).toBe(expectedReleaseId);
      expect(gitProbe).not.toHaveBeenCalled();
    });

    it.each(["release/id", ""])(
      "rejects a malformed server release artifact %j",
      async (releaseId) => {
        clearDeploymentId();
        vi.stubEnv("NODE_ENV", "production");
        const gitProbe = vi.fn<() => string>(() => "local123");
        vi.doMock("node:child_process", () => ({ execFileSync: gitProbe }));
        vi.doMock("node:fs", () => ({ realpathSync, readFileSync: () => releaseId }));

        await expect(loadNextConfig(PHASE_PRODUCTION_SERVER)).rejects.toThrow(
          "[next.config] build-time .next/RELEASE_ID may contain only letters, numbers, hyphens, and underscores.",
        );
        expect(gitProbe).not.toHaveBeenCalled();
      },
    );

    it("fails closed when the image carries only .next/BUILD_ID", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "production");
      vi.doMock("node:child_process", () => ({ execFileSync: () => execFileSync("git-missing") }));
      vi.doMock("node:fs", () => ({
        readFileSync: (filePath: unknown) =>
          String(filePath).endsWith(".next/BUILD_ID")
            ? "build-TfctsWXpff2fKS\n"
            : missingFile(String(filePath)),
      }));
      await expect(loadNextConfig(PHASE_PRODUCTION_SERVER)).rejects.toThrow(
        "Production requires NEXT_DEPLOYMENT_ID, local git HEAD, or a build-time .next/RELEASE_ID",
      );
    });
    it("keeps production builds fail-closed without an explicit or Git identity", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "production");
      vi.doMock("node:child_process", () => ({ execFileSync: () => execFileSync("git-missing") }));
      vi.doMock("node:fs", () => ({ readFileSync: () => "stale-build" }));
      await expect(loadNextConfig()).rejects.toThrow("Production builds require");
    });
  });
  describe("public static asset cache policy", () => {
    it("keeps development responses free of asset cache headers", async () => {
      clearDeploymentId();
      vi.stubEnv("NODE_ENV", "development");
      const nextConfig = await loadNextConfig();
      await expect(nextConfig.headers()).resolves.toEqual([]);
    });
    it("sets browser and CDN TTLs for public assets without immutable", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_DEPLOYMENT_ID", "release_2026-08-21");
      const nextConfig = await loadNextConfig();
      const headerRules = await nextConfig.headers();
      const publicAssetSources = [
        "/images/:path*",
        "/fonts/:path*",
        "/scripts/:path*",
        "/favicon.ico",
        "/apple-touch-icon.png",
        "/apple-touch-icon-precomposed.png",
      ];
      // Beyond the public assets: the font CORS rule and the sitemap's noindex rule.
      expect(headerRules).toHaveLength(publicAssetSources.length + 2);
      for (const source of publicAssetSources) {
        const rule = headerRules.find((entry) => entry.source === source);
        if (!rule) throw new Error(`missing cache header rule for ${source}`);
        const headers = Object.fromEntries(rule.headers.map(({ key, value }) => [key, value]));
        expect(headers["Cache-Control"]).toBe("public, max-age=14400");
        expect(headers["Cache-Control"]).not.toContain("immutable");
        expect(headers["CDN-Cache-Control"]).toBe("public, max-age=86400");
      }
    });
    it("lets a copy of the page rendered from another origin load fonts and images", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_DEPLOYMENT_ID", "release_2026-08-21");
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://williamcallahan.com");
      const nextConfig = await loadNextConfig();
      const headerRules = await nextConfig.headers();
      const fontRule = headerRules.find((entry) => entry.source === "/_next/static/media/:path*");
      expect(fontRule?.headers).toEqual([{ key: "Access-Control-Allow-Origin", value: "*" }]);
      expect(nextConfig.images?.path).toBe("https://williamcallahan.com/_next/image");
    });
    it("keeps the sitemap itself out of search results", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("NEXT_DEPLOYMENT_ID", "release_2026-08-21");
      const nextConfig = await loadNextConfig();
      const headerRules = await nextConfig.headers();
      const sitemapRule = headerRules.find((entry) => entry.source === "/sitemap.xml");
      expect(sitemapRule?.headers).toEqual([{ key: "X-Robots-Tag", value: "noindex" }]);
    });
    it("permanently redirects renamed and WordPress-era URLs to their current pages", async () => {
      const nextConfig = await loadNextConfig();
      const redirects = await nextConfig.redirects();
      expect(redirects).toEqual(
        expect.arrayContaining([
          {
            source: "/blog/how-to-add-a-symlink-file",
            destination: "/blog/how-to-add-a-symlink-file-from-one-to-another",
            permanent: true,
          },
          { source: "/projects/aventurevc", destination: "/projects/aventure-vc", permanent: true },
          {
            source: "/the-dangers-of-proximity-signaling-in-venture-capital",
            destination: "/blog/proximity-bias-in-venture-capital",
            permanent: true,
          },
        ]),
      );
    });
    it("guards public asset and feed paths against edge-stored error responses", () => {
      interface CacheRule {
        expression: string;
        action_parameters: {
          edge_ttl: {
            mode: string;
            default?: number;
            status_code_ttl?: { status_code_range: { from: number; to: number }; value: number }[];
          };
          browser_ttl: { mode: string };
        };
      }
      const config = JSON.parse(readFileSync("infra/cloudflare/cache-rules.json", "utf8")) as {
        rules: CacheRule[];
      };
      const publicAssets = config.rules.find((rule) => rule.expression.includes('"/images/"'));
      const feeds = config.rules.find((rule) => rule.expression.includes('"/feed.xml"'));
      expect(publicAssets).toBeDefined();
      expect(feeds).toBeDefined();
      for (const token of [
        '"/images/"',
        '"/fonts/"',
        '"/scripts/"',
        '"/favicon.ico"',
        '"/apple-touch-icon.png"',
        '"/apple-touch-icon-precomposed.png"',
      ]) {
        expect(publicAssets?.expression).toContain(token);
      }
      expect(feeds?.expression).toContain('"/sitemap.xml"');
      expect(publicAssets?.action_parameters.edge_ttl.mode).toBe("respect_origin");
      expect(feeds?.action_parameters.edge_ttl.mode).toBe("override_origin");
      expect(feeds?.action_parameters.edge_ttl.default).toBe(3600);
      for (const rule of [publicAssets, feeds]) {
        expect(rule?.action_parameters.edge_ttl.status_code_ttl).toContainEqual({
          status_code_range: { from: 400, to: 599 },
          value: -1,
        });
        expect(rule?.action_parameters.browser_ttl.mode).toBe("respect_origin");
      }
    });
    it("declares Cloudflare Workers static-asset CORS and cache policies in public/_headers", () => {
      const rules = new Map<string, Map<string, string[]>>();
      let currentPattern = "";
      for (const rawLine of readFileSync("public/_headers", "utf8").split(/\r?\n/)) {
        if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
        if (!/^\s/.test(rawLine)) {
          currentPattern = rawLine.trim();
          rules.set(currentPattern, new Map());
          continue;
        }
        const colonIndex = rawLine.indexOf(":");
        if (!currentPattern || colonIndex <= 0) {
          throw new Error(`Invalid header line in public/_headers: ${rawLine}`);
        }
        const name = rawLine.slice(0, colonIndex).trim().toLowerCase();
        const headerVal = rawLine.slice(colonIndex + 1).trim();
        const ruleHeaders = rules.get(currentPattern);
        const existing = ruleHeaders?.get(name) ?? [];
        existing.push(headerVal);
        ruleHeaders?.set(name, existing);
      }

      const nextStaticHeaders = rules.get("/_next/static/*");
      expect(nextStaticHeaders?.get("cache-control")).toEqual([
        "public, max-age=31536000, immutable",
      ]);
      expect(nextStaticHeaders?.has("access-control-allow-origin")).toBe(false);

      const mediaHeaders = rules.get("/_next/static/media/*");
      expect(mediaHeaders?.get("access-control-allow-origin")).toEqual(["*"]);
      // Workers Static Assets comma-joins duplicate header names across overlapping rules.
      expect(mediaHeaders?.has("cache-control")).toBe(false);

      for (const pattern of [
        "/images/*",
        "/fonts/*",
        "/scripts/*",
        "/favicon.ico",
        "/apple-touch-icon.png",
        "/apple-touch-icon-precomposed.png",
      ]) {
        const assetHeaders = rules.get(pattern);
        expect(assetHeaders?.get("cache-control")).toEqual(["public, max-age=14400"]);
        expect(assetHeaders?.get("cdn-cache-control")).toEqual(["public, max-age=86400"]);
      }
      expect(rules.get("/fonts/*")?.get("access-control-allow-origin")).toEqual(["*"]);
    });
  });
  describe("copied-HTML snapshot support", () => {
    function createMockHeadSandbox(protocol: string, hasExistingBase = false) {
      const prependedBases: { tagName: string; href: string }[] = [];
      const head = {
        prepend: (el: { tagName: string; href: string }) => {
          prependedBases.push(el);
        },
      };
      const sandbox: Record<string, unknown> = {
        location: { protocol },
        document: {
          head,
          querySelector: (selector: string) =>
            selector === "base" && (hasExistingBase || prependedBases.length > 0)
              ? { tagName: "BASE" }
              : null,
          createElement: (tagName: string) => ({ tagName: tagName.toUpperCase(), href: "" }),
        },
      };
      sandbox.window = sandbox;
      sandbox.self = sandbox;
      return { sandbox, prependedBases };
    }

    it("normalizes HTTP(S) site origins and rejects unsupported protocols", () => {
      expect(resolveCopiedHtmlSiteOrigin()).toBe("https://williamcallahan.com");
      expect(resolveCopiedHtmlSiteOrigin("https://dev.williamcallahan.com/path/")).toBe(
        "https://dev.williamcallahan.com",
      );
      expect(() => resolveCopiedHtmlSiteOrigin("javascript:alert(1)")).toThrow(
        "Expected http(s) site origin",
      );
    });

    it.each(["https:", "http:"])(
      "does nothing on normal %s origins so Next.js hydration runs unchanged",
      (protocol) => {
        const { sandbox, prependedBases } = createMockHeadSandbox(protocol);
        vm.runInNewContext(buildCopiedHtmlSnapshotScript("https://williamcallahan.com"), sandbox);
        expect(prependedBases).toHaveLength(0);
        expect(sandbox.webpackChunk_N_E).toBeUndefined();
        expect(sandbox.TURBOPACK).toBeUndefined();
      },
    );

    it("adds a base URL and absorbs webpack and Turbopack chunk queues on about:blank", () => {
      const { sandbox, prependedBases } = createMockHeadSandbox("about:");
      sandbox.executed = false;
      sandbox.iterated = false;
      sandbox.reassigned = false;

      vm.runInNewContext(buildCopiedHtmlSnapshotScript("https://williamcallahan.com"), sandbox);
      expect(prependedBases).toEqual([{ tagName: "BASE", href: "https://williamcallahan.com/" }]);

      vm.runInNewContext(
        `
        "use strict";
        (self.webpackChunk_N_E = self.webpackChunk_N_E || []).push([
          [999],
          {},
          function () { executed = true; }
        ]);
        var queue = (self.webpackChunk_N_E = self.webpackChunk_N_E || []);
        queue.forEach(function () { iterated = true; });
        queue.push = function () { reassigned = true; return 1; };
        (self.webpackChunk_N_E = self.webpackChunk_N_E || []).push([
          [1000],
          {},
          function () { executed = true; }
        ]);
        (self.TURBOPACK = self.TURBOPACK || []).push(["chunk.js", function () { executed = true; }]);
      `,
        sandbox,
      );

      expect(sandbox.executed).toBe(false);
      expect(sandbox.iterated).toBe(false);
      expect(sandbox.reassigned).toBe(false);
    });

    it("keeps an existing base element intact on non-HTTP(S) documents", () => {
      const { sandbox, prependedBases } = createMockHeadSandbox("about:", true);
      vm.runInNewContext(buildCopiedHtmlSnapshotScript("https://williamcallahan.com"), sandbox);
      expect(prependedBases).toHaveLength(0);
    });
  });
});
