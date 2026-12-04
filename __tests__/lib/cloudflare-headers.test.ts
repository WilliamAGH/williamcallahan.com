// @vitest-environment node
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { requireCloudflareHeaders } from "@/lib/utils/api-utils";
import { getClientIp, validateCloudflareHeaders } from "@/lib/utils/request-utils";
import { GET as getIp } from "@/app/api/ip/route";
import { config as proxyConfig, proxy } from "@/proxy";
import {
  fetchStaticAsset,
  parseSmokeTestArguments,
  validateAdvertisedStaticAssets,
} from "../../scripts/smoke-test-production";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import { NextRequest, NextResponse } from "next/server";

const originalRewrite = Object.getOwnPropertyDescriptor(NextResponse, "rewrite");
const clearDeploymentId = () => Reflect.deleteProperty(process.env, "NEXT_DEPLOYMENT_ID");
const createRewriteResponse: typeof NextResponse.rewrite = (destination, init) => {
  const response = NextResponse.next(init);
  response.headers.set("x-middleware-rewrite", destination.toString());
  return response;
};
function createProxyRequest(url: string, method: "GET" | "POST"): NextRequest {
  const request = new NextRequest(url, { method });
  Object.defineProperty(request, "nextUrl", { value: new URL(url) });
  Object.defineProperty(request, "signal", { value: new AbortController().signal });
  return request;
}
async function loadNextConfig(phase = PHASE_PRODUCTION_BUILD) {
  vi.resetModules();
  vi.doMock("@sentry/nextjs/config", () => ({
    withSentryConfig: <T>(nextConfig: T): T => nextConfig,
  }));
  const configPath = "../../next.config";
  const configModule = await import(configPath);
  return configModule.default(phase);
}
function responseAt(url: string, body: string, contentType: string): Response {
  const response = new Response(body, { headers: { "content-type": contentType } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}
function investmentResponses(releaseId: string): Response[] {
  const html = `<h1>Investment Portfolio</h1><link rel="stylesheet" href="/_next/static/chunks/app.css?dpl=${releaseId}"><script src="/_next/static/chunks/app.js?dpl=${releaseId}"></script>`;
  return Array.from({ length: 5 }, () => new Response(html));
}
describe("Cloudflare header enforcement", () => {
  const ORIGINAL_ENV = { ...process.env };
  beforeEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
    Object.defineProperty(NextResponse, "rewrite", {
      configurable: true,
      value: createRewriteResponse,
    });
  });

  afterEach(() => {
    if (originalRewrite) Object.defineProperty(NextResponse, "rewrite", originalRewrite);
    else if (!Reflect.deleteProperty(NextResponse, "rewrite")) {
      throw new Error("Could not remove NextResponse.rewrite test implementation");
    }
    for (const id of ["@sentry/nextjs/config", "node:child_process", "node:fs"]) vi.doUnmock(id);
    vi.resetModules();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
  });
  it("validates when cf-ray and cf-connecting-ip are present", () => {
    const headers = new Headers({
      "cf-ray": "1234abcd",
      "cf-connecting-ip": "203.0.113.5",
      "x-forwarded-for": "173.245.48.1",
    });
    const validation = validateCloudflareHeaders(headers);
    expect(validation.isValid).toBe(true);
    expect(validation.reasons).toEqual([]);
  });
  it("prefers and normalizes the Cloudflare connecting IP", () => {
    const headers = new Headers({
      "cf-connecting-ip": "203.0.113.5, 10.0.0.1",
      "true-client-ip": "198.51.100.2",
      "x-forwarded-for": "192.0.2.3, 173.245.48.1",
    });
    expect(getClientIp(headers)).toBe("203.0.113.5");
  });
  it("recognizes Cloudflare IPv6 peers", () => {
    const headers = new Headers({
      "cf-ray": "1234abcd",
      "cf-connecting-ip": "2001:db8::5",
      "x-forwarded-for": "2606:4700::1",
    });
    expect(getClientIp(headers)).toBe("2001:db8::5");
    expect(validateCloudflareHeaders(headers).isValid).toBe(true);
  });
  it.each([
    ["173.245.63.255", true],
    ["173.245.64.0", false],
    ["2a06:98c7:ffff:ffff:ffff:ffff:ffff:ffff", true],
    ["2a06:98c8::1", false],
  ])("applies Cloudflare subnet boundaries for %s", (peerIp, isTrusted) => {
    const headers = new Headers({
      "cf-ray": "1234abcd",
      "cf-connecting-ip": "203.0.113.5",
      "x-forwarded-for": peerIp,
    });
    expect(validateCloudflareHeaders(headers).isValid).toBe(isTrusted);
    expect(getClientIp(headers)).toBe(isTrusted ? "203.0.113.5" : peerIp);
  });
  it("uses the direct peer instead of forged Cloudflare headers", () => {
    const headers = new Headers({
      "cf-ray": "forged",
      "cf-connecting-ip": "203.0.113.5",
      "true-client-ip": "198.51.100.2",
      "x-forwarded-for": "192.0.2.3, 203.0.113.198",
    });
    expect(getClientIp(headers)).toBe("203.0.113.198");
    expect(validateCloudflareHeaders(headers).reasons).toContain("untrusted_proxy");
  });
  it.each([
    [{ "cf-connecting-ip": "203.0.113.5", "x-forwarded-for": "173.245.48.1" }, "missing_cf_ray"],
    [
      { "cf-ray": "1234abcd", "cf-connecting-ip": "not-an-ip", "x-forwarded-for": "173.245.48.1" },
      "invalid_cf_ip",
    ],
  ])("flags invalid Cloudflare headers: %s", (input, reason) => {
    const headers = new Headers(input);
    const validation = validateCloudflareHeaders(headers);
    expect(validation.isValid).toBe(false);
    expect(validation.reasons).toContain(reason);
  });
  it("skips enforcement outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEPLOYMENT_ENV", "development");
    vi.stubEnv("API_BASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    const headers = new Headers();
    const response = requireCloudflareHeaders(headers, { route: "/api/ai/token" });
    expect(response).toBeNull();
  });
  it("blocks when headers are missing in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    process.env.API_BASE_URL = "https://williamcallahan.com";
    const headers = new Headers();
    const response = requireCloudflareHeaders(headers, { route: "/api/ai/token" });
    expect(response?.status).toBe(403);
  });
  it("allows direct-origin IP responses without Cloudflare headers", async () => {
    const request = new NextRequest("https://origin.example/api/ip", {
      headers: { "x-forwarded-for": "203.0.113.198" },
    });
    const response = await getIp(request);
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("203.0.113.198");
  });
  it.each([
    ["/stats/script.js", true],
    ["/api/send", true],
    ["/_next/static/chunks/app.js", false],
  ])("matches %s for same-origin Umami delivery", (path, shouldMatch) => {
    expect(
      unstable_doesMiddlewareMatch({
        config: proxyConfig,
        url: `https://williamcallahan.com${path}`,
      }),
    ).toBe(shouldMatch);
  });
  it("disables retired analytics event ingestion without an upstream request", async () => {
    const response = await proxy(
      createProxyRequest("https://williamcallahan.com/api/send?event=pageview", "POST"),
    );
    expect(response.status).toBe(410);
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
  describe("production deployment verification", () => {
    const baseUrl = "https://williamcallahan.com";
    const releaseId = "release_2026-07-13";
    const scriptUrl = `${baseUrl}/_next/static/chunks/app.js?dpl=release-123`;
    it("accepts converged HTML and redirect-free exact nonempty script and stylesheet assets", async () => {
      let redirect: RequestRedirect | undefined;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
        redirect = options?.redirect;
        return responseAt(url.toString(), "console.log('release')", "application/javascript");
      });
      try {
        await fetchStaticAsset(scriptUrl);
      } finally {
        fetchSpy.mockRestore();
      }
      expect(redirect).toBe("error");
      const fetchAsset = vi.fn<(url: string) => Promise<Response>>(async (url) =>
        url.includes(".css?")
          ? responseAt(url, "body{margin:0}", "text/css; charset=utf-8")
          : responseAt(url, "console.log('release')", "application/javascript; charset=utf-8"),
      );
      await expect(
        validateAdvertisedStaticAssets(
          investmentResponses(releaseId),
          baseUrl,
          releaseId,
          fetchAsset,
        ),
      ).resolves.toBe(true);
      expect(fetchAsset).toHaveBeenCalledTimes(2);
      expect(
        parseSmokeTestArguments(["williamcallahan.com", `--expected-release-id=${releaseId}`])
          ?.expectedReleaseId,
      ).toBe(releaseId);
      expect(
        parseSmokeTestArguments([
          "williamcallahan.com",
          "token",
          `--expected-release-id=${releaseId}`,
        ])?.authToken,
      ).toBe("token");
      expect(
        parseSmokeTestArguments(["williamcallahan.com", "--expected-release-id="]),
      ).toBeUndefined();
      expect(
        parseSmokeTestArguments([
          "--",
          "williamcallahan.com",
          `--expected-release-id=${releaseId}`,
        ]),
      ).toEqual({
        authToken: undefined,
        baseUrl: "https://williamcallahan.com",
        expectedReleaseId: releaseId,
      });
    });
    it("rejects wrong, skewed, scriptless, and unstyled release HTML", async () => {
      const fetchAsset = async (url: string) =>
        url.includes(".css?")
          ? responseAt(url, "body{margin:0}", "text/css")
          : responseAt(url, "export {};", "application/javascript");
      await expect(
        validateAdvertisedStaticAssets(
          investmentResponses(releaseId),
          baseUrl,
          "other",
          fetchAsset,
        ),
      ).resolves.toBe(false);
      await expect(
        validateAdvertisedStaticAssets(
          [...investmentResponses(releaseId), ...investmentResponses("different-release")],
          baseUrl,
          releaseId,
          fetchAsset,
        ),
      ).resolves.toBe(false);
      const scriptless = investmentResponses(releaseId).slice(0, 4);
      scriptless.push(new Response("<h1>Investment Portfolio</h1>"));
      await expect(
        validateAdvertisedStaticAssets(scriptless, baseUrl, releaseId, fetchAsset),
      ).resolves.toBe(false);
      for (const [url, body, contentType] of [
        [`${baseUrl}/login`, "export {};", "application/javascript"],
        [scriptUrl, "<html>login</html>", "text/html"],
        [scriptUrl, "", "application/javascript"],
        [`${baseUrl}/_next/static/chunks/app.css?dpl=${releaseId}`, "Not Found", "text/plain"],
      ]) {
        await expect(
          validateAdvertisedStaticAssets(
            investmentResponses(releaseId),
            baseUrl,
            releaseId,
            async () => responseAt(url, body, contentType),
          ),
        ).resolves.toBe(false);
      }
    });
    it("validates cache-rule defaults, ranges, uniqueness, and nonempty rules before deployment", () => {
      const validationScript = `
        import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import Ajv from "ajv";
        import { validateCacheRulesConfig } from "./scripts/deploy-cf-cache-rules.node.mjs";
        const schema = JSON.parse(readFileSync("./infra/cloudflare/cache-rules.schema.json", "utf8"));
        assert.equal(new Ajv().validateSchema(schema), true);
        const readConfig = () => JSON.parse(readFileSync("./infra/cloudflare/cache-rules.json", "utf8"));
        const openRange = readConfig(); openRange.rules[1].action_parameters.edge_ttl.status_code_ttl[0].status_code_range = { from: 400 };
        const [invalidRange, missingDefault, invalidDefault, unknownProperty, duplicate] = Array.from({ length: 5 }, readConfig);
        invalidRange.rules[1].action_parameters.edge_ttl.status_code_ttl[0].status_code_range = { from: 599, to: 400 };
        delete missingDefault.rules[2].action_parameters.edge_ttl.default; invalidDefault.rules[2].action_parameters.edge_ttl.default = -1;
        unknownProperty.rules[0].action_parameters.edge_tll = {}; duplicate.rules[1].description = duplicate.rules[0].description;
        assert.throws(() => validateCacheRulesConfig({ rules: [] }));
        for (const config of [invalidRange, missingDefault, invalidDefault, unknownProperty]) assert.throws(() => validateCacheRulesConfig(config));
        assert.throws(() => validateCacheRulesConfig(duplicate), /rule descriptions must be unique/);
        assert.doesNotThrow(() => validateCacheRulesConfig(openRange));
      `;
      expect(() =>
        execFileSync("node", ["--input-type=module", "--eval", validationScript]),
      ).not.toThrow();
    });
  });
});
