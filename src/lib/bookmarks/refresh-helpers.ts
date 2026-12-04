/**
 * @file Helper functions for bookmark refresh operations.
 *
 * These functions handle fetch, checksum gating, normalization,
 * enrichment, and PostgreSQL fallback loading.
 *
 * @module lib/bookmarks/refresh-helpers
 */

import { BOOKMARKS_API_CONFIG } from "@/lib/constants";
import { retryWithThrow } from "@/lib/utils/retry";
import { normalizeBookmarks } from "./normalize";
import { processBookmarksInBatches } from "./enrich-opengraph";
import { calculateBookmarksChecksum } from "./utils";
import { needsKarakeepImageUpgrade } from "./enrichment-hydration";

import {
  type UnifiedBookmark,
  type RawApiBookmark,
  type BookmarksApiResponse as ApiResponse,
  bookmarksApiResponseSchema,
} from "@/types/schemas/bookmark";
import type { BookmarksApiContext, ChecksumResult } from "@/types/bookmark";

// Re-export types for backward compatibility
export type { BookmarksApiContext, ChecksumResult };

let bookmarkQueryModulePromise: Promise<typeof import("@/lib/db/queries/bookmarks")> | null = null;

const loadBookmarkQueryModule = async (): Promise<typeof import("@/lib/db/queries/bookmarks")> => {
  bookmarkQueryModulePromise ??= import("@/lib/db/queries/bookmarks");
  return bookmarkQueryModulePromise;
};

const isTransientPageFetchFailure = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;

  const name = Reflect.get(error, "name");
  if (name === "TimeoutError") return true;

  const message = Reflect.get(error, "message");
  return (
    typeof message === "string" &&
    /(?:timeout|timed out|fetch failed|network|econnreset|econnrefused|etimedout|enotfound)/i.test(
      message,
    )
  );
};

export class EmptyBookmarksApiResponseError extends Error {
  constructor(pageCount: number) {
    super(
      `[refreshBookmarksData] Bookmarks API returned zero bookmarks across ${pageCount} page(s); refusing stale database fallback.`,
    );
    this.name = "EmptyBookmarksApiResponseError";
  }
}

/** Validates required environment configuration and returns API context. */
export function validateApiConfig(): BookmarksApiContext {
  const bookmarksListId = BOOKMARKS_API_CONFIG.LIST_ID;
  if (!bookmarksListId) {
    console.error(
      "[refreshBookmarksData] CRITICAL_CONFIG: BOOKMARKS_LIST_ID environment variable is not set.",
    );
    throw new Error("CRITICAL_CONFIG: BOOKMARKS_LIST_ID environment variable is not set.");
  }

  const bearerToken = BOOKMARKS_API_CONFIG.BEARER_TOKEN;
  if (!bearerToken) {
    console.error(
      "[refreshBookmarksData] CRITICAL_CONFIG: BOOKMARK_BEARER_TOKEN environment variable is not set.",
    );
    throw new Error("CRITICAL_CONFIG: BOOKMARK_BEARER_TOKEN environment variable is not set.");
  }

  const apiUrl = BOOKMARKS_API_CONFIG.API_URL;
  if (!apiUrl) {
    throw new Error("CRITICAL_CONFIG: BOOKMARKS_API_URL environment variable is not set.");
  }

  return {
    apiUrl: `${apiUrl}/lists/${bookmarksListId}/bookmarks`,
    requestHeaders: {
      Accept: "application/json",
      Authorization: `Bearer ${bearerToken}`,
    },
  };
}

/** Handles test environment by returning PostgreSQL data or an empty array. */
export async function handleTestEnvironment(): Promise<UnifiedBookmark[] | null> {
  if (process.env.NODE_ENV !== "test") return null;

  try {
    const { getAllBookmarks } = await loadBookmarkQueryModule();
    const existingBookmarks = await getAllBookmarks();
    if (existingBookmarks.length > 0) {
      console.log(
        "[refreshBookmarksData] Test mode: returning bookmarks from PostgreSQL persistence",
      );
      return existingBookmarks;
    }
  } catch (error) {
    console.warn(
      "[refreshBookmarksData] Test mode: PostgreSQL read unavailable, returning empty dataset:",
      String(error),
    );
  }

  console.log("[refreshBookmarksData] Test mode: no PostgreSQL data, returning empty dataset");
  return [];
}

