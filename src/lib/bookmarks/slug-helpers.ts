/**
 * Centralized slug helpers for bookmark URLs
 *
 * These helpers ensure consistent slug usage across server and client components
 * by using pre-computed mappings instead of generating slugs on-the-fly.
 */

import {
  getBookmarkIdBySlug,
  getBookmarkSelectById,
  getSlugMappingRowsFromDatabase,
} from "@/lib/db/queries/bookmarks";
import type { UnifiedBookmark, BookmarkSlugMapping } from "@/types/schemas/bookmark";
import { getSlugCacheTTL } from "@/config/related-content.config";
import { cacheContextGuards, USE_NEXTJS_CACHE, withCacheFallback } from "@/lib/cache";
import { generateUniqueSlug } from "@/lib/utils/domain-utils";
import { getMonotonicTime } from "@/lib/utils";
import logger from "@/lib/utils/logger";

const CACHE_TTL_SECONDS = Math.max(1, Math.ceil(getSlugCacheTTL() / 1000));
const SLUG_MAPPING_CACHE_TAG = "bookmark-slug-mapping";
let slugManagerModulePromise: Promise<typeof import("./slug-manager")> | null = null;

const loadSlugManagerModule = async (): Promise<typeof import("./slug-manager")> => {
  slugManagerModulePromise ??= import("./slug-manager");
  return slugManagerModulePromise;
};

const normalizeReverseMap = (
  mapping: BookmarkSlugMapping,
): { normalized: BookmarkSlugMapping; rebuilt: boolean } => {
  if (mapping.reverseMap && Object.keys(mapping.reverseMap).length > 0) {
    return { normalized: mapping, rebuilt: false };
  }

  const rebuilt: Record<string, string> = {};
  for (const entry of Object.values(mapping.slugs ?? {})) {
    if (!entry?.slug || !entry?.id) continue;
    if (!(entry.slug in rebuilt)) {
      rebuilt[entry.slug] = entry.id;
    }
  }

  logger.warn(
    `[SlugHelpers] reverseMap missing or empty; rebuilt ${Object.keys(rebuilt).length} entries from forward mapping`,
  );

  return {
    normalized: {
      ...mapping,
      reverseMap: rebuilt,
    },
    rebuilt: true,
  };
};

async function loadSlugMappingDirect(): Promise<BookmarkSlugMapping | null> {
  const { loadSlugMapping } = await loadSlugManagerModule();
  const mapping = await loadSlugMapping();
  if (!mapping) {
    return null;
  }
  return normalizeReverseMap(mapping).normalized;
}

async function loadSlugMappingCached(): Promise<BookmarkSlugMapping | null> {
  "use cache";
  cacheContextGuards.cacheLife("SlugHelpers", { revalidate: CACHE_TTL_SECONDS });
  cacheContextGuards.cacheTag("SlugHelpers", SLUG_MAPPING_CACHE_TAG);
  return loadSlugMappingDirect();
}

async function resolveSlugMapping(): Promise<BookmarkSlugMapping | null> {
  if (!USE_NEXTJS_CACHE) {
    return loadSlugMappingDirect();
  }
  return withCacheFallback(
    () => loadSlugMappingCached(),
    () => loadSlugMappingDirect(),
  );
}

async function loadOrGenerateSlugMapping(
  bookmarks?: UnifiedBookmark[],
): Promise<BookmarkSlugMapping | null> {
  const existing = await resolveSlugMapping();
  if (existing) {
    return existing;
  }

  if (!bookmarks) {
    return null;
  }

  const { generateSlugMapping, saveSlugMapping } = await loadSlugManagerModule();
  const generated = generateSlugMapping(bookmarks);
  try {
    await saveSlugMapping(bookmarks);
  } catch (error) {
    logger.error("[CRITICAL] Failed to save slug mapping - bookmark navigation may fail", {
      error,
      bookmarkCount: bookmarks.length,
    });
  }

  return normalizeReverseMap(generated).normalized;
}

/**
 * Safely extract an embedded slug from an unknown bookmark-like object.
 * Uses runtime checks to satisfy strict type safety without unsafe assumptions.
 */
export function tryGetEmbeddedSlug(input: unknown): string | null {
  if (input && typeof input === "object" && "slug" in input) {
    const val = input.slug;
    if (typeof val === "string" && val.length > 0) return val;
  }
  return null;
}

/**
 * Regex pattern for URL slug sanitization.
 * Matches any sequence of characters that are NOT alphanumeric (a-z, A-Z, 0-9).
 * These sequences are replaced with hyphens to create URL-safe slugs.
 */
const SLUG_SANITIZE_PATTERN = /[^a-z0-9]+/gi;

/**
 * Length of the ID prefix appended to fallback slugs.
 * Uses first 8 characters of UUID to ensure uniqueness while keeping slugs readable.
 * 8 hex chars = 32 bits of entropy = 4 billion combinations, sufficient for bookmark deduplication.
 */
