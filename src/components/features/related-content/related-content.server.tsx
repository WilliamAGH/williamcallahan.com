/**
 * RelatedContent Server Component
 *
 * Fetches and displays related content recommendations for a given source item.
 * Uses pgvector cosine similarity with blended scoring (recency + diversity).
 *
 * Two resolution paths:
 * 1. Pre-computed: reads from content_graph_artifacts (built by buildContentGraph)
 * 2. On-demand: runs findSimilarByEntity() live when pre-computed data is missing
 */

import { limitByTypeAndTotal } from "@/lib/utils/limit-by-type";
import { cacheLife, cacheTag, io } from "next/cache";
import { RelatedContentSection } from "./related-content-section";
import { debug } from "@/lib/utils/debug";
import { resolveBookmarkIdFromSlug } from "@/lib/bookmarks/slug-helpers";
import { readRelatedContent } from "@/lib/db/queries/content-graph";
import { findSimilarByEntity } from "@/lib/db/queries/cross-domain-similarity";
import { applyBlendedScoring } from "@/lib/content-graph/blended-scoring";
import { hydrateRelatedContent } from "@/lib/db/queries/content-hydration";
import type {
  RelatedContentOptions,
  RelatedContentProps,
  RelatedContentSuggestion,
} from "@/types/related-content";
import type { ContentEmbeddingDomain } from "@/types/db/embeddings";
import type { RelatedContentType } from "@/types/schemas/related-content";

import {
  DEFAULT_MAX_PER_TYPE,
  DEFAULT_MAX_TOTAL,
  getEnabledContentTypes,
  RELATED_CONTENT_CACHE_TAG,
} from "@/config/related-content.config";

const normalizeTagForComparison = (tag: string): string =>
  tag.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

const stableRelatedContentTieBreak = (
  a: RelatedContentSuggestion,
  b: RelatedContentSuggestion,
): number => {
  const typeDiff = a.type.localeCompare(b.type);
  if (typeDiff !== 0) return typeDiff;
  return a.id.localeCompare(b.id);
};

/**
 * Filter items by include/exclude type sets and excluded tags.
 * Returns a new array (never mutates input).
 */
function applyFilters(
  items: RelatedContentSuggestion[],
  options: {
    includeTypes?: readonly string[] | undefined;
    excludeTypes?: readonly string[] | undefined;
    excludeIds?: readonly string[];
    excludeTags?: readonly string[];
    sourceType: string;
    sourceId: string;
  },
): RelatedContentSuggestion[] {
  const {
    includeTypes,
    excludeTypes,
    excludeIds = [],
    excludeTags = [],
    sourceType,
    sourceId,
  } = options;

  const normalizedExcludeTags = new Set(excludeTags.map(normalizeTagForComparison).filter(Boolean));
  const hasExcludedTag = (tags: readonly string[] | undefined): boolean => {
    if (normalizedExcludeTags.size === 0 || !tags) return false;
    return tags.some((t) => normalizedExcludeTags.has(normalizeTagForComparison(t)));
  };

  let filtered = items;
  if (includeTypes) {
    const inc = new Set(includeTypes);
    filtered = filtered.filter((i) => inc.has(i.type));
  }
  if (excludeTypes) {
    const exc = new Set(excludeTypes);
    filtered = filtered.filter((i) => !exc.has(i.type));
  }
  if (excludeIds.length > 0) {
    const excIds = new Set(excludeIds);
    filtered = filtered.filter((i) => !(i.type === sourceType && excIds.has(i.id)));
  }
  // Exclude the source entity itself
  filtered = filtered.filter((i) => !(i.type === sourceType && i.id === sourceId));
  // Exclude items with excluded tags
  filtered = filtered.filter((i) => !hasExcludedTag(i.metadata.tags));

  return filtered;
}

/**
 * Try pre-computed related content from the content graph artifacts.
 * Returns hydrated items or null if no pre-computed data exists.
 */
