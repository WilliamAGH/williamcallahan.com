import { beforeEach, describe, expect, it, vi } from "vitest";
import { calculateBookmarksChecksum } from "@/lib/bookmarks/utils";
import type { BookmarksIndex, RawApiBookmark, UnifiedBookmark } from "@/types/schemas/bookmark";
import type { getAllBookmarks, getBookmarksIndexFromDatabase } from "@/lib/db/queries/bookmarks";

const mockGetBookmarksIndexFromDatabase = vi.fn<typeof getBookmarksIndexFromDatabase>();
const mockGetAllBookmarks = vi.fn<typeof getAllBookmarks>();

vi.mock("@/lib/db/queries/bookmarks", () => ({
  getBookmarksIndexFromDatabase: (...args: Parameters<typeof getBookmarksIndexFromDatabase>) =>
    mockGetBookmarksIndexFromDatabase(...args),
  getAllBookmarks: (...args: Parameters<typeof getAllBookmarks>) => mockGetAllBookmarks(...args),
}));

import { validateChecksumAndGetCached } from "@/lib/bookmarks/refresh-helpers";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const MODIFIED_AT = "2026-02-01T00:00:00.000Z";

function buildIndex(count: number, checksum: string): BookmarksIndex {
  return {
    count,
    checksum,
    totalPages: 0,
    pageSize: 24,
    lastModified: "2024-01-01T00:00:00.000Z",
    lastFetchedAt: 0,
    lastAttemptedAt: 0,
  };
}

function buildRaw(id: string, modifiedAt = MODIFIED_AT): RawApiBookmark {
  return {
    id,
    createdAt: CREATED_AT,
    modifiedAt,
    title: `Bookmark ${id}`,
    archived: false,
    favourited: false,
    taggingStatus: null,
    summarizationStatus: null,
    note: null,
    summary: null,
    tags: [],
    content: {
      type: "link",
      url: `https://example.com/${id}`,
      title: `Bookmark ${id}`,
      description: null,
    },
  };
}

function buildCached(id: string, overrides: Partial<UnifiedBookmark> = {}): UnifiedBookmark {
  return {
    id,
    slug: `example-com-${id}`,
    url: `https://example.com/${id}`,
    title: `Bookmark ${id}`,
    description: "",
    tags: [],
    dateBookmarked: CREATED_AT,
    modifiedAt: MODIFIED_AT,
    sourceUpdatedAt: MODIFIED_AT,
    ...overrides,
  };
}

