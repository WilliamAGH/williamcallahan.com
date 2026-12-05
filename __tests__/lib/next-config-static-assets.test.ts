// @vitest-environment node
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";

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
  });
});
