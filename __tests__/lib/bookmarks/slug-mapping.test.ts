/**
 * Test suite for bookmark slug mapping functionality
 */

import {
  generateSlugMapping,
  reconcileSlugMapping,
  saveSlugMapping,
  loadSlugMapping,
  getSlugForBookmark,
  getBookmarkIdFromSlug,
} from "@/lib/bookmarks/slug-manager";
import { resolveBookmarkIdFromSlug } from "@/lib/bookmarks/slug-helpers";
import type { BookmarkSlugMapping } from "@/types/schemas/bookmark";
import {
  getBookmarkIdBySlug,
  getSlugMappingRowsFromDatabase,
  type getBookmarkBySlugFromDatabase,
} from "@/lib/db/queries/bookmarks";

const queryMocks = vi.hoisted(() => ({
  getBookmarkIdBySlug: vi.fn<(slug: string) => Promise<string | null>>(),
  getBookmarkSelectById: vi.fn<(id: string) => Promise<boolean>>(),
}));

vi.mock("@/lib/db/queries/bookmarks", () => ({
  getSlugMappingRowsFromDatabase: vi.fn<typeof getSlugMappingRowsFromDatabase>(),
  getBookmarkBySlugFromDatabase: vi.fn<typeof getBookmarkBySlugFromDatabase>(),
  getBookmarkIdBySlug: queryMocks.getBookmarkIdBySlug,
  getBookmarkSelectById: async (id: string) =>
    (await queryMocks.getBookmarkSelectById(id)) ? { id } : null,
}));

vi.mock("@/lib/utils/logger");

const mockGetSlugMappingRows = vi.mocked(getSlugMappingRowsFromDatabase);
const mockGetBookmarkIdBySlug = vi.mocked(getBookmarkIdBySlug);