describe("validateChecksumAndGetCached", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([false, true])(
    "reuses enriched source members with retained history: %s",
    async (retainHistory) => {
      const raw = [buildRaw("a"), buildRaw("b")];
      const selected = [
        buildCached("b", {
          summary: "Persisted summary",
          ogImage: "https://example.com/image.png",
        }),
        buildCached("a"),
      ];
      const cached = retainHistory ? [...selected, buildCached("c", { slug: "" })] : selected;
      mockGetBookmarksIndexFromDatabase.mockResolvedValue(
        buildIndex(raw.length, calculateBookmarksChecksum(selected)),
      );
      mockGetAllBookmarks.mockResolvedValue(cached);

      const result = await validateChecksumAndGetCached(raw, false);

      expect(result.cached).toEqual(selected);
      expect(result.cached?.[0]).toMatchObject({
        id: "b",
        summary: "Persisted summary",
        ogImage: "https://example.com/image.png",
      });
      expect(cached.map((bookmark) => bookmark.id)).toEqual(
        retainHistory ? ["b", "a", "c"] : ["b", "a"],
      );
    },
  );

  it.each([
    {
      reason: "a source ID is missing despite equal durable counts",
      ids: ["a", "c"],
      stale: false,
      indexCount: 2,
    },
    {
      reason: "cached modification differs from the matching index",
      ids: ["a", "b"],
      stale: true,
      indexCount: 2,
    },
    {
      reason: "the index count differs from the source",
      ids: ["a", "b"],
      stale: false,
      indexCount: 3,
    },
  ])("rejects cache when $reason", async ({ ids, stale, indexCount }) => {
    const raw = [buildRaw("a"), buildRaw("b")];
    mockGetBookmarksIndexFromDatabase.mockResolvedValue(
      buildIndex(indexCount, calculateBookmarksChecksum([buildCached("a"), buildCached("b")])),
    );
    mockGetAllBookmarks.mockResolvedValue(
      ids.map((id) => buildCached(id, stale && id === "b" ? { modifiedAt: CREATED_AT } : {})),
    );

    const result = await validateChecksumAndGetCached(raw, false);

    expect(result.cached).toBeNull();
  });

  it("rejects duplicate source IDs despite matching index and durable counts", async () => {
    const raw = [buildRaw("a"), buildRaw("a")];
    const cached = [buildCached("a"), buildCached("b")];
    mockGetBookmarksIndexFromDatabase.mockResolvedValue(
      buildIndex(raw.length, calculateBookmarksChecksum([buildCached("a"), buildCached("a")])),
    );
    mockGetAllBookmarks.mockResolvedValue(cached);

    const result = await validateChecksumAndGetCached(raw, false);

    expect(result.cached).toBeNull();
  });

  it("returns null cache when a bookmark's modifiedAt changed upstream", async () => {
    const raw = [buildRaw("a"), buildRaw("b", "2026-03-01T00:00:00.000Z")];
    const cached = [buildCached("a"), buildCached("b")];
    mockGetBookmarksIndexFromDatabase.mockResolvedValue(
      buildIndex(cached.length, calculateBookmarksChecksum(cached)),
    );
    mockGetAllBookmarks.mockResolvedValue(cached);

    const result = await validateChecksumAndGetCached(raw, false);

    expect(result.cached).toBeNull();
  });

  it("skips the cache entirely when force is requested", async () => {
    const result = await validateChecksumAndGetCached([buildRaw("a")], true);

    expect(result.cached).toBeNull();
    expect(mockGetBookmarksIndexFromDatabase).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "checks source images only (asset in source: %s)",
    async (assetInSource) => {
      const previousUpdater = process.env.IS_DATA_UPDATER;
      process.env.IS_DATA_UPDATER = "true";
      const withoutAsset = buildCached("b");
      const cached = [
        withoutAsset,
        buildCached("a", {
          content: {
            type: "link",
            url: "https://example.com/a",
            title: "Bookmark a",
            description: null,
            imageAssetId: "asset-1",
          },
          ogImage: "/api/assets/asset-1",
          ogImageExternal: "/api/assets/asset-1",
        }),
      ];
      const selected = assetInSource ? cached : [withoutAsset];
      const raw = assetInSource ? [buildRaw("a"), buildRaw("b")] : [buildRaw("b")];
      mockGetBookmarksIndexFromDatabase.mockResolvedValue(
        buildIndex(raw.length, calculateBookmarksChecksum(selected)),
      );
      mockGetAllBookmarks.mockResolvedValue(cached);

      try {
        const result = await validateChecksumAndGetCached(raw, false);

        expect(result.cached).toEqual(assetInSource ? null : selected);
        expect(mockGetAllBookmarks).toHaveBeenCalled();
      } finally {
        if (previousUpdater === undefined) {
          delete process.env.IS_DATA_UPDATER;
        } else {
          process.env.IS_DATA_UPDATER = previousUpdater;
        }
      }
    },
  );
});

