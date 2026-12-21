import { describe, expect, it, vi } from "vitest";
import {
  PLACEMENT_MARKER_HEADER,
  isEligibleForOriginPlacement,
  routeWithOriginPlacement,
} from "@/lib/worker-placement";

describe("worker-placement", () => {
  it("treats GET/HEAD page requests as eligible and skips POST, static assets, and marked requests", () => {
    expect(isEligibleForOriginPlacement(new Request("https://williamcallahan.com/blog"))).toBe(
      true,
    );
    expect(
      isEligibleForOriginPlacement(new Request("https://williamcallahan.com/", { method: "HEAD" })),
    ).toBe(true);
    expect(
      isEligibleForOriginPlacement(
        new Request("https://williamcallahan.com/api/chat", { method: "POST" }),
      ),
    ).toBe(false);
    expect(
      isEligibleForOriginPlacement(new Request("https://williamcallahan.com/_next/static/app.js")),
    ).toBe(false);
    expect(
      isEligibleForOriginPlacement(
        new Request("https://williamcallahan.com/", {
          headers: { [PLACEMENT_MARKER_HEADER]: "1" },
        }),
      ),
    ).toBe(false);
  });

  it("serves from ORIGIN_LINK first and sets home placement header", async () => {
    const localFetch = vi.fn<() => Promise<Response>>(
      async () => new Response("local", { status: 200 }),
    );
    const originFetch = vi.fn<(req: Request) => Promise<Response>>(async (req: Request) => {
      expect(req.headers.get(PLACEMENT_MARKER_HEADER)).toBe("1");
      return new Response("home", { status: 200 });
    });

    const res = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/"),
      { ORIGIN_LINK: { fetch: originFetch } },
      {},
      { fetch: localFetch },
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("home");
    expect(res.headers.get("x-wc-placement")).toBe("home");
    expect(localFetch).not.toHaveBeenCalled();
  });

  it("falls back to Worker-local execution on 503 or transport failure", async () => {
    const localFetch = vi.fn<() => Promise<Response>>(
      async () => new Response("cf-fallback", { status: 200 }),
    );
    const res503 = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/"),
      { ORIGIN_LINK: { fetch: async () => new Response("down", { status: 503 }) } },
      {},
      { fetch: localFetch },
    );
    expect(res503.status).toBe(200);
    expect(await res503.text()).toBe("cf-fallback");
    expect(res503.headers.get("x-wc-placement")).toBe("cloudflare");

    const resErr = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/"),
      {
        ORIGIN_LINK: {
          fetch: async () => {
            throw new Error("connection reset");
          },
        },
      },
      {},
      { fetch: localFetch },
    );
    expect(resErr.status).toBe(200);
    expect(resErr.headers.get("x-wc-placement")).toBe("cloudflare");
    expect(localFetch).toHaveBeenCalledTimes(2);
  });

  it("never calls ORIGIN_LINK when HOME_WORKER is set (prevents recursion)", async () => {
    const originFetch = vi.fn<() => Promise<Response>>(async () => new Response("should-not-run"));
    const localFetch = vi.fn<() => Promise<Response>>(
      async () => new Response("direct-home", { status: 200 }),
    );
    const res = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/"),
      { HOME_WORKER: "1", ORIGIN_LINK: { fetch: originFetch } },
      {},
      { fetch: localFetch },
    );
    expect(await res.text()).toBe("direct-home");
    expect(originFetch).not.toHaveBeenCalled();
  });
});
