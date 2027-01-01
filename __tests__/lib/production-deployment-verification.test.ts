// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
  fetchStaticAsset,
  parseSmokeTestArguments,
  validateAdvertisedStaticAssets,
} from "../../scripts/smoke-test-production";

function responseAt(url: string, body: string, contentType: string): Response {
  const response = new Response(body, { headers: { "content-type": contentType } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}
function investmentResponses(releaseId: string): Response[] {
  const html = `<h1>Investment Portfolio</h1><link rel="stylesheet" href="/_next/static/chunks/app.css?dpl=${releaseId}"><script src="/_next/static/chunks/app.js?dpl=${releaseId}"></script>`;
  return Array.from({ length: 5 }, () => new Response(html));
}
describe("Production deployment verification", () => {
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
      ] as const) {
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
