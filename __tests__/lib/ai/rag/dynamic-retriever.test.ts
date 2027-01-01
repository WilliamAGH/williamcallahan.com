/**
 * Tests for RAG Dynamic Retriever Module
 *
 * Verifies scope detection and search function orchestration.
 * Uses mocked search functions to avoid actual database/S3 calls.
 */

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn<typeof logger.warn>() }));

vi.mock("@/lib/utils/logger", () => ({
  default: {
    info: vi.fn<typeof logger.info>(),
    warn: mockLoggerWarn,
  },
}));

import type logger from "@/lib/utils/logger";
import type { searchBlogPostsServerSide } from "@/lib/blog/server-search";
import type { searchTags } from "@/lib/search/searchers/tag-search";
import type { searchAiAnalysis } from "@/lib/search/searchers/ai-analysis-searcher";
import type { searchThoughts } from "@/lib/search/searchers/thoughts-search";
import { retrieveRelevantContent } from "@/lib/ai/rag/dynamic-retriever";
import { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";
import { searchBookmarks, searchBooks } from "@/lib/search/searchers/dynamic-searchers";
import {
  searchInvestments,
  searchProjects,
  type searchEducation,
  type searchExperience,
} from "@/lib/search/searchers/static-searchers";

// Mock buildQueryEmbedding so tests never hit the embedding endpoint and we can
// assert it's invoked exactly once per retrieval (the fan-out dedup guarantee).
vi.mock("@/lib/db/queries/query-embedding", () => ({
  buildQueryEmbedding: vi
    .fn<typeof buildQueryEmbedding>()
    .mockResolvedValue(Array.from({ length: 2560 }, () => 0.1)),
}));

// Mock all search functions
vi.mock("@/lib/search/searchers/static-searchers", () => ({
  searchProjects: vi.fn<typeof searchProjects>().mockResolvedValue([
    {
      id: "p1",
      type: "project",
      title: "aVenture.vc",
      description: "Research platform",
      url: "/projects",
      score: 0.9,
    },
  ]),
  searchInvestments: vi.fn<typeof searchInvestments>().mockResolvedValue([
    {
      id: "i1",
      type: "project",
      title: "TechStartup",
      description: "Seed investment",
      url: "/investments#tech",
      score: 0.85,
    },
  ]),
  searchExperience: vi.fn<typeof searchExperience>().mockResolvedValue([
    {
      id: "e1",
      type: "project",
      title: "Acme Corp",
      description: "Senior Engineer",
      url: "/experience#acme",
      score: 0.8,
    },
  ]),
  searchEducation: vi.fn<typeof searchEducation>().mockResolvedValue([
    {
      id: "ed1",
      type: "page",
      title: "CFA Institute",
      description: "CFA Charterholder",
      url: "/education#cfa",
      score: 0.95,
    },
  ]),
}));

vi.mock("@/lib/blog/server-search", () => ({
  searchBlogPostsServerSide: vi.fn<typeof searchBlogPostsServerSide>().mockResolvedValue([
    {
      id: "b1",
      type: "blog-post",
      title: "Building Terminal UIs",
      description: "How to build",
      url: "/blog/terminal",
      score: 0.88,
    },
  ]),
}));

vi.mock("@/lib/search/searchers/dynamic-searchers", () => ({
  searchBooks: vi.fn<typeof searchBooks>().mockResolvedValue([
    {
      id: "bk1",
      type: "book",
      title: "Clean Code",
      description: "Robert Martin",
      url: "/books/clean-code",
      score: 0.75,
    },
  ]),
  searchBookmarks: vi.fn<typeof searchBookmarks>().mockResolvedValue([
    {
      id: "bm1",
      type: "bookmark",
      title: "Useful Resource",
      description: "A bookmark",
      url: "/bookmarks/resource",
      score: 0.7,
    },
  ]),
}));

vi.mock("@/lib/search/searchers/tag-search", () => ({
  searchTags: vi.fn<typeof searchTags>().mockResolvedValue([
    {
      id: "t1",
      type: "tag",
      title: "[Blog] > [Tags] > TypeScript",
      description: "12 posts",
      url: "/blog/tags/typescript",
      score: 0.9,
    },
  ]),
}));

vi.mock("@/lib/search/searchers/ai-analysis-searcher", () => ({
  searchAiAnalysis: vi.fn<typeof searchAiAnalysis>().mockResolvedValue([
    {
      id: "a1",
      type: "page",
      title: "[Books] > Clean Code > Summary",
      description: "AI-generated summary",
      url: "/books/clean-code#analysis",
      score: 0.3,
    },
  ]),
}));

vi.mock("@/lib/search/searchers/thoughts-search", () => ({
  searchThoughts: vi.fn<typeof searchThoughts>().mockResolvedValue([
    {
      id: "th1",
      type: "page",
      title: "Thoughts",
      description: "Notes & ruminations",
      url: "/thoughts",
      score: 0.2,
    },
  ]),
}));

describe("RAG Dynamic Retriever", () => {
  afterAll(() => {
    vi.doUnmock("@/lib/search/searchers/static-searchers");
    vi.doUnmock("@/lib/blog/server-search");
    vi.doUnmock("@/lib/search/searchers/dynamic-searchers");
    vi.doUnmock("@/lib/search/searchers/tag-search");
    vi.doUnmock("@/lib/search/searchers/ai-analysis-searcher");
    vi.doUnmock("@/lib/search/searchers/thoughts-search");
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("latency budget", () => {
    it("still searches when the embedding endpoint exhausts its share of the deadline", async () => {
      // An endpoint that always outruns whatever budget it is given: the real
      // buildQueryEmbedding returns undefined at its timeout, and every searcher
      // accepts that and runs keyword-only. Handing the embedding the whole
      // retrieval deadline left nothing for the scopes, so withScopeTimeout
      // failed all of them and RAG came back empty exactly when the fallback
      // should have carried it.
      vi.mocked(buildQueryEmbedding).mockImplementationOnce(
        async (_query, _logContext, _purpose, _context, timeoutMs) => {
          await new Promise((resolve) => setTimeout(resolve, timeoutMs ?? 0));
          return undefined;
        },
      );

      // A searcher that takes real time, as a database query does. An
      // already-resolved mock would win the race against even a 0 ms timer on
      // the microtask queue and hide the starvation entirely.
      vi.mocked(searchProjects).mockImplementationOnce(
        async () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve([
                  {
                    id: "p1",
                    type: "project" as const,
                    title: "aVenture.vc",
                    description: "Research",
                    url: "/projects",
                    score: 0.9,
                  },
                ]),
              30,
            ),
          ),
      );

      const { results, status } = await retrieveRelevantContent(
        "What projects has William built?",
        {
          timeoutMs: 200,
        },
      );

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
    });

    it("skips the embedding when every detected scope ranks without a vector", async () => {
      // "Which topics?" matches only the tags pattern, and searchTags takes no
      // QueryEmbeddingContext, so awaiting an embedding here spends part of the
      // deadline and the inference quota on a vector nothing reads.
      const { status } = await retrieveRelevantContent("Which topics?");

      expect(status).toBe("success");
      expect(buildQueryEmbedding).not.toHaveBeenCalled();
    });

    it("still embeds once when a detected scope consumes the vector", async () => {
      const { status } = await retrieveRelevantContent("Which topics and bookmarks?");

      expect(status).toBe("success");
      expect(buildQueryEmbedding).toHaveBeenCalledTimes(1);
    });
  });

  describe("scope detection", () => {
    it("detects projects scope", async () => {
      const { results, status } = await retrieveRelevantContent("What projects has William built?");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "projects")).toBe(true);
    });

    it("detects blog scope", async () => {
      const { results, status } = await retrieveRelevantContent("Show me blog articles");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "blog")).toBe(true);
    });

    it("detects investments scope", async () => {
      const { results, status } = await retrieveRelevantContent(
        "What startups did William invest in?",
      );

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "investments")).toBe(true);
    });

    it("detects experience scope", async () => {
      const { results, status } = await retrieveRelevantContent("Tell me about work experience");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "experience")).toBe(true);
    });

    it("detects education scope", async () => {
      const { results, status } = await retrieveRelevantContent(
        "What certifications does William have? CFA?",
      );

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "education")).toBe(true);
    });

    it("detects books scope", async () => {
      const { results, status } = await retrieveRelevantContent(
        "What books has William been reading?",
      );

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "books")).toBe(true);
    });

    it("detects bookmarks scope", async () => {
      const { results, status } = await retrieveRelevantContent("Show me bookmarked links");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "bookmarks")).toBe(true);
    });

    it("detects tags scope", async () => {
      const { results, status } = await retrieveRelevantContent(
        "What topics does William write about?",
      );

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "tags")).toBe(true);
    });

    it("detects thoughts scope", async () => {
      const { results, status } = await retrieveRelevantContent("Share your thoughts");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "thoughts")).toBe(true);
    });

    it("detects multiple scopes", async () => {
      const { results, status } = await retrieveRelevantContent(
        "What projects did William build and invest in?",
      );

      expect(status).toBe("success");
      const scopes = new Set(results.map((r) => r.scope));
      expect(scopes.size).toBeGreaterThanOrEqual(2);
    });

    it("falls back to default scopes when no keywords match", async () => {
      const { results, status } = await retrieveRelevantContent("Hello, how are you?");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      expect(results.some((r) => r.scope === "projects")).toBe(true);
      // Its rows repeat the other scopes and would take a context slot from one of them.
      expect(results.some((r) => r.scope === "analysis")).toBe(false);
    });
  });

  describe("result format", () => {
    it("includes required fields in results", async () => {
      const { results, status } = await retrieveRelevantContent("What projects exist?");

      expect(status).toBe("success");
      expect(results.length).toBeGreaterThan(0);
      const result = results[0];

      expect(result).toHaveProperty("scope");
      expect(result).toHaveProperty("title");
      expect(result).toHaveProperty("description");
      expect(result).toHaveProperty("url");
      expect(result).toHaveProperty("score");
    });

    it("results are sorted by score descending", async () => {
      const { results, status } = await retrieveRelevantContent("projects and investments");

      expect(status).toBe("success");
      let previous: (typeof results)[number] | undefined;
      for (const result of results) {
        if (previous) expect(previous.score).toBeGreaterThanOrEqual(result.score);
        previous = result;
      }
    });

    it("includes status metadata in response", async () => {
      const response = await retrieveRelevantContent("What projects exist?");

      expect(response).toHaveProperty("results");
      expect(response).toHaveProperty("status");
      expect(["success", "partial", "failed"]).toContain(response.status);
    });
  });

  describe("options", () => {
    it("respects maxResults option", async () => {
      const { results, status } = await retrieveRelevantContent(
        "projects investments experience education",
        {
          maxResults: 2,
        },
      );

      expect(status).toBe("success");
      expect(results.length).toBeLessThanOrEqual(2);
    });
  });

  describe("scope failures", () => {
    it("logs handled failures without passing raw Error objects to stderr", async () => {
      vi.mocked(searchBookmarks).mockRejectedValueOnce(new Error("database unavailable"));

      const response = await retrieveRelevantContent("Show bookmarked links");

      expect(response.status).toBe("failed");
      expect(response.failedScopes).toEqual(["bookmarks"]);
      expect(mockLoggerWarn).toHaveBeenCalledWith('[RAG] Search failed for scope "bookmarks"', {
        failure: "database unavailable",
        scope: "bookmarks",
      });
    });
  });

  describe("query embedding dedup", () => {
    it("embeds the query once and threads the same vector to every searcher", async () => {
      await retrieveRelevantContent("projects invest bookmarks books");

      // The retriever must embed the query exactly once, not once per detected scope.
      expect(buildQueryEmbedding).toHaveBeenCalledTimes(1);

      const embeddingResult = vi.mocked(buildQueryEmbedding).mock.results[0];
      if (embeddingResult?.type !== "return") {
        throw new Error("Expected the query embedding to return.");
      }
      const sharedVector = await embeddingResult.value;

      // Each scope searcher that uses hybrid embeddings must receive a context
      // carrying the same precomputed vector (identity-compared, not recomputed).
      for (const searcher of [searchProjects, searchInvestments, searchBookmarks, searchBooks]) {
        expect(searcher).toHaveBeenCalled();
        const context = vi.mocked(searcher).mock.calls[0]?.[1];
        expect(context).toBeDefined();
        expect(context?.precomputed).toBe(sharedVector);
      }
    });
  });
});
