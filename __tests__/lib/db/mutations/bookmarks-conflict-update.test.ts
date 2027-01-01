import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { is, SQL } from "drizzle-orm";
import { PgDialect, type PgTable } from "drizzle-orm/pg-core";
import { calculateBookmarksChecksum } from "@/lib/bookmarks/utils";
import { mapUnifiedBookmarkToBookmarkInsert } from "@/lib/db/bookmark-record-mapper";
import {
  rawApiBookmarkSchema,
  unifiedBookmarkSchema,
  type UnifiedBookmark,
} from "@/types/schemas/bookmark";
import { ogResultSchema } from "@/types/seo/opengraph";
import { hashUrl } from "@/lib/utils/opengraph-utils";
import type { assertDatabaseWriteAllowed } from "@/lib/db/connection";
import type {
  getAllBookmarks,
  getBookmarkBySlugFromDatabase,
  getBookmarksIndexFromDatabase,
} from "@/lib/db/queries/bookmarks";
import type { readOgMetadata } from "@/lib/db/queries/opengraph";

const mocks = vi.hoisted(() => {
  const events: string[] = [];
  const onConflictDoUpdate = vi.fn<(conflictConfig: unknown) => Promise<undefined>>(
    async () => undefined,
  );
  const values = vi.fn<
    (rows: unknown, table: PgTable) => { onConflictDoUpdate: typeof onConflictDoUpdate }
  >(() => ({ onConflictDoUpdate }));
  const insert = vi.fn<
    (table: PgTable) => { values: (rows: unknown) => ReturnType<typeof values> }
  >((table) => ({ values: (rows) => values(rows, table) }));
  const where = vi.fn<(condition: unknown) => Promise<undefined>>(async () => undefined);
  const deleteRows = vi.fn<(table: unknown) => { where: typeof where }>(() => ({ where }));
  const execute = vi.fn<(query: SQL) => Promise<unknown[]>>(async () => {
    events.push("lock");
    return [];
  });
  const readPrior = vi.fn<(condition: unknown) => Promise<unknown[]>>(async () => []);
  const select = vi.fn<() => { from: () => { where: typeof readPrior } }>(() => ({
    from: () => ({ where: readPrior }),
  }));
  const transactionExecutor = { delete: deleteRows, execute, insert, select };
  const transaction = vi.fn<
    (operation: (executor: unknown) => Promise<unknown>) => Promise<unknown>
  >(async (operation) => {
    events.push("transaction");
    return operation(transactionExecutor);
  });
  const persistedSlugs: Array<{ id: string; slug: string; url: string; title: string }> = [];
  const getSlugMappingRows = vi.fn<(_executor: unknown) => Promise<typeof persistedSlugs>>(
    async () => {
      events.push("read");
      return persistedSlugs;
    },
  );

  return {
    assertDatabaseWriteAllowed: vi.fn<typeof assertDatabaseWriteAllowed>(),
    deleteRows,
    events,
    execute,
    getAllBookmarks: vi.fn<typeof getAllBookmarks>(),
    getBookmarksIndex: vi.fn<typeof getBookmarksIndexFromDatabase>(),
    getSlugMappingRows,
    insert,
    readOgMetadata: vi.fn<typeof readOgMetadata>(),
    onConflictDoUpdate,
    persistedSlugs,
    transaction,
    transactionExecutor,
    values,
    where,
    readPrior,
  };
});

vi.mock("@/lib/db/connection", () => ({
  assertDatabaseWriteAllowed: mocks.assertDatabaseWriteAllowed,
  db: {
    transaction: mocks.transaction,
  },
}));

vi.mock("@/lib/db/queries/bookmarks", () => ({
  getAllBookmarks: mocks.getAllBookmarks,
  getBookmarkBySlugFromDatabase: vi.fn<typeof getBookmarkBySlugFromDatabase>(),
  getBookmarksIndexFromDatabase: mocks.getBookmarksIndex,
  getSlugMappingRowsFromDatabase: mocks.getSlugMappingRows,
}));

vi.mock("@/lib/db/queries/opengraph", () => ({
  readOgMetadata: mocks.readOgMetadata,
}));

vi.mock("@/lib/utils/logger");

