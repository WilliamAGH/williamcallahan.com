// @vitest-environment node
import { requireCloudflareHeaders } from "@/lib/utils/api-utils";
import { getClientIp, validateCloudflareHeaders } from "@/lib/utils/request-utils";
import { GET as getIp } from "@/app/api/ip/route";
import { config as proxyConfig, proxy } from "@/proxy";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest, NextResponse } from "next/server";

const originalRewrite = Object.getOwnPropertyDescriptor(NextResponse, "rewrite");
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
  describe("native Cloudflare requests", () => {
    const contextSymbol = Symbol.for("__cloudflare-context__");
    let previousContext: PropertyDescriptor | undefined;

    beforeEach(() => {
      previousContext = Object.getOwnPropertyDescriptor(globalThis, contextSymbol);
      Object.defineProperty(globalThis, contextSymbol, {
        configurable: true,
        value: { cf: { colo: "SFO" }, env: {}, ctx: {} },
      });
      vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("API_BASE_URL", "https://williamcallahan.com");
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      if (previousContext) Object.defineProperty(globalThis, contextSymbol, previousContext);
      else if (!Reflect.deleteProperty(globalThis, contextSymbol)) {
        throw new Error("Could not remove Cloudflare test context");
      }
    });

    it("accepts provider headers without a proxy hop", () => {
      const headers = new Headers({
        "cf-ray": "1234abcd-SFO",
        "cf-connecting-ip": "203.0.113.5",
        "x-forwarded-for": "192.0.2.1",
      });
      expect(requireCloudflareHeaders(headers, { route: "/api/ai/token" })).toBeNull();
      expect(getClientIp(headers)).toBe("203.0.113.5");
    });

    it.each([
      [{ "cf-connecting-ip": "203.0.113.5" }, "missing_cf_ray"],
      [{ "cf-ray": "not a ray", "cf-connecting-ip": "203.0.113.5" }, "invalid_cf_ray"],
      [{ "cf-ray": "1234abcd", "true-client-ip": "203.0.113.5" }, "missing_cf_ip"],
      [{ "cf-ray": "1234abcd", "cf-connecting-ip": "not-an-ip" }, "invalid_cf_ip"],
    ])("rejects invalid provider headers: %s", (input, reason) => {
      const headers = new Headers(input);
      expect(validateCloudflareHeaders(headers).reasons).toContain(reason);
      expect(requireCloudflareHeaders(headers, { route: "/api/ai/token" })?.status).toBe(403);
    });

    it.each([undefined, {}, { colo: "" }])(
      "rejects a Worker without platform attestation: %s",
      (cf) => {
        Object.defineProperty(globalThis, contextSymbol, {
          configurable: true,
          value: { cf, env: {}, ctx: {} },
        });
        const headers = new Headers({
          "cf-ray": "1234abcd",
          "cf-connecting-ip": "203.0.113.5",
          "x-forwarded-for": "173.245.48.1",
        });
        expect(requireCloudflareHeaders(headers, { route: "/api/ai/token" })?.status).toBe(403);
        expect(getClientIp(headers, { fallback: "anonymous" })).toBe("anonymous");
      },
    );

    it("does not trust Node with a platform proxy context, env flag, or provider headers", () => {
      vi.stubGlobal("navigator", { userAgent: "Node.js/24" });
      vi.stubEnv("CLOUDFLARE_WORKER", "1");
      const headers = new Headers({ "cf-ray": "1234abcd", "cf-connecting-ip": "203.0.113.5" });
      expect(requireCloudflareHeaders(headers, { route: "/api/ai/token" })?.status).toBe(403);
    });
  });
  describe("tunnel connector peers", () => {
    const CF = { "cf-ray": "1234abcd", "cf-connecting-ip": "203.0.113.5" };
    const make = (xff: string, extra: Record<string, string> = CF) =>
      new Headers({ "x-forwarded-for": xff, ...extra });

    beforeEach(() => {
      vi.stubEnv("CLOUDFLARE_TUNNEL_CONNECTOR_IPS", "192.0.2.10, 198.51.100.0/28");
    });

    it("accepts 'visitor, connector' and 'connector' chains and returns CF-Connecting-IP", () => {
      for (const xff of ["203.0.113.5, 192.0.2.10", "192.0.2.10", "203.0.113.5, 198.51.100.7"]) {
        expect(validateCloudflareHeaders(make(xff)).isValid).toBe(true);
        expect(getClientIp(make(xff))).toBe("203.0.113.5");
      }
    });

    it("rejects a connector peer without Cloudflare headers", () => {
      const validation = validateCloudflareHeaders(make("203.0.113.5, 192.0.2.10", {}));
      expect(validation.isValid).toBe(false);
      expect(validation.reasons).toEqual(
        expect.arrayContaining(["missing_cf_ray", "missing_cf_ip"]),
      );
    });

    it("rejects a private peer that is not a configured connector", () => {
      expect(validateCloudflareHeaders(make("203.0.113.5, 192.0.2.99")).reasons).toContain(
        "untrusted_proxy",
      );
    });

    it("does not trust a client-supplied connector address earlier in the chain", () => {
      expect(validateCloudflareHeaders(make("192.0.2.10, 192.0.2.99")).reasons).toContain(
        "untrusted_proxy",
      );
    });

    it("keeps judging a Cloudflare edge peer against the ranges", () => {
      expect(validateCloudflareHeaders(make("173.245.48.1")).isValid).toBe(true);
    });

    it("rejects every request as untrusted when no connectors are configured", () => {
      vi.stubEnv("CLOUDFLARE_TUNNEL_CONNECTOR_IPS", "");
      expect(validateCloudflareHeaders(make("203.0.113.5, 192.0.2.10")).reasons).toContain(
        "untrusted_proxy",
      );
    });

    it("ignores malformed entries instead of throwing", () => {
      vi.stubEnv(
        "CLOUDFLARE_TUNNEL_CONNECTOR_IPS",
        "192.0.2.10/33,2001:db8::/129,192.0.2.1/8/8,192.0.2.2/x,bogus,192.0.2.10",
      );
      expect(() => validateCloudflareHeaders(make("203.0.113.5, 192.0.2.10"))).not.toThrow();
      expect(validateCloudflareHeaders(make("203.0.113.5, 192.0.2.10")).isValid).toBe(true);
      expect(validateCloudflareHeaders(make("203.0.113.5, 192.0.2.77")).isValid).toBe(false);
    });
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
});

describe("Cloudflare header rejection details", () => {
  it("names the peer and the proxy hops the rejection was judged on", () => {
    const validation = validateCloudflareHeaders(
      new Headers({
        "cf-ray": "1234abcd",
        "cf-connecting-ip": "203.0.113.5",
        "x-forwarded-for": "203.0.113.5, 173.245.48.1, 10.0.0.9",
      }),
    );
    expect(validation.reasons).toEqual(["untrusted_proxy"]);
    expect(validation.details.peerIp).toBe("10.0.0.9");
    expect(validation.details.forwardedHops).toBe("173.245.48.1,10.0.0.9");
  });
});