/** Fetches all pages from the bookmarks API with pagination. */
export async function fetchAllPagesFromApi(ctx: BookmarksApiContext): Promise<RawApiBookmark[]> {
  const apiUrl = new URL(ctx.apiUrl);
  const upstream = `${apiUrl.origin}${apiUrl.pathname}`;
  const deadlineMs = BOOKMARKS_API_CONFIG.REQUEST_TIMEOUT_MS;
  console.log(`[refreshBookmarksData] Fetching all bookmarks from API: ${upstream}`);
  const allRawBookmarks: RawApiBookmark[] = [];
  let cursor: string | null = null;
  let pageCount = 0;

  do {
    pageCount += 1;
    const pageUrl = cursor
      ? `${ctx.apiUrl}?cursor=${encodeURIComponent(cursor)}&includeContent=true`
      : `${ctx.apiUrl}?includeContent=true`;
    console.log(`[refreshBookmarksData] Fetching page ${pageCount}: ${upstream}`);
    let attempt = 0;
    let phase = "fetch";
    const pageContext = () =>
      `upstream=${upstream} page=${pageCount} phase=${phase} deadlineMs=${deadlineMs} attempt=${attempt}`;

    try {
      const pageResponse = await retryWithThrow(
        () => {
          attempt += 1;
          return fetch(pageUrl, {
            method: "GET",
            headers: ctx.requestHeaders,
            signal: AbortSignal.timeout(deadlineMs),
            redirect: "follow",
          });
        },
        {
          maxRetries: 1,
          baseDelay: 1_000,
          maxBackoff: 1_000,
          isRetryable: isTransientPageFetchFailure,
          onRetry: (error) =>
            console.warn(`[refreshBookmarksData] Retrying page (${pageContext()})`, error),
        },
      );

      phase = "response-body";
      if (!pageResponse.ok) {
        const responseText = await pageResponse.text();
        throw new Error(
          `API request to ${upstream} failed with status ${pageResponse.status}: ${responseText}`,
        );
      }

      const raw: unknown = await pageResponse.json();
      phase = "response-validation";
      const parsed = bookmarksApiResponseSchema.safeParse(raw);
      if (!parsed.success) {
        console.error(
          "[refreshBookmarksData] Invalid API response shape:",
          parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        );
        throw new Error("Invalid bookmarks API response shape");
      }

      const apiResponse: ApiResponse = parsed.data;
      console.log(
        `[refreshBookmarksData] Retrieved ${apiResponse.bookmarks.length} bookmarks from page ${pageCount}.`,
      );
      allRawBookmarks.push(...apiResponse.bookmarks);
      cursor = apiResponse.nextCursor;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`[refreshBookmarksData] Page request failed (${pageContext()}): ${message}`, {
        cause: error,
      });
    }
  } while (cursor);

  console.log(
    `[refreshBookmarksData] Total raw bookmarks fetched across ${pageCount} pages: ${allRawBookmarks.length}`,
  );
  if (allRawBookmarks.length === 0) {
    throw new EmptyBookmarksApiResponseError(pageCount);
  }
  return allRawBookmarks;
}

/**
 * Validates checksum and returns cached PostgreSQL data if unchanged,
 * or null to continue with full normalization/enrichment.
 */
export async function validateChecksumAndGetCached(
  allRawBookmarks: RawApiBookmark[],
  force: boolean,
): Promise<ChecksumResult> {
  // Must match the canonical checksum persisted by rebuildBookmarkTaxonomyState
  // (calculateBookmarksChecksum over the unified dataset), so project raw
  // API fields onto the same identity + modification shape.
  const rawChecksum = calculateBookmarksChecksum(
    allRawBookmarks.map((raw) => ({
      id: raw.id,
      dateBookmarked: raw.createdAt,
      modifiedAt: raw.modifiedAt,
    })),
  );

  if (force) {
    console.log("[refreshBookmarksData] Force refresh requested, skipping checksum check.");
    return { cached: null, checksum: rawChecksum };
  }

  const sourceIds = new Set(allRawBookmarks.map((bookmark) => bookmark.id));
  if (sourceIds.size !== allRawBookmarks.length) {
    console.warn("[refreshBookmarksData] Duplicate source bookmark IDs; refusing cache reuse.");
    return { cached: null, checksum: rawChecksum };
  }

  try {
    const { getAllBookmarks, getBookmarksIndexFromDatabase } = await loadBookmarkQueryModule();
    const indexState = await getBookmarksIndexFromDatabase();

    if (indexState.count !== sourceIds.size || indexState.checksum !== rawChecksum) {
      return { cached: null, checksum: rawChecksum };
    }

    // Durable rows also reserve historical slugs; only compare the fetched list's members.
    const durableBookmarks = await getAllBookmarks();
    const cachedBookmarks = durableBookmarks.filter((bookmark) => sourceIds.has(bookmark.id));
    const cachedIds = new Set(cachedBookmarks.map((bookmark) => bookmark.id));
    if (cachedIds.size !== cachedBookmarks.length) {
      console.warn("[refreshBookmarksData] Duplicate cached bookmark IDs; refusing cache reuse.");
      return { cached: null, checksum: rawChecksum };
    }

    const missingCount = sourceIds.size - cachedIds.size;
    if (missingCount > 0) {
      console.warn(
        `[refreshBookmarksData] PostgreSQL cache missing ${missingCount} source bookmark(s) (cached: ${cachedIds.size}, expected: ${sourceIds.size}).`,
      );
      return { cached: null, checksum: rawChecksum };
    }

    if (calculateBookmarksChecksum(cachedBookmarks) !== rawChecksum) {
      return { cached: null, checksum: rawChecksum };
    }

    const hasSlugs = cachedBookmarks.every(
      (bookmark) => typeof bookmark.slug === "string" && bookmark.slug.length > 0,
    );
    if (!hasSlugs) {
      console.warn("[refreshBookmarksData] PostgreSQL cache lacks slugs; regenerating dataset.");
      return { cached: null, checksum: rawChecksum };
    }

    // The data updater is the only runtime able to move Karakeep assets into
    // S3; reusing the cache there must not strand bookmarks whose images are
    // still proxy URLs or missing.
    if (process.env.IS_DATA_UPDATER === "true") {
      const pendingImageUpgrades = cachedBookmarks.filter(needsKarakeepImageUpgrade).length;
      if (pendingImageUpgrades > 0) {
        console.log(
          `[refreshBookmarksData] ${pendingImageUpgrades} bookmarks awaiting S3 image upgrade; running full enrichment.`,
        );
        return { cached: null, checksum: rawChecksum };
      }
    }

    console.log(`[refreshBookmarksData] Raw checksum unchanged - reuse cached.`);
    return { cached: cachedBookmarks, checksum: rawChecksum };
  } catch (error) {
    console.warn(
      "[refreshBookmarksData] Could not read PostgreSQL cache during checksum validation:",
      String(error),
    );
    return { cached: null, checksum: rawChecksum };
  }
}

