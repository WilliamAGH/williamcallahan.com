import { describe, expect, it, vi } from "vitest";
import {
  PLACEMENT_MARKER_HEADER,
  isEligibleForOriginPlacement,
  routeWithOriginPlacement,
} from "@/lib/worker-placement.mjs";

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

  const answerAfter =
    (body: string, delayMs: number, status = 200) =>
    () =>
      new Promise<Response>((resolve) => {
        setTimeout(() => resolve(new Response(body, { status })), delayMs);
      });

  it.each([
    { name: "home finishes shortly after the delay", home: 30, local: 200, expected: "home" },
    { name: "home stays silent", home: 5_000, local: 20, expected: "cloudflare" },
  ])("answers with whichever finishes first when $name", async ({ home, local, expected }) => {
    const res = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/api/search/all?q=x"),
      { ORIGIN_LINK: { fetch: answerAfter("home", home) } },
      {},
      { fetch: answerAfter("cloudflare", local) },
      10,
    );

    expect(await res.text()).toBe(expected);
    expect(res.headers.get("x-wc-placement")).toBe(expected);
  });

  it("waits for a slow home answer rather than returning a local server error", async () => {
    const res = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/api/bookmarks"),
      { ORIGIN_LINK: { fetch: answerAfter("home", 60) } },
      {},
      { fetch: answerAfter("broken", 5, 500) },
      10,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("home");
  });

  it("returns the local answer when home fails after the delay", async () => {
    const res = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/blog"),
      { ORIGIN_LINK: { fetch: answerAfter("down", 30, 503) } },
      {},
      { fetch: answerAfter("local 500", 5, 500) },
      10,
    );

    expect(res.status).toBe(500);
    expect(res.headers.get("x-wc-placement")).toBe("cloudflare");
  });

  it("stops waiting for a silent home once the local attempt has failed", async () => {
    const neverAnswers = () => new Promise<Response>(() => {});
    const route = (local: () => Promise<Response>) =>
      routeWithOriginPlacement(
        new Request("https://williamcallahan.com/blog"),
        { ORIGIN_LINK: { fetch: neverAnswers } },
        {},
        { fetch: local },
        10,
        60,
      );

    const failed = await route(answerAfter("unavailable", 5, 503));
    expect(failed.status).toBe(503);
    await expect(route(() => Promise.reject(new Error("local crashed")))).rejects.toThrow(
      "local crashed",
    );
  });

  it("serves locally without error when ORIGIN_LINK is not bound", async () => {
    const localFetch = vi.fn<() => Promise<Response>>(
      async () => new Response("direct-home", { status: 200 }),
    );
    const res = await routeWithOriginPlacement(
      new Request("https://williamcallahan.com/"),
      {},
      {},
      { fetch: localFetch },
    );
    expect(await res.text()).toBe("direct-home");
    expect(localFetch).toHaveBeenCalledTimes(1);
  });
});