describe("Bookmark Slug Mapping", () => {
  const mockBookmarks = [
    {
      id: "bookmark1",
      url: "https://example.com",
      title: "Example Site",
    },
    {
      id: "bookmark2",
      url: "https://github.com/user/repo",
      title: "GitHub Repo",
    },
    {
      id: "bookmark3",
      url: "https://example.com",
      title: "Example Site Again",
    },
  ] as const satisfies Parameters<typeof generateSlugMapping>[0];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("generateSlugMapping", () => {
    it("should generate unique slugs for all bookmarks", () => {
      const mapping = generateSlugMapping(mockBookmarks);

      expect(mapping.count).toBe(3);
      expect(Object.keys(mapping.slugs)).toHaveLength(3);
      expect(Object.keys(mapping.reverseMap)).toHaveLength(3);

      // Check each bookmark has a slug
      expect(mapping.slugs.bookmark1).toBeDefined();
      expect(mapping.slugs.bookmark2).toBeDefined();
      expect(mapping.slugs.bookmark3).toBeDefined();
    });

    it("should preserve existing slugs when provided", () => {
      const bookmarksWithSlugs: Parameters<typeof generateSlugMapping>[0] = [
        { ...mockBookmarks[0], slug: "stable-example-slug" },
        { ...mockBookmarks[1], slug: "stable-github-slug" },
      ];

      const mapping = generateSlugMapping(bookmarksWithSlugs);

      expect(mapping.slugs.bookmark1?.slug).toBe("stable-example-slug");
      expect(mapping.slugs.bookmark2?.slug).toBe("stable-github-slug");
      expect(mapping.reverseMap["stable-example-slug"]).toBe("bookmark1");
      expect(mapping.reverseMap["stable-github-slug"]).toBe("bookmark2");
    });

    it("rejects an existing slug that is not a valid detail segment", () => {
      expect(() => generateSlugMapping([{ ...mockBookmarks[0], slug: "invalid/path" }])).toThrow();
    });

    it("should handle duplicate domains with numeric suffixes", () => {
      const mapping = generateSlugMapping(mockBookmarks);

      // Both example.com bookmarks should have different slugs
      const slug1 = mapping.slugs.bookmark1?.slug;
      const slug3 = mapping.slugs.bookmark3?.slug;
      if (slug1 === undefined || slug3 === undefined)
        throw new Error("Expected both example.com slugs");

      expect(slug1).not.toBe(slug3);
      expect(slug1).toContain("example-com");
      expect(slug3).toContain("example-com");

      // One should have a numeric suffix
      const suffixRegex = /-\d+$/;
      const hasSuffix = suffixRegex.test(slug1) || suffixRegex.test(slug3);
      expect(hasSuffix).toBe(true);
    });

    it("should create bidirectional mapping", () => {
      const mapping = generateSlugMapping(mockBookmarks);

      // For each slug in slugs, there should be a reverse mapping
      for (const [bookmarkId, entry] of Object.entries(mapping.slugs)) {
        expect(mapping.reverseMap[entry.slug]).toBe(bookmarkId);
      }
    });

    it("should be deterministic", () => {
      const mapping1 = generateSlugMapping(mockBookmarks);
      const mapping2 = generateSlugMapping(mockBookmarks);

      // The generated timestamp can be flaky, so we compare the important parts.
      expect(mapping1.count).toEqual(mapping2.count);
      expect(mapping1.slugs).toEqual(mapping2.slugs);
      expect(mapping1.reverseMap).toEqual(mapping2.reverseMap);
    });

    it("should handle empty bookmarks array", () => {
      const mapping = generateSlugMapping([]);

      expect(mapping.count).toBe(0);
      expect(Object.keys(mapping.slugs)).toHaveLength(0);
      expect(Object.keys(mapping.reverseMap)).toHaveLength(0);
    });
  });

  describe("reconcileSlugMapping", () => {
    it("keeps the persisted slug when a known bookmark changes title or input order", () => {
      const incoming: Parameters<typeof reconcileSlugMapping>[0] = [
        {
          id: "new-bookmark",
          url: "https://example.com/new",
          title: "New bookmark",
        },
        {
          id: "existing-bookmark",
          url: "https://github.com/example/renamed",
          title: "Renamed repository",
        },
      ];
      const persisted: Parameters<typeof reconcileSlugMapping>[1] = [
        { id: "existing-bookmark", slug: "github-com-original-repository" },
      ];

      const mapping = reconcileSlugMapping(incoming.toReversed(), persisted);

      expect(mapping.slugs["existing-bookmark"]?.slug).toBe("github-com-original-repository");
    });

    it("reserves a removed bookmark's slug for a new colliding bookmark", () => {
      const incoming: Parameters<typeof reconcileSlugMapping>[0] = [
        {
          id: "incoming-bookmark",
          url: "https://github.com/example/new-repository",
          title: "Release notes",
        },
      ];
      const persisted: Parameters<typeof reconcileSlugMapping>[1] = [
        { id: "removed-bookmark", slug: "github-com-release-notes" },
      ];

      const mapping = reconcileSlugMapping(incoming, persisted);
      const incomingSlug = mapping.slugs["incoming-bookmark"]?.slug;

      expect(incomingSlug).not.toBe("github-com-release-notes");
      expect(mapping.reverseMap["github-com-release-notes"]).toBeUndefined();
      expect(mapping.reverseMap[incomingSlug ?? ""]).toBe("incoming-bookmark");
    });

    it("is deterministic with persisted reservations", () => {
      const incoming: Parameters<typeof reconcileSlugMapping>[0] = [
        {
          id: "new-a",
          url: "https://github.com/example/a",
          title: "Release notes",
        },
        {
          id: "new-b",
          url: "https://github.com/example/b",
          title: "Release notes",
        },
      ];
      const persisted: Parameters<typeof reconcileSlugMapping>[1] = [
        { id: "removed-bookmark", slug: "github-com-release-notes" },
      ];

      const first = reconcileSlugMapping(incoming, persisted);
      const second = reconcileSlugMapping(incoming.toReversed(), persisted);

      expect(first.slugs).toEqual(second.slugs);
      expect(first.reverseMap).toEqual(second.reverseMap);
    });
  });

  describe("saveSlugMapping", () => {
    it("should validate and complete in PostgreSQL mode", async () => {
      await expect(saveSlugMapping(mockBookmarks)).resolves.toBeUndefined();
    });

    it("should allow compatibility overwrite flag", async () => {
      await expect(saveSlugMapping(mockBookmarks, false)).resolves.toBeUndefined();
    });
  });

  describe("loadSlugMapping", () => {
    const mockMappingRows = [
      {
        id: "bookmark1",
        slug: "example-com",
        url: "https://example.com",
        title: "Example",
      },
      {
        id: "bookmark2",
        slug: "github-com",
        url: "https://github.com",
        title: "GitHub",
      },
    ] satisfies [unknown, ...unknown[]];

    it("should load mapping from PostgreSQL rows", async () => {
      mockGetSlugMappingRows.mockResolvedValue(mockMappingRows);

      const result = await loadSlugMapping();

      expect(mockGetSlugMappingRows).toHaveBeenCalledTimes(1);
      expect(result).not.toBeNull();
      expect(result?.count).toBe(2);
      expect(result?.slugs.bookmark1?.slug).toBe("example-com");
      expect(result?.reverseMap["github-com"]).toBe("bookmark2");
    });

    it("should return null when no rows exist", async () => {
      mockGetSlugMappingRows.mockResolvedValue([]);

      const result = await loadSlugMapping();

      expect(result).toBeNull();
    });

    it("should return null when db read fails", async () => {
      mockGetSlugMappingRows.mockRejectedValue(new Error("db unavailable"));

      const result = await loadSlugMapping();

      expect(result).toBeNull();
    });

    it("rejects an invalid detail slug loaded from PostgreSQL", async () => {
      mockGetSlugMappingRows.mockResolvedValue([{ ...mockMappingRows[0], slug: "invalid/path" }]);

      await expect(loadSlugMapping()).resolves.toBeNull();
    });
  });

  describe("getSlugForBookmark", () => {
    const mockMapping: BookmarkSlugMapping = {
      version: "1.0.0",
      generated: new Date().toISOString(),
      count: 1,
      slugs: {
        bookmark1: {
          id: "bookmark1",
          slug: "test-slug",
          url: "https://test.com",
          title: "Test",
        },
      },
      reverseMap: {
        "test-slug": "bookmark1",
      },
      checksum: "checksum",
    };

    it("should return slug for existing bookmark", () => {
      const slug = getSlugForBookmark(mockMapping, "bookmark1");
      expect(slug).toBe("test-slug");
    });

    it("should return null for non-existent bookmark", () => {
      const slug = getSlugForBookmark(mockMapping, "unknown");
      expect(slug).toBeNull();
    });
  });

  describe("getBookmarkIdFromSlug", () => {
    const mockMapping: BookmarkSlugMapping = {
      version: "1.0.0",
      generated: new Date().toISOString(),
      count: 1,
      slugs: {
        bookmark1: {
          id: "bookmark1",
          slug: "test-slug",
          url: "https://test.com",
          title: "Test",
        },
      },
      reverseMap: {
        "test-slug": "bookmark1",
      },
      checksum: "checksum",
    };

    it("should return bookmark ID for existing slug", () => {
      const id = getBookmarkIdFromSlug(mockMapping, "test-slug");
      expect(id).toBe("bookmark1");
    });

    it("should return null for non-existent slug", () => {
      const id = getBookmarkIdFromSlug(mockMapping, "unknown-slug");
      expect(id).toBeNull();
    });
  });

  describe("resolveBookmarkIdFromSlug", () => {
    it("returns an indexed slug match without querying by ID", async () => {
      mockGetBookmarkIdBySlug.mockResolvedValue("bookmark1");

      await expect(resolveBookmarkIdFromSlug("example-com")).resolves.toBe("bookmark1");
      expect(queryMocks.getBookmarkSelectById).not.toHaveBeenCalled();
    });

    it("accepts an existing bookmark ID after the slug lookup misses", async () => {
      mockGetBookmarkIdBySlug.mockResolvedValue(null);
      queryMocks.getBookmarkSelectById.mockResolvedValue(true);

      await expect(resolveBookmarkIdFromSlug("bookmark1")).resolves.toBe("bookmark1");
      expect(queryMocks.getBookmarkSelectById).toHaveBeenCalledWith("bookmark1");
    });

    it.each([
      { requested: "github-com-mpfaffenberger-code-puppy", expected: "renamed" },
      { requested: "youtube-com-watch", expected: null },
      { requested: "missing", expected: null },
    ])(
      "resolves the URL-derived slug a renamed bookmark was first published under: $requested",
      async ({ requested, expected }) => {
        mockGetBookmarkIdBySlug.mockResolvedValue(null);
        queryMocks.getBookmarkSelectById.mockResolvedValue(false);
        mockGetSlugMappingRows.mockResolvedValue([
          {
            id: "renamed",
            slug: "github-com-code-puppy-agentic-ai",
            url: "https://github.com/mpfaffenberger/code_puppy",
            title: "Code Puppy: agentic AI",
          },
          {
            id: "video-1",
            slug: "youtube-com-first-talk",
            url: "https://www.youtube.com/watch?v=1",
            title: "First talk",
          },
          {
            id: "video-2",
            slug: "youtube-com-second-talk",
            url: "https://www.youtube.com/watch?v=2",
            title: "Second talk",
          },
        ]);

        await expect(resolveBookmarkIdFromSlug(requested)).resolves.toBe(expected);
      },
    );

    it("does not read the bookmark table again for each unknown slug", async () => {
      mockGetBookmarkIdBySlug.mockResolvedValue(null);
      queryMocks.getBookmarkSelectById.mockResolvedValue(false);
      mockGetSlugMappingRows.mockResolvedValue([]);

      await resolveBookmarkIdFromSlug("probe-1");
      await resolveBookmarkIdFromSlug("probe-2");
      await resolveBookmarkIdFromSlug("probe-3");

      expect(mockGetSlugMappingRows.mock.calls.length).toBeLessThanOrEqual(1);
    });
  });

  describe("Idempotency", () => {
    it("should generate same slugs regardless of bookmark order", () => {
      const shuffled = [...mockBookmarks].toReversed();

      const mapping1 = generateSlugMapping(mockBookmarks);
      const mapping2 = generateSlugMapping(shuffled);

      // Same bookmarks should get same slugs
      for (const [bookmarkId, entry] of Object.entries(mapping1.slugs)) {
        const shuffledEntry = mapping2.slugs[bookmarkId];
        if (!shuffledEntry) throw new Error(`Expected a shuffled slug for ${bookmarkId}`);
        expect(entry.slug).toBe(shuffledEntry.slug);
      }
    });
  });
});
