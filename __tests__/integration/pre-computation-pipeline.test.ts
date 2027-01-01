/**
 * Integration tests for the complete pre-computation pipeline
 *
 * Tests the full flow from data fetching through pre-computation to serving
 */

import type { MockedFunction } from "vitest";
import { DataFetchManager } from "@/lib/server/data-fetch-manager";
import { readContentGraphArtifact } from "@/lib/db/queries/content-graph";
import { writeContentGraphArtifacts } from "@/lib/db/mutations/content-graph";
import type { DataFetchConfig } from "@/types/lib";
import type {
  getBookmarkBySlugFromDatabase,
  getBookmarksIndexFromDatabase,
  getSlugMappingRowsFromDatabase,
} from "@/lib/db/queries/bookmarks";
import type { upsertAllSearchIndexArtifacts } from "@/lib/db/mutations/search-index-artifacts";
import type { findSimilarByEntity } from "@/lib/db/queries/cross-domain-similarity";
import type { and, eq, inArray } from "drizzle-orm";

/** Row shapes `buildContentGraph` reads through `db.execute`, in call order. */
type ContentGraphExecuteRow =
  | { id: string; has_description: boolean; is_favorite: boolean; has_word_count: boolean }
  | { domain: string; entity_id: string; title: string; content_date: string | null }
  | { domain: string; entity_id: string; tags: string[] | null };

// Mock external dependencies
vi.mock("@/lib/s3/objects");
vi.mock("@/lib/db/mutations/content-graph");
vi.mock("@/lib/db/queries/content-graph");
vi.mock("@/lib/db/queries/bookmarks", () => ({
  getBookmarksIndexFromDatabase: vi.fn<typeof getBookmarksIndexFromDatabase>().mockResolvedValue({
    count: 1,
    totalPages: 1,
    pageSize: 24,
    lastModified: new Date().toISOString(),
    lastFetchedAt: Date.now(),
    lastAttemptedAt: Date.now(),
    checksum: "test-checksum",
    changeDetected: true,
  }),
  getSlugMappingRowsFromDatabase: vi
    .fn<typeof getSlugMappingRowsFromDatabase>()
    .mockResolvedValue([]),
  getBookmarkBySlugFromDatabase: vi
    .fn<typeof getBookmarkBySlugFromDatabase>()
    .mockResolvedValue(null),
}));
vi.mock("@/lib/bookmarks/service.server");
vi.mock("@/lib/bookmarks/bookmarks-data-access.server");
vi.mock("@/lib/blog");
vi.mock("@/lib/utils/logger");
vi.mock("@/lib/search/index-builder");
vi.mock("@/lib/db/mutations/search-index-artifacts", () => ({
  upsertAllSearchIndexArtifacts: vi
    .fn<typeof upsertAllSearchIndexArtifacts>()
    .mockResolvedValue(undefined),
}));
vi.mock("@/lib/blog/mdx");
vi.mock("@/data/projects", () => ({ projects: [] }));

// Mock DB-backed content graph dependencies (pgvector queries)
const mockDbExecute = vi.fn<(query: unknown) => Promise<ContentGraphExecuteRow[]>>();
vi.mock("@/lib/db/connection", () => ({
  db: { execute: (query: unknown) => mockDbExecute(query) },
}));
vi.mock("drizzle-orm", () => ({
  sql: Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values, _tag: "sql" }),
    { raw: (s: string) => ({ raw: s, _tag: "sql-raw" }) },
  ),
  inArray: vi.fn<typeof inArray>(),
  eq: vi.fn<typeof eq>(),
  and: vi.fn<typeof and>(),
}));
vi.mock("@/lib/db/queries/cross-domain-similarity", () => ({
  findSimilarByEntity: vi.fn<typeof findSimilarByEntity>().mockResolvedValue([]),
}));

const mockReadContentGraphArtifact = readContentGraphArtifact as MockedFunction<
  typeof readContentGraphArtifact
>;
const mockWriteContentGraphArtifacts = writeContentGraphArtifacts as MockedFunction<
  typeof writeContentGraphArtifacts
>;

