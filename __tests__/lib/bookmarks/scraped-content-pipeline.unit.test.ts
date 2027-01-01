import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOOKMARKS_API_CONFIG } from "@/lib/constants";
import {
  type BookmarksApiContext,
  EmptyBookmarksApiResponseError,
  fetchAllPagesFromApi,
} from "@/lib/bookmarks/refresh-helpers";
import { normalizeBookmark, normalizeBookmarks } from "@/lib/bookmarks/normalize";
import { extractBookmarkAnalysisContext } from "@/lib/bookmarks/analysis/extract-context";
import { normalizeBookmarkTag } from "@/lib/bookmarks/utils";
import type { RawApiBookmark } from "@/types/schemas/bookmark";

vi.mock("cheerio", () => {
  const cheerio: unknown = createRequire(import.meta.url)("cheerio");
  if (!cheerio || typeof cheerio !== "object")
    throw new Error("Expected Cheerio's CommonJS exports");
  return cheerio;
});

function makeRawBookmark(id: string, htmlContent: string | null): RawApiBookmark {
  return {
    id,
    createdAt: "2026-02-26T01:00:00.000Z",
    modifiedAt: "2026-02-26T01:00:00.000Z",
    title: null,
    archived: false,
    favourited: false,
    taggingStatus: "success",
    summarizationStatus: "success",
    note: null,
    summary: null,
    tags: [],
    content: {
      type: "link",
      url: "https://example.com/article",
      title: "Example title",
      description: "Example description",
      htmlContent,
      imageUrl: null,
      imageAssetId: null,
      screenshotAssetId: null,
      favicon: null,
      crawledAt: "2026-02-26T01:00:00.000Z",
      crawlStatus: "success",
      author: null,
      publisher: null,
      datePublished: null,
      dateModified: null,
    },
    assets: [],
  };
}

function createJsonResponse(payload: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as Response;
}

function createBookmarksApiContext(): BookmarksApiContext {
  return {
    apiUrl: "https://example.com/api/v1/lists/test-list/bookmarks",
    requestHeaders: {
      Accept: "application/json",
      Authorization: "Bearer token",
    },
  };
}