import {
  buildBookmarkConflictUpdate,
  upsertUnifiedBookmark,
  upsertUnifiedBookmarks,
} from "@/lib/db/mutations/bookmarks";

function buildBookmark(overrides: Partial<UnifiedBookmark> = {}): UnifiedBookmark {
  const timestamp = "2026-01-01T00:00:00.000Z";
  return unifiedBookmarkSchema.parse({
    id: "bm-1",
    slug: "example-com-bm-1",
    url: "https://example.com/article",
    title: "Example",
    description: "An example bookmark",
    tags: [],
    dateBookmarked: timestamp,
    sourceUpdatedAt: timestamp,
    ...overrides,
  });
}

function buildInsert(overrides: Partial<UnifiedBookmark> = {}) {
  return mapUnifiedBookmarkToBookmarkInsert(buildBookmark(overrides));
}

function renderFirstTransactionQuery(): { sql: string; params: unknown[] } {
  const query = (mocks.execute.mock.calls[0] as unknown[] | undefined)?.[0];
  if (!is(query, SQL)) throw new Error("Expected transaction lock SQL.");
  return new PgDialect().sqlToQuery(query);
}

beforeEach(() => {
  mocks.assertDatabaseWriteAllowed.mockClear();
  mocks.deleteRows.mockClear();
  mocks.events.length = 0;
  mocks.execute.mockClear();
  mocks.getSlugMappingRows.mockClear();
  mocks.insert.mockClear();
  mocks.onConflictDoUpdate.mockClear();
  mocks.persistedSlugs.length = 0;
  mocks.transaction.mockClear();
  mocks.values.mockClear();
  mocks.where.mockClear();
  mocks.readPrior.mockReset().mockResolvedValue([]);
});