/** Normalizes bookmarks and embeds slugs into each bookmark object. */
export async function normalizeAndGenerateSlugs(
  rawBookmarks: RawApiBookmark[],
): Promise<UnifiedBookmark[]> {
  const normalizedBookmarks = normalizeBookmarks(rawBookmarks);
  console.log(
    `[refreshBookmarksData] Successfully normalized ${normalizedBookmarks.length} bookmarks.`,
  );

  const { generateSlugMapping } = await import("@/lib/bookmarks/slug-manager");
  const slugMapping = generateSlugMapping(normalizedBookmarks);

  for (const bookmark of normalizedBookmarks) {
    const slugEntry = slugMapping.slugs[bookmark.id];
    if (!slugEntry) {
      throw new Error(`[refreshBookmarksData] Missing slug mapping for bookmark id=${bookmark.id}`);
    }
    bookmark.slug = slugEntry.slug;
  }

  console.log(
    `[refreshBookmarksData] Generated slugs for ${normalizedBookmarks.length} bookmarks.`,
  );
  return normalizedBookmarks;
}

/** Applies optional test limit and enriches bookmarks with OpenGraph data. */
export async function enrichWithOpenGraph(
  normalizedBookmarks: UnifiedBookmark[],
): Promise<UnifiedBookmark[]> {
  const isNonProd = process.env.NODE_ENV !== "production";
  let testLimit = 0;
  if (isNonProd && process.env.S3_TEST_LIMIT) {
    const parsed = Number.parseInt(process.env.S3_TEST_LIMIT, 10);
    testLimit = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  let bookmarksToProcess = normalizedBookmarks;
  if (testLimit > 0) {
    bookmarksToProcess = normalizedBookmarks.slice(0, testLimit);
    console.log(
      `[refreshBookmarksData] Dev mode limit: processing ${bookmarksToProcess.length} of ${normalizedBookmarks.length}.`,
    );
  }

  console.log(
    `[refreshBookmarksData] Starting OpenGraph enrichment for ${bookmarksToProcess.length} bookmarks...`,
  );

  const isDev = process.env.NODE_ENV === "development";
  const isBatchMode = process.env.IS_DATA_UPDATER === "true";

  const metadataOnlyMode = process.env.BOOKMARK_METADATA_ONLY_REFRESH === "true";
  const refreshOptions = metadataOnlyMode
    ? {
        metadataOnly: true,
        refreshMetadataEvenIfImagePresent: true,
        maxItems: parseInt(process.env.BOOKMARK_METADATA_REFRESH_LIMIT || "50", 10),
      }
    : undefined;

  if (metadataOnlyMode) {
    console.log(
      `[refreshBookmarksData] Metadata-only refresh mode (limit: ${refreshOptions?.maxItems || 50})`,
    );
  }

  const enrichedBookmarks = await processBookmarksInBatches(
    bookmarksToProcess,
    isDev,
    isBatchMode,
    refreshOptions,
  );

  console.log(
    `[refreshBookmarksData] OpenGraph enrichment completed for ${enrichedBookmarks.length} bookmarks.`,
  );
  return enrichedBookmarks;
}

/** Attempts to load PostgreSQL fallback data when primary fetch fails. */
export async function loadDatabaseFallback(): Promise<UnifiedBookmark[] | null> {
  try {
    console.log("[refreshBookmarksData] API failed, loading from PostgreSQL fallback...");
    const { getAllBookmarks } = await loadBookmarkQueryModule();
    const existingBookmarks = await getAllBookmarks();
    if (existingBookmarks.length > 0) {
      console.log(
        `[refreshBookmarksData] DATABASE_FALLBACK_SUCCESS: Returning ${existingBookmarks.length} bookmarks.`,
      );
      return existingBookmarks;
    }
    console.warn(
      "[refreshBookmarksData] DATABASE_FALLBACK_EMPTY: PostgreSQL contains no bookmarks.",
    );
  } catch (error) {
    console.error("[refreshBookmarksData] DATABASE_FALLBACK_FAILURE:", error);
  }
  return null;
}