describe("Bookmark refresh in the test updater", () => {
  it.each([true, false])("handles a 401 with cached rows (live smoke: %s)", async (liveSmoke) => {
    using loggedFailure = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", liveSmoke ? "test" : "development");
    vi.stubEnv("IS_DATA_UPDATER", "true");
    vi.stubEnv("S3_TEST_MODE", "NORMAL");
    vi.stubEnv("BOOKMARKS_API_URL", "https://bookmarks.example.test");
    vi.stubEnv("BOOKMARKS_LIST_ID", "smoke-list");
    vi.stubEnv("BOOKMARK_BEARER_TOKEN", "fixture-token");
    vi.resetModules();
    const selected = buildCached("a", { summary: "Persisted enrichment" });
    mockGetAllBookmarks.mockResolvedValue([selected, buildCached("history")]);
    mockGetBookmarksIndexFromDatabase.mockResolvedValue(
      buildIndex(1, calculateBookmarksChecksum([selected])),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 })),
    );
    const { refreshBookmarksData } = await import("@/lib/bookmarks/bookmarks");

    if (liveSmoke) {
      await expect(refreshBookmarksData()).rejects.toThrow(/401/);
    } else {
      const bookmarks = await refreshBookmarksData();
      expect(bookmarks.map(({ id }) => id)).toEqual(["a", "history"]);
      expect(bookmarks[0]?.summary).toBe("Persisted enrichment");
    }
    expect(loggedFailure).toHaveBeenCalledWith(expect.stringContaining("failed with status 401"));
  });

  it("rejects invalid live configuration instead of returning cached bookmarks", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("IS_DATA_UPDATER", "true");
    vi.stubEnv("S3_TEST_MODE", "NORMAL");
    vi.stubEnv("BOOKMARKS_API_URL", "https://bookmarks.example.test");
    vi.stubEnv("BOOKMARKS_LIST_ID", "smoke-list");
    vi.stubEnv("BOOKMARK_BEARER_TOKEN", "bad token");
    vi.resetModules();
    mockGetAllBookmarks.mockResolvedValue([buildCached("a")]);
    const fetchSpy = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected fetch"));
    vi.stubGlobal("fetch", fetchSpy);
    const { refreshBookmarksData } = await import("@/lib/bookmarks/bookmarks");

    await expect(refreshBookmarksData()).rejects.toThrow("requires valid bookmark API settings");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(["FULL", "normal", "LIVE", ""])(
    "refuses test updater mode %j instead of returning cached bookmarks",
    async (mode) => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("IS_DATA_UPDATER", "true");
      vi.stubEnv("S3_TEST_MODE", mode);
      vi.resetModules();
      mockGetAllBookmarks.mockResolvedValue([buildCached("a")]);
      const fetchSpy = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected fetch"));
      vi.stubGlobal("fetch", fetchSpy);
      const { refreshBookmarksData } = await import("@/lib/bookmarks/bookmarks");

      await expect(refreshBookmarksData()).rejects.toThrow("S3_TEST_MODE must be DRY or NORMAL");
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    { mode: "NORMAL", label: "valid inputs", token: "fixture-token", expectedIds: ["a"] },
    { mode: "DRY", label: "valid inputs", token: "fixture-token", expectedIds: ["a", "history"] },
  ])("returns $expectedIds in $mode with $label", async ({ mode, token, expectedIds }) => {
    vi.stubEnv("IS_DATA_UPDATER", "true");
    vi.stubEnv("S3_TEST_MODE", mode);
    vi.stubEnv("BOOKMARKS_API_URL", "https://bookmarks.example.test");
    vi.stubEnv("BOOKMARKS_LIST_ID", "smoke-list");
    vi.stubEnv("BOOKMARK_BEARER_TOKEN", token);
    vi.resetModules();

    const selected = buildCached("a", { summary: "Persisted enrichment" });
    mockGetAllBookmarks.mockResolvedValue([selected, buildCached("history")]);
    mockGetBookmarksIndexFromDatabase.mockResolvedValue(
      buildIndex(1, calculateBookmarksChecksum([selected])),
    );
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ bookmarks: [buildRaw("a")], nextCursor: null })),
    );

    const { refreshBookmarksData } = await import("@/lib/bookmarks/bookmarks");
    const bookmarks = await refreshBookmarksData();

    expect(bookmarks.map(({ id }) => id)).toEqual(expectedIds);
    expect(bookmarks[0]?.summary).toBe("Persisted enrichment");
  });
});