describe("bounded bookmark refresh", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("reports an upstream refusal once and releases the in-flight refresh", async () => {
    vi.stubEnv("SELECTIVE_OG_REFRESH", undefined);
    const refusal = new Error("Bookmark list rejected the request with status 401");
    const nextRefusal = new Error("Bookmark list rejected the request with status 403");
    const refresh = vi
      .fn<() => Promise<UnifiedBookmark[]>>()
      .mockRejectedValueOnce(refusal)
      .mockRejectedValueOnce(nextRefusal);
    using loggedFailure = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { refreshAndPersistBookmarks, setRefreshBookmarksCallback } =
      await import("@/lib/bookmarks/refresh-logic.server");
    setRefreshBookmarksCallback(refresh);

    await expect(refreshAndPersistBookmarks()).rejects.toBe(refusal);
    await expect(refreshAndPersistBookmarks()).rejects.toBe(nextRefusal);
    expect(loggedFailure.mock.calls.map(([, error]: unknown[]) => error)).toEqual([
      String(refusal),
      String(nextRefusal),
    ]);
  });

  it.each([
    { path: "forced full", force: true, testLimit: "1", metadataLimit: undefined },
    { path: "forced metadata-only", force: true, testLimit: "1", metadataLimit: "2" },
    { path: "metadata-capped", force: true, testLimit: "2", metadataLimit: "1" },
    { path: "unchanged-source", force: false, testLimit: "1", metadataLimit: undefined },
  ])("replaces the complete taxonomy during a $path refresh", async (scenario) => {
    const apiOrigin = "https://bookmarks.example.test";
    vi.stubEnv("BOOKMARKS_API_URL", apiOrigin);
    vi.stubEnv("BOOKMARKS_LIST_ID", "fixture-list");
    vi.stubEnv("BOOKMARK_BEARER_TOKEN", "fixture-token");
    vi.stubEnv("IS_DATA_UPDATER", "true");
    vi.stubEnv("S3_TEST_MODE", "NORMAL");
    vi.stubEnv("S3_TEST_LIMIT", scenario.testLimit);
    vi.stubEnv("S3_READ_ONLY", "true");
    vi.stubEnv("SELECTIVE_OG_REFRESH", undefined);
    vi.stubEnv("AI_DEFAULT_EMBEDDING_MODEL", undefined);
    vi.stubEnv("BOOKMARK_METADATA_ONLY_REFRESH", scenario.metadataLimit ? "true" : undefined);
    vi.stubEnv("BOOKMARK_METADATA_REFRESH_LIMIT", scenario.metadataLimit);
    vi.resetModules();

    const first = buildBookmark({
      id: "recipe",
      slug: "recipe",
      url: "https://example.com/recipe",
      ogTitle: "Earlier recipe preview",
      tags: ["Cooking"],
    });
    const second = buildBookmark({
      id: "trail",
      slug: "trail",
      url: "https://example.com/trail",
      ogTitle: "Earlier trail preview",
      tags: ["Hiking"],
    });
    const source = [first, second].map((bookmark) =>
      rawApiBookmarkSchema.parse({
        id: bookmark.id,
        createdAt: bookmark.dateBookmarked,
        modifiedAt: bookmark.sourceUpdatedAt,
        title: bookmark.title,
        archived: false,
        favourited: false,
        note: null,
        summary: null,
        tags: bookmark.tags.map((name) => ({ id: name, name, attachedBy: "user" })),
        content: { type: "link", url: bookmark.url, title: null, description: null },
      }),
    );
    const prior = [scenario.force ? { ...first, tags: ["Cooking", "Removed"] } : first, second];
    mocks.getAllBookmarks.mockResolvedValue(prior);
    mocks.readPrior.mockResolvedValue(prior.map(mapUnifiedBookmarkToBookmarkInsert));
    mocks.getBookmarksIndex.mockResolvedValue({
      count: prior.length,
      checksum: calculateBookmarksChecksum(prior),
      pageSize: 24,
      totalPages: 1,
      lastModified: first.sourceUpdatedAt,
      lastFetchedAt: 0,
      lastAttemptedAt: 0,
    });
    const previews = new Map(
      [first, second].map((bookmark) => [
        hashUrl(bookmark.url),
        ogResultSchema.parse({
          url: bookmark.url,
          title: `New ${bookmark.id} preview`,
          imageUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=",
          source: "cache",
          timestamp: Date.now(),
        }),
      ]),
    );
    mocks.readOgMetadata.mockImplementation(async (hash) => previews.get(hash) ?? null);
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (url) => {
        const fixtureUrl = `${apiOrigin}/api/v1/lists/fixture-list/bookmarks?includeContent=true`;
        if (url !== fixtureUrl) {
          throw new Error("Unexpected request in the bookmark refresh fixture");
        }
        return Response.json({ bookmarks: source, nextCursor: null });
      }),
    );

    const { refreshBookmarksData } = await import("@/lib/bookmarks/bookmarks");
    const { refreshAndPersistBookmarks, setRefreshBookmarksCallback } =
      await import("@/lib/bookmarks/refresh-logic.server");
    const { bookmarks } = await import("@/lib/db/schema/bookmarks");
    const { bookmarkTagIndexState, bookmarkTagLinks } =
      await import("@/lib/db/schema/bookmark-taxonomy");
    setRefreshBookmarksCallback(refreshBookmarksData);

    await refreshAndPersistBookmarks(scenario.force);

    const rowsWrittenTo = (table: PgTable) =>
      mocks.values.mock.calls.flatMap(([rows, target]) => (target === table ? rows : []));
    expect(rowsWrittenTo(bookmarks)).toMatchObject([
      { id: "recipe", url: first.url, ogTitle: "New recipe preview" },
      { id: "trail", url: second.url, ogTitle: "Earlier trail preview" },
    ]);
    expect(mocks.deleteRows).toHaveBeenCalledWith(bookmarkTagLinks);
    expect(rowsWrittenTo(bookmarkTagLinks)).toMatchObject([
      { bookmarkId: "recipe", tagSlug: "cooking" },
      { bookmarkId: "trail", tagSlug: "hiking" },
    ]);
    expect(mocks.deleteRows).toHaveBeenCalledWith(bookmarkTagIndexState);
    expect(rowsWrittenTo(bookmarkTagIndexState)).toMatchObject([
      { tagSlug: "cooking", count: 1 },
      { tagSlug: "hiking", count: 1 },
    ]);
  });
});

