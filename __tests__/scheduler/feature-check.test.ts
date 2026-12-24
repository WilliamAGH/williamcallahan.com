/**
 * Live Feature Check Tests
 * @description The Grafana alert counts "[FeatureCheck] <feature> passed" lines, so a feature
 * that is down must never log one, and one broken feature must not hide the other.
 * @vitest-environment node
 */

import { runFeatureChecks } from "../../scheduler/lib/feature-check";

const SEARCH_ROW = { id: "1", type: "page", title: "Row", url: "/", score: 1 };
const ANSWER = 'event: done\ndata: {"message":"Hi there"}\n\n';

function stubSite({ rows = [SEARCH_ROW], chat = new Response(ANSWER) } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/search/all") return Promise.resolve(Response.json({ results: rows }));
      if (pathname === "/api/ai/token") {
        return Promise.resolve(Response.json({ token: "t", expiresAt: new Date().toISOString() }));
      }
      return Promise.resolve(chat);
    }),
  );
}

async function passedFeatures(): Promise<string[]> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await runFeatureChecks();
  return lines
    .map((line) => /\[FeatureCheck\] (\w+) passed/.exec(line)?.[1])
    .filter((feature) => feature !== undefined)
    .toSorted();
}

describe("runFeatureChecks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports both features when search finds rows and chat finishes an answer", async () => {
    stubSite();
    expect(await passedFeatures()).toEqual(["chat", "search"]);
  });

  it.each([
    ["the site refuses it", new Response("busy", { status: 503 })],
    ["the stream reports an error", new Response('event: error\ndata: {"error":"down"}\n\n')],
    ["the answer never finishes", new Response(": open\n\n")],
    ["the answer is empty", new Response('event: done\ndata: {"message":" "}\n\n')],
  ])("does not report chat when %s", async (_reason, chat) => {
    stubSite({ chat });
    expect(await passedFeatures()).toEqual(["search"]);
  });

  it("does not report search when it finds nothing", async () => {
    stubSite({ rows: [] });
    expect(await passedFeatures()).toEqual(["chat"]);
  });
});
