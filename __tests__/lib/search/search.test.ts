vi.mock("@/data/investments", () => ({
  investments: [
    {
      id: "1",
      name: "Test Company 1",
      description: "A fintech startup",
      type: "Seed",
      status: "Active",
      founded_year: "2020",
      invested_year: "2021",
    },
    {
      id: "2",
      name: "Test Company 2",
      description: "An AI company",
      type: "Series A",
      status: "Acquired",
      founded_year: "2019",
      invested_year: "2020",
      acquired_year: "2023",
    },
  ],
}));

vi.mock("@/data/experience", () => ({
  experiences: [
    {
      id: "1",
      company: "Tech Corp",
      role: "Senior Engineer",
      period: "2020-2022",
    },
    {
      id: "2",
      company: "Startup Inc",
      role: "Lead Developer",
      period: "2022-Present",
    },
  ],
}));

vi.mock("@/data/education", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/data/education")>();
  return {
    ...actual,
    education: [
      {
        id: "1",
        institution: "Test University",
        degree: "Computer Science",
      },
    ],
    certifications: [
      {
        id: "2",
        institution: "Tech Cert",
        name: "Advanced Programming",
      },
    ],
  };
});

vi.mock("@/data/projects", () => ({
  projects: [
    {
      id: "Test Project 1",
      name: "Test Project 1",
      description: "A React-based web application",
      shortSummary: "React web app",
      url: "https://example.com/project1",
      imageKey: "images/projects/project1.png",
      tags: ["react", "typescript"],
    },
    {
      id: "Test Project 2",
      name: "Test Project 2",
      description: "A Node.js API server",
      shortSummary: "Node.js API",
      url: "https://example.com/project2",
      imageKey: "images/projects/project2.png",
      tags: ["nodejs", "api"],
    },
  ],
}));

import type * as SearchIndexArtifacts from "@/lib/db/queries/search-index-artifacts";
import type * as HybridSearch from "@/lib/db/queries/hybrid-search";
import type * as FeatureConfig from "@/lib/ai/openai-compatible/feature-config";
import type * as HybridSearchInvestments from "@/lib/db/queries/hybrid-search-investments";
import type * as QueryEmbedding from "@/lib/db/queries/query-embedding";

vi.mock("@/lib/db/queries/search-index-artifacts", () => ({
  getSerializedSearchIndexArtifact: vi
    .fn<typeof SearchIndexArtifacts.getSerializedSearchIndexArtifact>()
    .mockResolvedValue(null),
}));
const mockHybridSearchThoughts = vi.fn<typeof HybridSearch.hybridSearchThoughts>();
vi.mock("@/lib/db/queries/hybrid-search", () => ({
  hybridSearchThoughts: (...args: Parameters<typeof HybridSearch.hybridSearchThoughts>) =>
    mockHybridSearchThoughts(...args),
  hybridSearchBookmarks: vi.fn<typeof HybridSearch.hybridSearchBookmarks>().mockResolvedValue([]),
}));
vi.mock("@/lib/ai/openai-compatible/feature-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai/openai-compatible/feature-config")>();
  return {
    ...actual,
    resolveDefaultEndpointCompatibleEmbeddingConfig: vi
      .fn<typeof FeatureConfig.resolveDefaultEndpointCompatibleEmbeddingConfig>()
      .mockReturnValue(null),
  };
});

const mockHybridSearchInvestments = vi.fn<typeof HybridSearchInvestments.hybridSearchInvestments>();
const mockHybridSearchProjects = vi.fn<typeof HybridSearchInvestments.hybridSearchProjects>();
vi.mock("@/lib/db/queries/hybrid-search-investments", () => ({
  hybridSearchInvestments: (
    ...args: Parameters<typeof HybridSearchInvestments.hybridSearchInvestments>
  ) => mockHybridSearchInvestments(...args),
  hybridSearchProjects: (
    ...args: Parameters<typeof HybridSearchInvestments.hybridSearchProjects>
  ) => mockHybridSearchProjects(...args),
}));