describe("buildBookmarkConflictUpdate", () => {
  it("keeps the locked hydration result including explicit rejected-field nulls", () => {
    const set = buildBookmarkConflictUpdate(buildInsert({ scrapedContentText: undefined }));
    expect(set.scrapedContentText).toBeNull();
  });

  it("passes source-owned Karakeep fields through for overwrite", () => {
    const set = buildBookmarkConflictUpdate(
      buildInsert({ title: "Updated title", description: "Updated description" }),
    );

    expect(set.title).toBe("Updated title");
    expect(set.description).toBe("Updated description");
    expect(set.url).toBe("https://example.com/article");
    expect("id" in set).toBe(false);
  });
});

describe("bookmark refresh writes", () => {
  it("preserves healthy archived enrichment for a blocked recapture inside the write transaction", async () => {
    mocks.readPrior.mockResolvedValueOnce([
      buildInsert({
        scrapedContentText: "A healthy original article.",
        ogTitle: "Original article",
      }),
    ]);
    await upsertUnifiedBookmark(
      buildBookmark({
        content: {
          type: "link",
          url: "https://example.com/article",
          title: "Saved link from example.com",
          description: "Source unavailable",
          crawlStatus: "blocked",
        },
      }),
    );
    expect(mocks.values.mock.calls[0]?.[0]).toMatchObject({
      scrapedContentText: "A healthy original article.",
      ogTitle: "Original article",
    });
  });

  it("does not resurrect a custom-titled challenge body during a clean partial recapture", async () => {
    mocks.readPrior.mockResolvedValueOnce([
      buildInsert({
        title: "My paper",
        scrapedContentText: "Enable JavaScript and cookies to continue",
        ogTitle: "Just a moment...",
      }),
    ]);
    await upsertUnifiedBookmark(buildBookmark());
    expect(mocks.values.mock.calls[0]?.[0]).toMatchObject({
      scrapedContentText: null,
      ogTitle: null,
    });
  });

  it("does not write when the locked archive read fails", async () => {
    mocks.readPrior.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(upsertUnifiedBookmark(buildBookmark())).rejects.toThrow("database unavailable");
    expect(mocks.values).not.toHaveBeenCalled();
  });
  it("locks before reading slug ownership and writes the reconciled dataset in that transaction", async () => {
    mocks.persistedSlugs.push({
      id: "removed-bookmark",
      slug: "github-com-release-notes",
      url: "https://github.com/example/removed",
      title: "Release notes",
    });
    const incoming = buildBookmark({
      id: "incoming-bookmark",
      slug: "github-com-release-notes",
      url: "https://github.com/example/current",
      title: "Release notes",
    });

    const reconciled = await upsertUnifiedBookmarks([incoming]);
    const insertedBookmark = (mocks.values.mock.calls[0] as unknown[] | undefined)?.[0] as
      | { slug?: string }
      | undefined;

    expect(renderFirstTransactionQuery().sql).toContain(
      "lock table bookmarks in share row exclusive mode",
    );
    expect(mocks.events.slice(0, 3)).toEqual(["transaction", "lock", "read"]);
    expect(mocks.getSlugMappingRows).toHaveBeenCalledWith(mocks.transactionExecutor);
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(reconciled[0]?.slug).not.toBe("github-com-release-notes");
    expect(insertedBookmark?.slug).toBe(reconciled[0]?.slug);
    expect(incoming.slug).toBe("github-com-release-notes");
  });

  it("routes a single bookmark write through the same persisted-slug reconciliation", async () => {
    mocks.persistedSlugs.push({
      id: "bm-1",
      slug: "stable-bookmark-url",
      url: "https://example.com/article",
      title: "Original title",
    });

    await upsertUnifiedBookmark(buildBookmark({ slug: "newly-generated-url", title: "Renamed" }));

    const insertedBookmark = (mocks.values.mock.calls[0] as unknown[] | undefined)?.[0] as
      | { slug?: string }
      | undefined;
    expect(insertedBookmark?.slug).toBe("stable-bookmark-url");
    expect(mocks.getSlugMappingRows).toHaveBeenCalledWith(mocks.transactionExecutor);
    expect(mocks.deleteRows).not.toHaveBeenCalled();
  });

  it("propagates a database conflict instead of swallowing it", async () => {
    mocks.onConflictDoUpdate.mockRejectedValueOnce(new Error("duplicate key value"));

    await expect(upsertUnifiedBookmarks([buildBookmark()])).rejects.toThrow("duplicate key value");

    expect(mocks.transaction).toHaveBeenCalledOnce();
  });
});