const FALLBACK_SLUG_ID_PREFIX_LENGTH = 8;

/**
 * Generate a fallback slug from a URL and bookmark ID.
 * Used when no embedded or mapped slug is available.
 *
 * Slug format: URL sanitized to alphanumeric + hyphens, plus first N chars of ID.
 * Example: "https://example.com/article" + "abc12345-..." → "https-example-com-article-abc12345"
 *
 * @param url - The bookmark URL
 * @param id - The bookmark ID (UUID)
 * @returns A URL-safe slug with truncated ID suffix
 */
export function generateFallbackSlug(url: string, id: string): string {
  return `${url.replace(SLUG_SANITIZE_PATTERN, "-").toLowerCase()}-${id.slice(0, FALLBACK_SLUG_ID_PREFIX_LENGTH)}`;
}

/**
 * Get the slug for a bookmark, using pre-computed mappings for hydration safety.
 */
export async function getSafeBookmarkSlug(
  bookmarkId: string,
  bookmarks?: UnifiedBookmark[],
): Promise<string | null> {
  if (bookmarks && Array.isArray(bookmarks)) {
    const found = bookmarks.find((bookmark) => bookmark.id === bookmarkId);
    const embeddedSlug = tryGetEmbeddedSlug(found);
    if (embeddedSlug) return embeddedSlug;
  }

  const mapping = await loadOrGenerateSlugMapping(bookmarks);
  if (!mapping) {
    logger.error(`[SlugHelpers] No slug mapping available for bookmark ${bookmarkId}`);
    return null;
  }

  const { getSlugForBookmark } = await loadSlugManagerModule();
  return getSlugForBookmark(mapping, bookmarkId);
}

/**
 * Get slugs for multiple bookmarks efficiently.
 */
export async function getBulkBookmarkSlugs(
  bookmarks: UnifiedBookmark[],
): Promise<Map<string, string>> {
  const slugMap = new Map<string, string>();

  let hasAllEmbedded = true;
  for (const bookmark of bookmarks) {
    const embeddedSlug = tryGetEmbeddedSlug(bookmark);
    if (!embeddedSlug) {
      hasAllEmbedded = false;
      break;
    }
  }

  if (hasAllEmbedded) {
    for (const bookmark of bookmarks) {
      const embeddedSlug = tryGetEmbeddedSlug(bookmark);
      if (embeddedSlug) slugMap.set(bookmark.id, embeddedSlug);
    }
    return slugMap;
  }

  const mapping = await loadOrGenerateSlugMapping(bookmarks);
  if (!mapping) {
    return slugMap;
  }

  const { getSlugForBookmark } = await loadSlugManagerModule();
  for (const bookmark of bookmarks) {
    const slug = getSlugForBookmark(mapping, bookmark.id);
    if (slug) {
      slugMap.set(bookmark.id, slug);
    }
  }

  return slugMap;
}

/**
 * Bookmarks on content-sharing hosts (GitHub, YouTube) were first published under a slug derived
 * from their URL and later renamed to one derived from their title. Search engines and inbound
 * links still hold the first slug, which the stored URL reproduces. A URL slug that several
 * bookmarks share (`youtube-com-watch`) names no single page and is left out.
 */
async function loadUrlSlugOwners(): Promise<ReadonlyMap<string, string>> {
  const owners = new Map<string, string>();
  const shared = new Set<string>();
  for (const { id, url } of await getSlugMappingRowsFromDatabase()) {
    const urlSlug = generateUniqueSlug(url, []);
    if (owners.has(urlSlug)) shared.add(urlSlug);
    owners.set(urlSlug, id);
  }
  for (const urlSlug of shared) owners.delete(urlSlug);
  return owners;
}

// Every unknown slug reaches this lookup and production disables `"use cache"`, so the process
// holds one copy: probing made-up slugs costs one table read per TTL, not one per request.
let urlSlugOwners: { expiresAt: number; owners: Promise<ReadonlyMap<string, string>> } | null =
  null;

async function resolveRenamedBookmarkId(slug: string): Promise<string | null> {
  if (!urlSlugOwners || urlSlugOwners.expiresAt <= getMonotonicTime()) {
    const loading = {
      expiresAt: getMonotonicTime() + CACHE_TTL_SECONDS * 1000,
      owners: loadUrlSlugOwners(),
    };
    urlSlugOwners = loading;
    loading.owners.catch(() => {
      if (urlSlugOwners === loading) urlSlugOwners = null;
    });
  }
  const owners = await urlSlugOwners.owners;
  return owners.get(slug) ?? null;
}

export async function resolveBookmarkIdFromSlug(slug: string): Promise<string | null> {
  if (slug.trim().length === 0) {
    return null;
  }

  const bookmarkId = await getBookmarkIdBySlug(slug);
  if (bookmarkId) {
    return bookmarkId;
  }

  const bookmark = await getBookmarkSelectById(slug);
  return bookmark?.id ?? (await resolveRenamedBookmarkId(slug));
}
