/**
 * @file Integration tests for the search API endpoint
 * @description Tests GET /api/search/all for various queries and edge cases
 */

import { vi } from "vitest";
import { NextRequest, connection } from "next/server";
import { GET } from "@/app/api/search/all/route";
import { GET as getRelatedContent } from "@/app/api/related-content/route";
import { GET as getRelatedContentDebug } from "@/app/api/related-content/debug/route";
import type { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";
import type {
  findSimilarByEntity,
  sourceEmbeddingExists,
} from "@/lib/db/queries/cross-domain-similarity";
import type { hydrateRelatedContent } from "@/lib/db/queries/content-hydration";

const queryEmbeddingMocks = vi.hoisted(() => ({
  buildQueryEmbedding: vi.fn<typeof buildQueryEmbedding>().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db/queries/query-embedding", () => ({
  buildQueryEmbedding: queryEmbeddingMocks.buildQueryEmbedding,
}));

const relatedContentMocks = vi.hoisted(() => ({
  findSimilarByEntity: vi.fn<typeof findSimilarByEntity>().mockResolvedValue([]),
  sourceEmbeddingExists: vi.fn<typeof sourceEmbeddingExists>().mockResolvedValue(true),
  hydrateRelatedContent: vi.fn<typeof hydrateRelatedContent>().mockResolvedValue([]),
}));

// Headers is already available globally via polyfills.js

// Mock search functions to return empty arrays for test environment
// Note: [Blog] prefix is added by the aggregator, not by searchBlogPostsServerSide
vi.mock("@/lib/blog/server-search", () => ({
  searchBlogPostsServerSide: vi
    .fn<(typeof import("@/lib/blog/server-search"))["searchBlogPostsServerSide"]>()
    .mockResolvedValue([
      {
        id: "1",
        type: "blog-post",
        title: "Test Post 1",
        description: "Test description",
        url: "/blog/test-1",
        score: 1,
      },
      {
        id: "2",
        type: "blog-post",
        title: "Test Post 2",
        description: "Test description",
        url: "/blog/test-2",
        score: 0.8,
      },
    ]),
}));

vi.mock("@/lib/search/searchers/dynamic-searchers", () => ({
  searchBookmarks: vi
    .fn<(typeof import("@/lib/search/searchers/dynamic-searchers"))["searchBookmarks"]>()
    .mockResolvedValue([
      {
        id: "bm1",
        type: "bookmark",
        title: "Test Bookmark",
        description: "Test description",
        url: "/bookmarks/test",
        score: 0.7,
      },
    ]),
  searchBooks: vi
    .fn<(typeof import("@/lib/search/searchers/dynamic-searchers"))["searchBooks"]>()
    .mockResolvedValue([
      {
        id: "book1",
        type: "book",
        title: "Test Book",
        description: "Test book description",
        url: "/books/test-book",
        score: 0.65,
      },
    ]),
}));

vi.mock("@/lib/search/searchers/static-searchers", () => ({
  searchInvestments: vi
    .fn<(typeof import("@/lib/search/searchers/static-searchers"))["searchInvestments"]>()
    .mockResolvedValue([
      {
        id: "inv1",
        type: "project",
        title: "Test Investment",
        description: "Test description",
        url: "/investments#inv1",
        score: 0.9,
      },
    ]),
  searchExperience: vi
    .fn<(typeof import("@/lib/search/searchers/static-searchers"))["searchExperience"]>()
    .mockResolvedValue([
      {
        id: "exp1",
        type: "project",
        title: "Test Experience",
        description: "Test description",
        url: "/experience#exp1",
        score: 0.85,
      },
    ]),
  searchEducation: vi
    .fn<(typeof import("@/lib/search/searchers/static-searchers"))["searchEducation"]>()
    .mockResolvedValue([
      {
        id: "edu1",
        type: "page",
        title: "Test Education",
        description: "Test description",
        url: "/education#edu1",
        score: 0.75,
      },
    ]),
  searchProjects: vi
    .fn<(typeof import("@/lib/search/searchers/static-searchers"))["searchProjects"]>()
    .mockResolvedValue([
      {
        id: "proj1",
        type: "project",
        title: "Test Project",
        description: "Test description",
        url: "/projects/test",
        score: 0.8,
      },
    ]),
}));

vi.mock("@/lib/search/searchers/thoughts-search", () => ({
  searchThoughts: vi
    .fn<(typeof import("@/lib/search/searchers/thoughts-search"))["searchThoughts"]>()
    .mockResolvedValue([]),
}));

vi.mock("@/lib/search/searchers/tag-search", () => ({
  searchTags: vi
    .fn<(typeof import("@/lib/search/searchers/tag-search"))["searchTags"]>()
    .mockResolvedValue([]),
}));

vi.mock("@/lib/search/searchers/ai-analysis-searcher", () => ({
  searchAiAnalysis: vi
    .fn<(typeof import("@/lib/search/searchers/ai-analysis-searcher"))["searchAiAnalysis"]>()
    .mockResolvedValue([]),
}));

vi.mock("@/lib/db/queries/cross-domain-similarity", () => ({
  findSimilarByEntity: relatedContentMocks.findSimilarByEntity,
  sourceEmbeddingExists: relatedContentMocks.sourceEmbeddingExists,
}));

vi.mock("@/lib/db/queries/content-hydration", () => ({
  hydrateRelatedContent: relatedContentMocks.hydrateRelatedContent,
}));

/**
 * @class MockNextRequest
 * @description Simplified mock of Next.js NextRequest for testing
 */
class MockNextRequest {
  url: string;
  headers: Map<string, string>;

  /**
   * @param {string} url - Full simulated request URL
   */
  constructor(url: string) {
    this.url = url;
    this.headers = new Map();
  }

  /**
   * @returns {URL} URL object from the request URL string
   */
  get nextUrl() {
    return new URL(this.url);
  }
}

describe("Search API: GET /api/search/all", () => {
  describe("API Endpoint Behavior", () => {
    /**
     * @description Should return 400 if query is empty
     */
    it("should return an empty array for an empty query", async () => {
      const request = new MockNextRequest("http://localhost:3000/api/search/all?q=") as any;
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data).toHaveProperty("error");
    });

    /**
     * @description Should return 400 if 'q' parameter is missing
     */
    it("should return a 400 error for a missing query parameter", async () => {
      const request = new MockNextRequest("http://localhost:3000/api/search/all") as any;
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(400);
      expect(data).toHaveProperty("error");
    });

    /**
     * @description Should handle valid query and return results in standardized format
     */
    it("should process a valid search query and return results", async () => {
      const request = new MockNextRequest("http://localhost:3000/api/search/all?q=test") as any;
      const response = await GET(request);
      const data = await response.json();

      expect(response.status).toBe(200);
      // Standardized response format: { results, meta }
      expect(data).toHaveProperty("results");
      expect(data).toHaveProperty("meta");
      expect(Array.isArray(data.results)).toBe(true);
      expect(data.meta).toHaveProperty("query");
      expect(data.meta).toHaveProperty("scope", "all");
      expect(data.meta).toHaveProperty("count");
      expect(data.meta).toHaveProperty("timestamp");
      expect(data.results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "book",
            title: expect.stringContaining("[Books]"),
          }),
        ]),
      );

      // Each result should have the required fields
      for (const result of data.results) {
        expect(result).toHaveProperty("title");
        expect(result).toHaveProperty("url");
        expect(typeof result.title).toBe("string");
        expect(typeof result.url).toBe("string");
      }
    });

    it("gives a single-scope request the whole result budget instead of the per-category slice", async () => {
      const { searchBookmarks } = await import("@/lib/search/searchers/dynamic-searchers");
      const thirty = Array.from({ length: 30 }, (_, index) => ({
        id: `bm-${index}`,
        type: "bookmark" as const,
        title: `Bookmark ${index}`,
        url: `/bookmarks/bm-${index}`,
        score: 1 / (60 + index + 1),
      }));
      vi.mocked(searchBookmarks).mockResolvedValueOnce(thirty).mockResolvedValueOnce(thirty);

      const scoped = await GET(
        new MockNextRequest("http://localhost:3000/api/search/all?q=budget&scope=bookmarks") as any,
      );
      const scopedData = await scoped.json();
      expect(scopedData.results).toHaveLength(30);

      const mixed = await GET(
        new MockNextRequest("http://localhost:3000/api/search/all?q=budget") as any,
      );
      const mixedData = await mixed.json();
      const bookmarkRows = mixedData.results.filter((r: { type: string }) => r.type === "bookmark");
      expect(bookmarkRows).toHaveLength(24);
    });

    it("ranks every content row above tag rows even when the tags score higher", async () => {
      const { searchTags } = await import("@/lib/search/searchers/tag-search");
      const tags = Array.from({ length: 5 }, (_, index) => ({
        id: `tag:bookmarks:search-${index}`,
        type: "tag" as const,
        title: `[Bookmarks] > [Tags] > Search ${index}`,
        url: `/bookmarks/tags/search-${index}`,
        score: 1, // above every mocked content row
      }));
      vi.mocked(searchTags).mockResolvedValueOnce(tags);

      const response = await GET(
        new MockNextRequest("http://localhost:3000/api/search/all?q=search") as any,
      );
      const data = await response.json();
      const types: string[] = data.results.map((r: { type: string }) => r.type);

      const firstTag = types.indexOf("tag");
      const lastContent = types.length - 1 - [...types].toReversed().findIndex((t) => t !== "tag");
      expect(firstTag).toBeGreaterThan(lastContent);
      expect(types.filter((t) => t === "tag")).toHaveLength(5);
    });

    it("keeps the other sources and logs only the cause when one source's query fails", async () => {
      const { searchTags } = await import("@/lib/search/searchers/tag-search");
      const { searchBooks } = await import("@/lib/search/searchers/dynamic-searchers");
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const queryError = new Error("Failed query: SELECT '[0.1,0.2]'::halfvec", {
        cause: new Error("connection refused"),
      });
      vi.mocked(searchTags).mockRejectedValueOnce(queryError);
      vi.mocked(searchBooks).mockResolvedValueOnce([
        { id: "bk", type: "book", title: "Kept", url: "/books/kept", score: 0.03 },
      ]);

      const response = await GET(
        new MockNextRequest("http://localhost:3000/api/search/all?q=partial") as any,
      );
      const data = await response.json();
      const logged = consoleErrorSpy.mock.calls.flat().join(" ");
      consoleErrorSpy.mockRestore();

      expect(response.status).toBe(200);
      expect(data.results.map((r: { id: string }) => r.id)).toContain("bk");
      expect(logged).toContain("tags search failed");
      expect(logged).toContain("connection refused");
      expect(logged).not.toContain("halfvec");
    });

    it("lists analysis rows only when the analysis scope is requested", async () => {
      const { searchAiAnalysis } = await import("@/lib/search/searchers/ai-analysis-searcher");
      const analysisRow = {
        id: "analysis:bookmarks:bm-1",
        type: "page" as const,
        title: '[Bookmarks] > One > "Summary: One"',
        url: "/bookmarks/one",
        score: 1,
      };
      vi.mocked(searchAiAnalysis).mockResolvedValue([analysisRow]);
      const search = async (params: string) => {
        const response = await GET(
          new MockNextRequest(`http://localhost:3000/api/search/all?q=${params}`) as any,
        );
        const data = await response.json();
        return data.results.map((r: { id: string }) => r.id);
      };

      // Its rows link to pages the default search already lists under their own domain.
      expect(await search("insight")).not.toContain(analysisRow.id);
      expect(await search("insight&scope=analysis")).toEqual([analysisRow.id]);
      vi.mocked(searchAiAnalysis).mockResolvedValue([]);
    });

    describe("streamed searches", () => {
      const row = (id: string, score: number) => ({
        id,
        type: "bookmark" as const,
        title: id,
        url: `/bookmarks/${id}`,
        score,
      });
      const streamSearch = async (query: string) => {
        const request = new MockNextRequest(`http://localhost:3000/api/search/all?q=${query}`);
        request.headers.set("accept", "text/event-stream");
        const response = await GET(request as any);
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        const nextEvent = async () => {
          const { value } = await reader.read();
          const [, event, data] = /^event: (.*)\ndata: (.*)\n\n$/.exec(value ?? "") ?? [];
          if (!event || !data) return null;
          const ids: string[] = JSON.parse(data).results.map((r: { id: string }) => r.id);
          return { event, ids };
        };
        return { response, nextEvent };
      };

      it("sends word matches before the embedding arrives and keeps them in place afterwards", async () => {
        const { searchBookmarks } = await import("@/lib/search/searchers/dynamic-searchers");
        const { searchTags } = await import("@/lib/search/searchers/tag-search");
        // Six rows match in their text and the lowest-ranked one in its title. With a vector,
        // "meaning" becomes the best row.
        const inTitle = { ...row("title", 1), title: "Stream processing" };
        const inText = Array.from({ length: 6 }, (_, index) => row(`w${index + 1}`, 9 - index));
        const byWords = [...inText, inTitle];
        const byBoth = [row("meaning", 30), ...byWords];
        vi.mocked(searchBookmarks).mockImplementation(async (_query, context) =>
          context?.precomputed ? byBoth : byWords,
        );
        vi.mocked(searchTags).mockResolvedValueOnce([
          { ...row("tag", 99), type: "tag", title: "[Bookmarks] > [Tags] > Tag" },
        ]);
        let finishEmbedding: (vector: number[]) => void = () => {};
        queryEmbeddingMocks.buildQueryEmbedding.mockReturnValueOnce(
          new Promise((resolve) => {
            finishEmbedding = resolve;
          }),
        );

        const { response, nextEvent } = await streamSearch("stream");
        expect(response.headers.get("content-type")).toContain("text/event-stream");
        const early = await nextEvent();
        expect(early).toEqual({ event: "matches", ids: ["title", "w1", "w2", "w3", "w4"] });

        finishEmbedding([0.1]);
        const full = await nextEvent();
        vi.mocked(searchBookmarks).mockResolvedValue([row("bm1", 0.7)]);

        expect(full?.event).toBe("done");
        expect(full?.ids.slice(0, 7)).toEqual(["title", "w1", "w2", "w3", "w4", "meaning", "w5"]);
        expect(new Set(full?.ids).size).toBe(full?.ids.length);
        expect(full?.ids.at(-1)).toBe("tag");
        expect(await nextEvent()).toBeNull();
      });

      it("keeps every other row when a shown row is missing from the full pass", async () => {
        const { searchBookmarks } = await import("@/lib/search/searchers/dynamic-searchers");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.mocked(searchBookmarks)
          .mockResolvedValueOnce([row("shown", 9)])
          .mockRejectedValueOnce(new Error("connection refused"));
        queryEmbeddingMocks.buildQueryEmbedding.mockImplementationOnce(
          () => new Promise((resolve) => setTimeout(() => resolve([0.1]), 20)),
        );

        const { nextEvent } = await streamSearch("partial-failure");
        const early = await nextEvent();
        const full = await nextEvent();
        const errors = error.mock.calls.flat().join(" ");
        warn.mockRestore();
        error.mockRestore();

        expect(early?.ids).toContain("shown");
        expect(full?.ids.slice(0, early?.ids.length)).toEqual(early?.ids);
        expect(full?.ids).toEqual(
          expect.arrayContaining(["1", "2", "book1", "inv1", "exp1", "edu1", "proj1"]),
        );
        expect(errors).toContain("bookmarks search failed; its results are missing");
      });

      it("keeps every focused row when early rows are missing from the full list", async () => {
        const { searchBookmarks } = await import("@/lib/search/searchers/dynamic-searchers");
        const { searchBlogPostsServerSide } = await import("@/lib/blog/server-search");
        const bookmarks = Array.from({ length: 50 }, (_, index) => row(`bm-${index}`, 1 - index));
        const posts = (prefix: string, count: number) =>
          Array.from({ length: count }, (_, index) => ({
            ...row(`${prefix}-${index}`, 90 - index),
            type: "blog-post" as const,
          }));
        vi.mocked(searchBookmarks).mockResolvedValueOnce([]).mockResolvedValueOnce(bookmarks);
        vi.mocked(searchBlogPostsServerSide)
          .mockResolvedValueOnce(posts("early", 5))
          .mockResolvedValueOnce(posts("full", 24));
        queryEmbeddingMocks.buildQueryEmbedding.mockImplementationOnce(
          () => new Promise((resolve) => setTimeout(() => resolve([0.1]), 20)),
        );

        const { nextEvent } = await streamSearch("focused&focus=bookmarks");
        const early = await nextEvent();
        const full = await nextEvent();

        expect(early?.ids).toEqual(posts("early", 5).map(({ id }) => id));
        expect(full?.ids.slice(0, 5)).toEqual(early?.ids);
        expect(full?.ids).toEqual(expect.arrayContaining(bookmarks.map(({ id }) => id)));
      });

      it("still lists word matches when the embedding provider fails", async () => {
        queryEmbeddingMocks.buildQueryEmbedding.mockResolvedValueOnce(undefined);

        const { nextEvent } = await streamSearch("fallback");
        let last = await nextEvent();
        if (last?.event === "matches") last = await nextEvent();

        expect(last?.event).toBe("done");
        expect(last?.ids).toEqual(expect.arrayContaining(["1", "2", "bm1", "book1"]));
      });

      it("rejects an invalid streamed query with an ordinary error response", async () => {
        const request = new MockNextRequest("http://localhost:3000/api/search/all?q=");
        request.headers.set("accept", "text/event-stream");
        const response = await GET(request as any);

        expect(response.status).toBe(400);
        expect(await response.json()).toHaveProperty("error");
      });
    });

    it("keeps the focused domain's full budget alongside the other domains", async () => {
      const { searchBookmarks } = await import("@/lib/search/searchers/dynamic-searchers");
      const { searchBlogPostsServerSide } = await import("@/lib/blog/server-search");
      const sixty = Array.from({ length: 60 }, (_, index) => ({
        id: `bm-${index}`,
        type: "bookmark" as const,
        title: `Bookmark ${index}`,
        url: `/bookmarks/bm-${index}`,
        score: 1 / (60 + index + 1),
      }));
      // Thirty posts that all outscore bookmarks ranked 25-50 must not evict them.
      const thirtyPosts = Array.from({ length: 30 }, (_, index) => ({
        id: `post-${index}`,
        type: "blog-post" as const,
        title: `Post ${index}`,
        url: `/blog/post-${index}`,
        score: 1 / (60 + index + 1) + 0.001,
      }));
      vi.mocked(searchBookmarks).mockResolvedValueOnce(sixty);
      vi.mocked(searchBlogPostsServerSide).mockResolvedValueOnce(thirtyPosts);

      const response = await GET(
        new MockNextRequest(
          "http://localhost:3000/api/search/all?q=focused&focus=bookmarks",
        ) as any,
      );
      const data = await response.json();

      const bookmarkRows = data.results.filter((r: { type: string }) => r.type === "bookmark");
      const otherRows = data.results.filter((r: { type: string }) => r.type !== "bookmark");
      expect(bookmarkRows).toHaveLength(50);
      expect(otherRows).toHaveLength(24);
      expect(
        otherRows.filter((r: { type: string }) => r.type === "blog-post").length,
      ).toBeGreaterThan(15);
      expect(data.results.length).toBe(74);

      const scores = data.results.map((r: { score: number }) => r.score);
      expect(scores).toEqual([...scores].toSorted((a: number, b: number) => b - a));
    });

    /**
     * @description Should handle queries with special characters
     */
    it("should handle queries with special characters", async () => {
      const specialQuery = encodeURIComponent("test & special <characters>");
      const request = new MockNextRequest(
        `http://localhost:3000/api/search/all?q=${specialQuery}`,
      ) as any;
      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
    });

    /**
     * @description Should reject queries longer than 100 characters
     */
    it("should return 400 for queries exceeding maximum length", async () => {
      const longQuery = "a".repeat(1000);
      const request = new MockNextRequest(
        `http://localhost:3000/api/search/all?q=${longQuery}`,
      ) as any;
      const response = await GET(request);
      const data = await response.json();

      // Validator enforces 100 character limit
      expect(response.status).toBe(400);
      expect(data).toHaveProperty("error");
      expect(data.error).toContain("Query is too long");
    });

    /**
     * @description Should handle concurrent requests without failing
     */
    it("ignores a focus the scope filter excludes", async () => {
      // scope=blog never runs the bookmark searcher, so honoring focus=bookmarks
      // spent the focused budget on nothing and dropped blog from the
      // single-scope budget of 50 back to the shared per-category cap of 24.
      const { searchBlogPostsServerSide } = await import("@/lib/blog/server-search");
      const thirty = Array.from({ length: 30 }, (_, index) => ({
        id: `post-${index}`,
        type: "blog-post" as const,
        title: `Post ${index}`,
        url: `/blog/post-${index}`,
        score: 1 / (60 + index + 1),
      }));
      vi.mocked(searchBlogPostsServerSide).mockResolvedValueOnce(thirty);

      const response = await GET(
        new MockNextRequest(
          "http://localhost:3000/api/search/all?q=budget&scope=blog&focus=bookmarks",
        ) as any,
      );
      const data = await response.json();

      expect(data.results).toHaveLength(30);
    });

    it("skips the query embedding when no requested scope reads a vector", async () => {
      queryEmbeddingMocks.buildQueryEmbedding.mockClear();

      const keywordOnly = await GET(
        new MockNextRequest(
          "http://localhost:3000/api/search/all?q=idle&scope=experience,education,tags",
        ) as any,
      );
      expect(keywordOnly.status).toBe(200);
      expect(queryEmbeddingMocks.buildQueryEmbedding).not.toHaveBeenCalled();

      const hybrid = await GET(
        new MockNextRequest(
          "http://localhost:3000/api/search/all?q=idle&scope=tags,bookmarks",
        ) as any,
      );
      expect(hybrid.status).toBe(200);
      expect(queryEmbeddingMocks.buildQueryEmbedding).toHaveBeenCalledTimes(1);
    });

    it("should successfully manage concurrent requests", async () => {
      const queries = ["test1", "test2", "test3"];
      const requests = queries.map((q) =>
        GET(new MockNextRequest(`http://localhost:3000/api/search/all?q=${q}`) as any),
      );

      const responses = await Promise.all(requests);
      const results = await Promise.all(responses.map((r) => r.json()));

      // All requests should succeed
      for (const response of responses) {
        expect(response.status).toBe(200);
      }

      // All results should have standardized format
      for (const result of results) {
        expect(result).toHaveProperty("results");
        expect(result).toHaveProperty("meta");
        expect(Array.isArray(result.results)).toBe(true);
      }
    });
  });
});

describe("Related Content API route guards", () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
    relatedContentMocks.findSimilarByEntity.mockClear();
    relatedContentMocks.sourceEmbeddingExists.mockClear();
    relatedContentMocks.hydrateRelatedContent.mockClear();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    process.env = { ...ORIGINAL_ENV };
  });

  it("returns a no-store build-phase payload without querying related content", async () => {
    process.env.NEXT_PHASE = "phase-production-build";
    const response = await getRelatedContent(
      new NextRequest("https://williamcallahan.com/api/related-content?type=bookmark&id=b1"),
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(data.meta).toHaveProperty("buildPhase", true);
    expect(connection).toHaveBeenCalledOnce();
    expect(relatedContentMocks.findSimilarByEntity).not.toHaveBeenCalled();
  });

  it("hides the related-content debug route in production before database reads", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const response = await getRelatedContentDebug(
      new NextRequest("https://williamcallahan.com/api/related-content/debug?type=bookmark&id=b1"),
    );

    expect(response.status).toBe(404);
    expect(relatedContentMocks.sourceEmbeddingExists).not.toHaveBeenCalled();
    expect(relatedContentMocks.findSimilarByEntity).not.toHaveBeenCalled();
  });
});