describe("Scraped content pipeline", () => {
  it("keeps a summary-only bookmark from becoming source evidence for analysis", () => {
    const raw = makeRawBookmark("summary-only", null);
    const normalized = normalizeBookmark(
      {
        ...raw,
        content: { ...raw.content, description: null },
        summary: "A free ebook available online.",
      },
      0,
    );
    if (!normalized) throw new Error("expected the bookmark to normalize");
    expect(normalized.description).toBe("A free ebook available online.");
    expect(extractBookmarkAnalysisContext(normalized).description).toBeNull();
    expect(
      extractBookmarkAnalysisContext({ ...normalized, ogDescription: "A members-only article" })
        .description,
    ).toBe("A members-only article");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("normalizes HTML to clean text and strips raw HTML before persistence", () => {
    const normalized = normalizeBookmark(
      makeRawBookmark(
        "bookmark-1",
        "<div><p>Hello <strong>world</strong>.</p><p>Second paragraph.</p></div>",
      ),
      0,
    );

    expect(normalized).not.toBeNull();
    expect(normalized?.scrapedContentText).toContain("Hello");
    expect(normalized?.scrapedContentText).toContain("world");
    expect(normalized?.scrapedContentText).toContain("Second paragraph");
    // Raw HTML is not carried to the persisted content object
    expect(normalized?.content).not.toHaveProperty("htmlContent");
  });

  it("normalizes special-character tag slugs through the canonical builder", () => {
    const rawBookmark = makeRawBookmark("bookmark-special-tag", null);
    rawBookmark.tags = [{ id: "tag-ai-ml", name: "AI & ML", attachedBy: "user" }];

    expect(normalizeBookmark(rawBookmark, 0)?.tags).toEqual([
      { id: "tag-ai-ml", name: "AI & ML", slug: "ai-and-ml", attachedBy: "user" },
    ]);
  });

  it("keeps a saved link without publishing a publisher challenge as article content", () => {
    const raw = makeRawBookmark(
      "blocked-source",
      "<title>Just a moment...</title><p>Enable JavaScript and cookies to continue</p>",
    );
    raw.content.title = "Just a moment...";
    raw.content.description = null;
    raw.content.screenshotAssetId = "challenge-screenshot";
    raw.summary = "This is a bot verification page; the actual article was not retrieved.";
    raw.note = "Read this research paper later.";

    const result = normalizeBookmark(raw, 0);

    expect(result?.title).toBe("Saved link from example.com");
    expect(result?.description).toContain("publisher returned an access challenge");
    expect(result?.summary).toBeNull();
    expect(result?.scrapedContentText).toBeUndefined();
    expect(result?.content?.crawlStatus).toBe("blocked");
    expect(result?.content?.screenshotAssetId).toBeUndefined();
    expect(result?.note).toBe("Read this research paper later.");
    expect(result?.url).toBe(raw.content.url);
  });

  it("preserves the user's title when the publisher returns a challenge", () => {
    const raw = makeRawBookmark("blocked-custom-title", null);
    raw.title = "A paper I want to read";
    raw.content.title = "Just a moment...";
    raw.summary = "The page shows a Cloudflare bot-verification screen.";

    const result = normalizeBookmark(raw, 0);

    expect(result?.title).toBe("A paper I want to read");
    expect(result?.content?.crawlStatus).toBe("blocked");
    expect(result?.summary).toBeNull();
  });

  it("does not reject an article discussing Cloudflare and browser verification", () => {
    const raw = makeRawBookmark(
      "article-about-challenges",
      "<p>Cloudflare browser verification is an access challenge. This article explains it.</p>",
    );
    raw.content.title = "Understanding browser verification";

    const result = normalizeBookmark(raw, 0);

    expect(result?.title).toBe("Understanding browser verification");
    expect(result?.content?.crawlStatus).toBe("success");
    expect(result?.scrapedContentText).toContain("This article explains it.");
  });

  it("canonicalizes string tags and replaces stale persisted tag slugs", () => {
    expect(normalizeBookmarkTag("AI & ML")).toEqual({
      id: "AI & ML",
      name: "AI & ML",
      slug: "ai-and-ml",
      color: undefined,
    });
    expect(
      normalizeBookmarkTag({
        id: "tag-ai-ml",
        name: "AI & ML",
        slug: "ai-&-ml",
        color: "blue",
      }),
    ).toEqual({ id: "tag-ai-ml", name: "AI & ML", slug: "ai-and-ml", color: "blue" });
  });

  it("drops raw bookmarks with an empty source URL before persistence", () => {
    const rawBookmark = makeRawBookmark("bookmark-empty-url", null);
    rawBookmark.content.url = "";

    expect(normalizeBookmark(rawBookmark, 0)).toBeNull();
  });

  it("aborts collection normalization when any bookmark has an invalid source URL", () => {
    const invalidBookmark = makeRawBookmark("bookmark-empty-url", null);
    invalidBookmark.content.url = "";

    expect(() =>
      normalizeBookmarks([makeRawBookmark("bookmark-valid", null), invalidBookmark]),
    ).toThrow("Refusing partial refresh");
  });

  it("requests includeContent=true on every paginated API fetch", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        createJsonResponse({
          bookmarks: [makeRawBookmark("bookmark-1", "<p>alpha</p>")],
          nextCursor: "next-cursor",
        }),
      )
      .mockResolvedValueOnce(
        createJsonResponse({
          bookmarks: [makeRawBookmark("bookmark-2", "<p>beta</p>")],
          nextCursor: null,
        }),
      );

    const result = await fetchAllPagesFromApi(createBookmarksApiContext());

    expect(result).toHaveLength(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      "https://example.com/api/v1/lists/test-list/bookmarks?includeContent=true",
    );
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      "https://example.com/api/v1/lists/test-list/bookmarks?cursor=next-cursor&includeContent=true",
    );
  });

  it("rejects an empty API response instead of returning an empty refresh dataset", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      createJsonResponse({ bookmarks: [], nextCursor: null }),
    );

    await expect(fetchAllPagesFromApi(createBookmarksApiContext())).rejects.toBeInstanceOf(
      EmptyBookmarksApiResponseError,
    );
  });

  it.each([
    ["timeout", new DOMException("The operation timed out", "TimeoutError")],
    ["network", new TypeError("fetch failed")],
  ])("retries a transient %s fetch failure once", async (_kind, failure) => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(
        createJsonResponse({
          bookmarks: [makeRawBookmark("bookmark-retried", "<p>recovered</p>")],
          nextCursor: null,
        }),
      );

    try {
      const resultPromise = fetchAllPagesFromApi(createBookmarksApiContext());
      await vi.runAllTimersAsync();

      await expect(resultPromise).resolves.toEqual([
        makeRawBookmark("bookmark-retried", "<p>recovered</p>"),
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        "[refreshBookmarksData] Retrying page (page=1 phase=fetch deadlineMs=10000 attempt=1)",
      );
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
    }
  });

  it.each([undefined, "25000"])("uses the bookmark API deadline %s", async (value) => {
    vi.stubEnv("BOOKMARKS_API_REQUEST_TIMEOUT_MS", value);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({ bookmarks: [makeRawBookmark("deadline", null)], nextCursor: null }),
    );
    await fetchAllPagesFromApi(createBookmarksApiContext());
    expect(timeout).toHaveBeenCalledWith(value === undefined ? 10_000 : 25_000);
  });

  it.each(["0", "-1", "1.5", "Infinity", "invalid", ""])(
    "rejects invalid bookmark API deadline %s",
    (value) => {
      vi.stubEnv("BOOKMARKS_API_REQUEST_TIMEOUT_MS", value);
      expect(() => BOOKMARKS_API_CONFIG.REQUEST_TIMEOUT_MS).toThrow(
        "BOOKMARKS_API_REQUEST_TIMEOUT_MS",
      );
    },
  );

  it("reports retry and timeout context without retaining the transport error", async () => {
    vi.useFakeTimers();
    vi.stubEnv("BOOKMARKS_API_REQUEST_TIMEOUT_MS", "10000");
    const marker = "synthetic-bookmark-transport-marker";
    const failure = new DOMException(`The operation timed out: ${marker}`, "TimeoutError");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const context = createBookmarksApiContext();
    context.apiUrl = "https://user:password@example.com/api/v1/bookmarks?token=private";
    const outcome = fetchAllPagesFromApi(context).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected terminal page error");
    expect(error.message).toContain("page=1 phase=fetch deadlineMs=10000 attempt=2");
    expect(error.message).toContain("request timed out");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(warning.mock.calls[0]?.[0]).toContain("attempt=1");
    expect(error.cause).toBeUndefined();
    const logged: unknown[][] = info.mock.calls.concat(warning.mock.calls);
    for (const output of [error.stack, ...logged.flat()]) {
      expect(String(output)).not.toMatch(/password|token=private|Bearer|example\.com|api\/v1/);
      expect(String(output)).not.toContain(marker);
    }
  });

  it.each([true, false])(
    "keeps body-read diagnostics safe after headers (timeout: %s)",
    async (timesOut) => {
      const marker = "synthetic-private-response-stream";
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (timesOut) deadline.abort(new DOMException(marker, "TimeoutError"));
            controller.error(new TypeError(marker));
          },
        },
        { highWaterMark: 0 },
      );
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(stream));

      const error = await fetchAllPagesFromApi(createBookmarksApiContext()).catch(
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw new Error("Expected terminal page error");
      expect(error.message).toContain("phase=response-body");
      expect(error.message).toContain(timesOut ? "request timed out" : "body read failed");
      expect(error.stack).not.toContain(marker);
      expect(error.cause).toBeUndefined();
    },
  );

  it.each([
    { status: 401, phase: "http", visible: "failed with status 401" },
    { status: 200, phase: "response-json", visible: "invalid JSON" },
  ])("reports $phase without exposing upstream diagnostics", async ({ status, phase, visible }) => {
    const marker = "synthetic-bookmark-bearer-marker";
    const context = createBookmarksApiContext();
    context.requestHeaders.Authorization = `Bearer ${marker}`;
    const body = status === 401 ? `Authorization: Bearer ${marker}` : `{"bookmark":"${marker}"`;
    const response = new Response(body, { status, statusText: marker });
    const readText = vi.spyOn(response, "text");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    const error: unknown = await fetchAllPagesFromApi(context).catch((reason: unknown) => reason);
    if (!(error instanceof Error)) throw new Error("Expected terminal page error");
    expect(error.message).toContain(`page=1 phase=${phase}`);
    expect(error.message).toContain(visible);
    expect(error.cause).toBeUndefined();
    expect(readText).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const logged: unknown[][] = info.mock.calls.concat(warning.mock.calls, stderr.mock.calls);
    for (const output of [error.stack, ...logged.flat()]) {
      expect(String(output)).not.toContain(marker);
    }
  });

  it("does not retry an HTTP response failure", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({}),
      text: async () => "service unavailable",
    } as Response);

    try {
      await expect(fetchAllPagesFromApi(createBookmarksApiContext())).rejects.toThrow(
        "failed with status 503",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("does not retry an invalid API response", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(createJsonResponse({ bookmarks: "not-an-array", nextCursor: null }));

    try {
      await expect(fetchAllPagesFromApi(createBookmarksApiContext())).rejects.toThrow(
        "Invalid bookmarks API response shape",
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