vi.mock("@/lib/db/queries/query-embedding", () => ({
  buildQueryEmbedding: vi
    .fn<typeof QueryEmbedding.buildQueryEmbedding>()
    .mockResolvedValue(undefined),
}));

import {
  KEYWORD_CANDIDATE_LIMIT,
  RRF_K,
  RRF_RANKER_COUNT,
} from "@/lib/db/queries/hybrid-search-config";
import {
  searchInvestments,
  searchExperience,
  searchEducation,
  searchProjects,
} from "@/lib/search/searchers/static-searchers";
import { searchThoughts } from "@/lib/search/searchers/thoughts-search";
import { validateSearchQuery } from "@/lib/validators/search";

describe("search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("query validation", () => {
    it("should validate valid queries", () => {
      const result = validateSearchQuery("test query");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("test query");
    });

    it("should reject empty queries", () => {
      const result = validateSearchQuery("");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("empty");
    });

    it("should reject overly long queries", () => {
      const longQuery = "a".repeat(101);
      const result = validateSearchQuery(longQuery);
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("too long");
    });

    it("keeps punctuation inside the query so dotted tokens like next.js survive", () => {
      const result = validateSearchQuery("  Next.js   App Router ");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("next.js app router");
    });

    it("should preserve Unicode letters in search queries", () => {
      const result = validateSearchQuery("こんにちは 世界");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("こんにちは 世界");
    });

    it("should trim Unicode queries with surrounding symbols", () => {
      const result = validateSearchQuery("###日本語###");
      expect(result.isValid).toBe(true);
      expect(result.sanitized).toBe("日本語");
    });

    it("should handle queries with only special characters", () => {
      const result = validateSearchQuery("***[[[");
      expect(result.isValid).toBe(false);
      expect(result.error).toContain("special characters");
    });
  });

  describe("searchInvestments", () => {
    it("should return empty array for empty query", async () => {
      const results = await searchInvestments("");
      expect(results).toHaveLength(0);
    });

    it("should return array for any query", async () => {
      mockHybridSearchInvestments.mockResolvedValueOnce([]);
      const results = await searchInvestments("test");
      expect(Array.isArray(results)).toBe(true);
    });

    it("should return SearchResult objects with correct shape", async () => {
      mockHybridSearchInvestments.mockResolvedValueOnce([
        {
          id: "1",
          name: "Test Company 1",
          slug: "test-company-1",
          description: "A fintech startup",
          category: "Fintech",
          stage: "Seed",
          status: "Active",
          operatingStatus: "Operating",
          location: null,
          score: 0.9,
        },
      ]);
      const results = await searchInvestments("fintech");
      expect(results.length).toBeGreaterThan(0);
      expect(results[0]).toHaveProperty("id");
      expect(results[0]).toHaveProperty("type");
      expect(results[0]).toHaveProperty("title");
      expect(results[0]).toHaveProperty("description");
      expect(results[0]).toHaveProperty("url");
      expect(results[0]).toHaveProperty("score");
    });

    it("should have correct URL format", async () => {
      mockHybridSearchInvestments.mockResolvedValueOnce([
        {
          id: "1",
          name: "Test Company 1",
          slug: "test-company-1",
          description: "A fintech startup",
          category: null,
          stage: "Seed",
          status: "Active",
          operatingStatus: "Operating",
          location: null,
          score: 0.8,
        },
      ]);
      const results = await searchInvestments("fintech");
      expect(results[0]?.url).toBe("/investments#test-company-1");
    });
  });

  const staticSearchCases = [
    { name: "experience", search: searchExperience, query: "engineer", url: /^\/experience#\d+$/ },
    { name: "education", search: searchEducation, query: "science", url: /^\/education#\d+$/ },
  ] as const;

  describe.each(staticSearchCases)("search $name", ({ search, query, url }) => {
    it.each(["", "***[[["])("returns no candidates for invalid query %j", async (invalidQuery) => {
      await expect(search(invalidQuery)).resolves.toEqual([]);
    });

    it("returns a correctly shaped result for a valid query", async () => {
      const [result] = await search(query);

      const stringMatcher: unknown = expect.any(String);
      const numberMatcher: unknown = expect.any(Number);
      expect(result).toMatchObject({
        id: stringMatcher,
        type: stringMatcher,
        title: stringMatcher,
        description: stringMatcher,
        url: stringMatcher,
        score: numberMatcher,
      });
      expect(result?.url).toMatch(url);
    });

    it("scores results by reciprocal rank so every domain sorts on one scale", async () => {
      const results = await search(query);

      expect(results.length).toBeGreaterThan(0);
      expect(results.map((r) => r.score)).toEqual(
        results.map((_, rank) => RRF_RANKER_COUNT / (RRF_K + rank + 1)),
      );
    });

    it("ranks its best result above the weakest hybrid row rather than below it", async () => {
      // A hybrid domain sums one reciprocal rank per ranker, so its lowest
      // possible dual-list row still scores RRF_RANKER_COUNT / (RRF_K + limit).
      // A single-ranker domain scoring 1 / (RRF_K + 1) would sort beneath every
      // one of them in the site-wide list no matter how exact the match.
      const weakestHybridRow = RRF_RANKER_COUNT / (RRF_K + KEYWORD_CANDIDATE_LIMIT);
      const [best] = await search(query);

      expect(best?.score).toBeGreaterThan(weakestHybridRow);
    });
  });

  describe("searchProjects", () => {
    it("should return empty array for empty query", async () => {
      const results = await searchProjects("");
      expect(results).toHaveLength(0);
    });

    it("should find projects by name via hybrid search", async () => {
      mockHybridSearchProjects.mockResolvedValueOnce([
        {
          id: "p1",
          name: "Test Project 1",
          slug: "test-project-1",
          description: "A React-based web application",
          shortSummary: "React web app",
          url: "https://example.com/project1",
          imageKey: "images/projects/project1.png",
          tags: ["react", "typescript"],
          score: 0.95,
        },
      ]);
      const results = await searchProjects("Test Project 1");
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.some((r) => r.title === "Test Project 1")).toBe(true);
    });

    it("should handle special 'projects' query to navigate to projects page", async () => {
      mockHybridSearchProjects.mockResolvedValueOnce([]);
      const results = await searchProjects("projects");
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0]?.title).toBe("Projects");
      expect(results[0]?.url).toBe("/projects");
      expect(results[0]?.type).toBe("page");
    });

    it("should include correct URL in results", async () => {
      mockHybridSearchProjects.mockResolvedValueOnce([
        {
          id: "p1",
          name: "Test Project 1",
          slug: "test-project-1",
          description: "A React-based web application",
          shortSummary: "React web app",
          url: "https://example.com/project1",
          imageKey: "images/projects/project1.png",
          tags: ["react", "typescript"],
          score: 0.9,
        },
      ]);
      const results = await searchProjects("Test Project 1");
      const project1Result = results.find((r) => r.title === "Test Project 1");
      expect(project1Result?.url).toBe("/projects/test-project-1");
    });
  });

  describe("searchThoughts", () => {
    it("returns nothing when no thought rows match", async () => {
      mockHybridSearchThoughts.mockResolvedValueOnce([]);
      const results = await searchThoughts("thoughts");
      expect(results).toHaveLength(0);
    });

    it("returns mapped thought detail results when hybrid rows exist", async () => {
      mockHybridSearchThoughts.mockResolvedValueOnce([
        {
          id: "8efbc310-7952-4dfa-8e1f-4d64858ea316",
          slug: "postgres-hybrid-search",
          title: "Postgres Hybrid Search",
          content: "Combining BM25 and vector similarity in one ranking pipeline.",
          category: "database",
          tags: ["postgres", "search"],
          createdAt: 1700000000000,
          updatedAt: null,
          score: 0.92,
        },
      ]);

      const results = await searchThoughts("hybrid postgres");
      expect(results).toHaveLength(1);
      expect(results[0]?.title).toBe("Postgres Hybrid Search");
      expect(results[0]?.url).toBe("/thoughts/postgres-hybrid-search");
      expect(results[0]?.score).toBe(0.92);
    });
  });
});