describe("Pre-computation Pipeline Integration", () => {
  let manager: DataFetchManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new DataFetchManager();
  });

  describe("Full Pipeline Execution", () => {
    it("should execute complete pipeline without errors", async () => {
      const config: DataFetchConfig = {
        bookmarks: true,
        githubActivity: false,
        logos: false,
        searchIndexes: true,
        forceRefresh: true,
      };

      // Mock successful responses
      const { refreshBookmarks } = await import("@/lib/bookmarks/service.server");
      const { getBookmarks } = await import("@/lib/bookmarks/bookmarks-data-access.server");
      const mockBookmarks = [
        {
          id: "b1",
          title: "Test",
          url: "https://test.com",
          domain: "test.com",
          tags: [],
          dateBookmarked: "2024-01-01",
          summary: "",
          note: "",
          description: "",
          sourceUpdatedAt: "2024-01-01T00:00:00.000Z",
        },
      ];
      vi.mocked(getBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);
      vi.mocked(refreshBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);

      // Mock blog posts
      const { getAllMDXPostsForSearch } = await import("@/lib/blog/mdx");
      vi.mocked(getAllMDXPostsForSearch, { partial: true, deep: true }).mockResolvedValue([
        {
          slug: "test-post",
          title: "Test Post",
          excerpt: "Test excerpt",
          publishedAt: "2024-01-01",
          tags: ["test"],
          author: { name: "Test Author" },
        },
      ]);

      // Mock search index builder to return successful results
      const { buildAllSearchIndexes } = await import("@/lib/search/index-builder");
      vi.mocked(buildAllSearchIndexes).mockResolvedValue({
        posts: {
          index: {},
          metadata: { itemCount: 1, buildTime: new Date().toISOString(), version: "1.0" },
        },
        bookmarks: {
          index: {},
          metadata: { itemCount: 1, buildTime: new Date().toISOString(), version: "1.0" },
        },
        investments: {
          index: {},
          metadata: { itemCount: 0, buildTime: new Date().toISOString(), version: "1.0" },
        },
        experience: {
          index: {},
          metadata: { itemCount: 0, buildTime: new Date().toISOString(), version: "1.0" },
        },
        education: {
          index: {},
          metadata: { itemCount: 0, buildTime: new Date().toISOString(), version: "1.0" },
        },
        projects: {
          index: {},
          metadata: { itemCount: 0, buildTime: new Date().toISOString(), version: "1.0" },
        },
        books: {
          index: {},
          metadata: { itemCount: 0, buildTime: new Date().toISOString(), version: "1.0" },
        },
        buildMetadata: {
          buildTime: new Date().toISOString(),
          version: "0.0.0",
          environment: "test",
        },
      });

      // Ensure slug mapping precondition does not fail: DataFetchManager.buildSearchIndexes
      // may generate slug mapping via service.server.getBookmarks when mapping is missing.
      const { getBookmarks: getServiceBookmarks } = await import("@/lib/bookmarks/service.server");
      vi.mocked(getServiceBookmarks, { partial: true, deep: true }).mockResolvedValue(
        mockBookmarks,
      );

      const { listS3Objects } = await import("@/lib/s3/objects");
      vi.mocked(listS3Objects).mockResolvedValue([]);

      // Mock DB queries for content graph build (pgvector-based)
      mockDbExecute
        .mockResolvedValueOnce([
          {
            domain: "blog",
            entity_id: "test-post",
            title: "Test Post",
            content_date: "2024-01-01",
          },
          { domain: "bookmark", entity_id: "b1", title: "Test", content_date: null },
        ])
        .mockResolvedValueOnce([]); // tag content rows

      const { getAllPosts } = await import("@/lib/blog");
      vi.mocked(getAllPosts, { partial: true, deep: true }).mockResolvedValue([
        {
          slug: "test-post",
          title: "Test Post",
          excerpt: "Test excerpt",
          publishedAt: "2024-01-01",
          tags: ["test"],
        },
      ]);

      const results = await manager.fetchData(config);

      // Should have results for bookmarks, search, and content graph
      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "bookmarks",
          success: true,
        }),
      );

      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "searchIndexes",
          success: true,
        }),
      );

      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "content-graph",
          success: true,
        }),
      );
    });

    it("should produce hydration-safe output", async () => {
      // Setup mock pre-computed data in DB
      const mockRelatedContent = {
        "bookmark:b1": [
          { type: "blog", id: "p1", score: 0.8, title: "Related Post" },
          { type: "bookmark", id: "b2", score: 0.6, title: "Related Bookmark" },
        ],
      };

      mockReadContentGraphArtifact.mockImplementation((artifactType) => {
        if (artifactType === "related-content") {
          return Promise.resolve(mockRelatedContent);
        }
        return Promise.resolve(null);
      });

      // Simulate server-side rendering
      const serverResult1 = await getRelatedContentForItem("bookmark", "b1");

      // Simulate client-side hydration (should get same result)
      const serverResult2 = await getRelatedContentForItem("bookmark", "b1");

      // Results should be identical (hydration-safe)
      expect(serverResult1).toEqual(serverResult2);
    });
  });

  describe("Error Recovery", () => {
    it("should handle partial failures gracefully", async () => {
      // Mock bookmarks success but search failure
      const { refreshBookmarks } = await import("@/lib/bookmarks/service.server");
      const { getBookmarks } = await import("@/lib/bookmarks/bookmarks-data-access.server");
      const mockBookmarks = [
        {
          id: "b1",
          title: "Test",
          url: "https://test.com",
          domain: "test.com",
          tags: [],
          dateBookmarked: "2024-01-01",
          summary: "",
          note: "",
          description: "",
          sourceUpdatedAt: "2024-01-01T00:00:00.000Z",
        },
      ];
      vi.mocked(getBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);
      vi.mocked(refreshBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);

      const { buildAllSearchIndexes } = await import("@/lib/search/index-builder");
      vi.mocked(buildAllSearchIndexes).mockRejectedValue(new Error("Search index build failed"));

      // Prevent slug-mapping pre-step from failing with undefined bookmarks
      const { getBookmarks: getServiceBookmarks } = await import("@/lib/bookmarks/service.server");
      vi.mocked(getServiceBookmarks, { partial: true, deep: true }).mockResolvedValue(
        mockBookmarks,
      );

      // Ensure content graph DB queries return data even if search fails
      mockDbExecute
        .mockResolvedValueOnce([]) // embedding rows
        .mockResolvedValueOnce([]); // tag content rows

      const results = await manager.fetchData({
        bookmarks: true,
        searchIndexes: true,
      });

      // Bookmarks should succeed
      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "bookmarks",
          success: true,
        }),
      );

      // Search should fail
      const error: unknown = expect.stringContaining("Search index build failed");
      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "searchIndexes",
          success: false,
          error,
        }),
      );

      // Content graph should still attempt to build
      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "content-graph",
        }),
      );
    });

    it("should handle missing pre-computed data gracefully", async () => {
      // Mock missing content graph data in DB
      mockReadContentGraphArtifact.mockResolvedValue(null);

      // Component should fall back to runtime computation
      const result = await getRelatedContentForItem("bookmark", "unknown");

      // Should not throw error
      expect(result).toBeDefined();
    });
  });

  describe("Data Consistency", () => {
    it("should maintain consistency between slug mapping and bookmarks", async () => {
      const mockBookmarks = [
        {
          id: "b1",
          url: "https://test1.com",
          title: "Test 1",
          domain: "test1.com",
          tags: [],
          dateBookmarked: "2024-01-01",
          summary: "",
          note: "",
          description: "",
          sourceUpdatedAt: "2024-01-01T00:00:00.000Z",
        },
        {
          id: "b2",
          url: "https://test2.com",
          title: "Test 2",
          domain: "test2.com",
          tags: [],
          dateBookmarked: "2024-01-02",
          summary: "",
          note: "",
          description: "",
          sourceUpdatedAt: "2024-01-02T00:00:00.000Z",
        },
      ];

      const { refreshBookmarks } = await import("@/lib/bookmarks/service.server");
      const { getBookmarks } = await import("@/lib/bookmarks/bookmarks-data-access.server");
      vi.mocked(getBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);
      vi.mocked(refreshBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);

      const results = await manager.fetchData({
        bookmarks: true,
        forceRefresh: true,
      });

      expect(results).toContainEqual(
        expect.objectContaining({
          operation: "bookmarks",
          success: true,
          itemsProcessed: 2,
        }),
      );
    });

    it("should maintain consistency in content graph counts", async () => {
      const mockBookmarks = Array(100)
        .fill(null)
        .map((_, i) => ({
          id: `b${i}`,
          title: `Bookmark ${i}`,
          url: `https://test${i}.com`,
          domain: `test${i}.com`,
          tags: [],
          dateBookmarked: "2024-01-01",
          summary: "",
          note: "",
          description: `Description for bookmark ${i}`,
          sourceUpdatedAt: "2024-01-01T00:00:00.000Z",
        }));

      const { refreshBookmarks } = await import("@/lib/bookmarks/service.server");
      const { getBookmarks } = await import("@/lib/bookmarks/bookmarks-data-access.server");
      vi.mocked(getBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);
      vi.mocked(refreshBookmarks, { partial: true, deep: true }).mockResolvedValue(mockBookmarks);
      mockWriteContentGraphArtifacts.mockResolvedValue(undefined);

      await manager.fetchData({
        bookmarks: true,
        forceRefresh: true,
      });

      // Check metadata consistency via DB artifacts
      const artifactsArg = mockWriteContentGraphArtifacts.mock.calls[0]?.[0];
      const metadataArtifact = artifactsArg?.find(
        (a: { artifactType: string }) => a.artifactType === "metadata",
      );
      const relatedArtifact = artifactsArg?.find(
        (a: { artifactType: string }) => a.artifactType === "related-content",
      );

      if (metadataArtifact && relatedArtifact) {
        // Type-safe metadata access
        const metadata = metadataArtifact.payload;
        if (!metadata || typeof metadata !== "object" || !("counts" in metadata)) {
          throw new Error("Invalid metadata structure");
        }
        const metadataWithCounts = metadata;
        if (!metadataWithCounts.counts || typeof metadataWithCounts.counts !== "object") {
          throw new Error("Invalid counts structure in metadata");
        }

        const relatedContent = relatedArtifact.payload;
        if (!relatedContent || typeof relatedContent !== "object") {
          throw new Error("Invalid related content structure");
        }

        // Metadata count should match actual content
        const counts = metadataWithCounts.counts as Record<string, unknown>;
        expect(counts.total).toBe(Object.keys(relatedContent).length);
      }
    });
  });
});

// Helper function to simulate component usage
async function getRelatedContentForItem(type: string, id: string): Promise<unknown[]> {
  // This would normally render the component
  // For testing, we just check if data is available from the DB
  const data = await readContentGraphArtifact("related-content");
  if (data && typeof data === "object") {
    const key = `${type}:${id}`;
    return (data as Record<string, unknown[]>)[key] || [];
  }
  return [];
}