async function resolveFromPrecomputed(
  contentKey: string,
): Promise<RelatedContentSuggestion[] | null> {
  const precomputed = await readRelatedContent();
  const entries = precomputed?.[contentKey];
  if (!entries || entries.length === 0) return null;

  // Build ScoredCandidate-shaped objects for hydration
  const candidates = entries.map((e) => ({
    domain: e.type,
    entityId: e.id,
    title: e.title,
    similarity: e.score,
    contentDate: null,
    score: e.score,
  }));

  return hydrateRelatedContent(candidates);
}

/**
 * Compute related content on-demand via pgvector ANN search.
 */
async function resolveOnDemand(
  sourceType: RelatedContentType,
  sourceId: string,
): Promise<RelatedContentSuggestion[]> {
  const sourceDomain: ContentEmbeddingDomain = sourceType;

  const candidates = await findSimilarByEntity({
    sourceDomain,
    sourceId,
    limit: 30,
  });

  if (candidates.length === 0) return [];

  const scored = applyBlendedScoring(candidates, {
    sourceDomain,
    maxPerDomain: 5,
    maxTotal: 20,
  });

  return hydrateRelatedContent(scored);
}

const NO_RELATED_CONTENT_OPTIONS: RelatedContentOptions = {};

/** Resolves, filters, and limits related items; an empty list means nothing to render. */
async function selectRelatedContent({
  sourceType,
  sourceId,
  sourceSlug,
  options = NO_RELATED_CONTENT_OPTIONS,
}: Pick<RelatedContentProps, "sourceType" | "sourceId"> & {
  sourceSlug: RelatedContentProps["sourceSlug"];
  options: RelatedContentProps["options"];
}): Promise<RelatedContentSuggestion[]> {
  "use cache";
  cacheLife("hours");
  cacheTag(RELATED_CONTENT_CACHE_TAG);

  // For bookmarks, prefer slug over ID for idempotency
  let actualSourceId = sourceId;
  if (sourceType === "bookmark" && sourceSlug) {
    const bookmarkId = await resolveBookmarkIdFromSlug(sourceSlug);
    if (bookmarkId) {
      actualSourceId = bookmarkId;
      debug(`[RelatedContent] Using slug "${sourceSlug}" resolved to ID "${bookmarkId}"`);
    } else {
      console.error(`[RelatedContent] No bookmark found for slug "${sourceSlug}"`);
      return [];
    }
  }

  const {
    maxPerType = DEFAULT_MAX_PER_TYPE,
    maxTotal = DEFAULT_MAX_TOTAL,
    includeTypes,
    excludeTypes,
    excludeIds = [],
    excludeTags = [],
  } = options;

  const contentKey = `${sourceType}:${actualSourceId}`;

  // Path 1: try pre-computed content graph
  let items = await resolveFromPrecomputed(contentKey);

  // Path 2: fall back to on-demand pgvector search
  if (!items || items.length === 0) {
    debug(
      `[RelatedContent] No pre-computed data for ${contentKey}, falling back to on-demand pgvector`,
    );
    items = await resolveOnDemand(sourceType, actualSourceId);
  }

  if (items.length === 0) return [];

  // Apply user-specified filters
  const filtered = applyFilters(items, {
    includeTypes,
    excludeTypes,
    excludeIds,
    excludeTags,
    sourceType,
    sourceId: actualSourceId,
  });

  // Filter to only environment-enabled types
  const enabledTypes = new Set(getEnabledContentTypes());
  const enabledItems = filtered.filter((i) => enabledTypes.has(i.type));

  // Apply per-type and total limits
  return limitByTypeAndTotal(enabledItems, maxPerType, maxTotal, stableRelatedContentTieBreak);
}

export async function RelatedContent({
  sourceType,
  sourceId,
  sourceSlug,
  sectionTitle = "Similar Content",
  options,
  className,
}: RelatedContentProps) {
  await io();

  let limited: RelatedContentSuggestion[] = [];
  try {
    limited = await selectRelatedContent({ sourceType, sourceId, sourceSlug, options });
  } catch (error) {
    // RC1a: error logged; an empty list is the documented contract (component renders nothing)
    console.error("Error fetching related content:", error);
  }

  if (limited.length === 0) return null;

  return (
    <RelatedContentSection
      title={sectionTitle}
      items={limited}
      className={className}
      sourceType={sourceType}
    />
  );
}
