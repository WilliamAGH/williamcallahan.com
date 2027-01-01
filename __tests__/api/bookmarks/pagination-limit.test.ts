import { z } from "zod/v4";
import { NextRequest } from "next/server.js";
import { GET } from "@/app/api/bookmarks/route";
import { getBookmarks, getBookmarksIndex, getBookmarksPage } from "@/lib/bookmarks/service.server";
// Import BOOKMARKS_PER_PAGE lazily within isolated module to avoid global cache interfering with env-config tests
// Placeholder variable – will be set in beforeAll
let BOOKMARKS_PER_PAGE: number;
import type { BookmarkSlugMapping, UnifiedBookmark } from "@/types/schemas/bookmark";

// Mock dependencies used inside the route
vi.mock("@/lib/bookmarks/service.server");
vi.mock("@/lib/bookmarks/slug-manager");
vi.mock("@/lib/db/queries/discovery-scores");

import * as slugManagerModule from "@/lib/bookmarks/slug-manager";

const mockGetBookmarks = vi.mocked(getBookmarks, { partial: true, deep: true });
const mockGetBookmarksIndex = vi.mocked(getBookmarksIndex);
const mockGetBookmarksPage = vi.mocked(getBookmarksPage, { partial: true, deep: true });
const slugManager = vi.mocked(slugManagerModule);
const loadSlugMapping = vi.mocked(slugManager.loadSlugMapping);

type PaginationBookmark = Pick<
  UnifiedBookmark,
  "id" | "url" | "title" | "description" | "tags" | "dateBookmarked"
>;

describe("Bookmark API – large limit behavior", () => {
  let mockBookmarks: PaginationBookmark[];

  beforeAll(async () => {
    vi.resetModules();
    const constants = await import("@/lib/constants");
    BOOKMARKS_PER_PAGE = constants.BOOKMARKS_PER_PAGE;
    mockBookmarks = Array.from({ length: BOOKMARKS_PER_PAGE + 6 }).map((_, i) => ({
      id: `bm-${i}`,
      url: `https://example${i}.com`,
      title: `Bookmark ${i}`,
      description: `Description ${i}`,
      tags: [],
      dateBookmarked: "2025-01-01",
    }));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBookmarks.mockResolvedValue(mockBookmarks);
    mockGetBookmarksIndex.mockImplementation(async (limit) => ({
      count: mockBookmarks.length,
      totalPages: Math.ceil(mockBookmarks.length / (limit || BOOKMARKS_PER_PAGE)),
      pageSize: limit || BOOKMARKS_PER_PAGE,
      lastModified: "2025-01-01T00:00:00.000Z",
      lastFetchedAt: Date.now(),
      lastAttemptedAt: Date.now(),
      checksum: "mock-checksum",
    }));
    mockGetBookmarksPage.mockResolvedValue(mockBookmarks);

    // Mock slug mapping for bookmarks with correct typing and reverse map
    const slugs: BookmarkSlugMapping["slugs"] = Object.fromEntries(
      mockBookmarks.map((bookmark) => [
        bookmark.id,
        {
          id: bookmark.id,
          slug: `mock-slug-${bookmark.id}`,
          url: bookmark.url,
          title: bookmark.title ?? bookmark.url,
        },
      ]),
    );
    const reverseMap: BookmarkSlugMapping["reverseMap"] = Object.fromEntries(
      Object.entries(slugs).map(([id, entry]) => [entry.slug, id]),
    );
    const mockSlugMapping: BookmarkSlugMapping = {
      slugs,
      reverseMap,
      version: "1.0.0",
      generated: "2025-01-01T00:00:00.000Z",
      count: mockBookmarks.length,
      checksum: "mock-checksum",
    };
    loadSlugMapping.mockResolvedValue(mockSlugMapping);
  });

  it("returns the full dataset when limit exceeds BOOKMARKS_PER_PAGE", async () => {
    const request = new NextRequest(
      "http://localhost:3000/api/bookmarks?limit=1000&page=1&feed=latest",
    );

    const response = await GET(request);
    const data = z
      .object({
        data: z.array(z.unknown()),
        meta: z.object({ pagination: z.object({ limit: z.number(), total: z.number() }) }),
      })
      .parse(await response.json());

    expect(response.status).toBe(200);
    expect(Array.isArray(data.data)).toBe(true);
    expect(data.data).toHaveLength(mockBookmarks.length);
    expect(data.meta.pagination.limit).toBe(100);
    expect(data.meta.pagination.total).toBe(mockBookmarks.length);
  });

  afterAll(() => {
    vi.doUnmock("@/lib/bookmarks/service.server");
    vi.doUnmock("@/lib/bookmarks/slug-manager");
    vi.resetModules();
  });
});
