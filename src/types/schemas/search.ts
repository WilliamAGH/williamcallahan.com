/**
 * Search Schemas
 * @module types/schemas/search
 * @description
 * Zod v4 schemas for search-related data validation.
 * All search types should be defined here as schemas with z.infer<> exports.
 */

import { z } from "zod/v4";
import { bookSchema } from "./book";

// MiniSearch uses the book index's text extractor for stored fields too.
export const indexedBookFieldsSchema = bookSchema
  .pick({ id: true, title: true })
  .partial({ title: true })
  .extend({ authors: z.union([z.string(), z.array(z.unknown())]).nullish() });

export const searchQueryValidationResultSchema = z.discriminatedUnion("isValid", [
  z
    .object({
      isValid: z.literal(true),
      sanitized: z.string().min(1),
      error: z.never().optional(),
    })
    .strict(),
  z
    .object({
      isValid: z.literal(false),
      sanitized: z.literal(""),
      error: z.string().min(1),
    })
    .strict(),
]);

export type SearchQueryValidationResult = z.infer<typeof searchQueryValidationResultSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Search Scopes
// ─────────────────────────────────────────────────────────────────────────────

/** Valid search scopes for index-specific searches */
export const validScopesSchema = z.enum([
  "blog",
  "posts",
  "investments",
  "experience",
  "education",
  "bookmarks",
  "projects",
  "books",
  "thoughts",
  "tags",
  "analysis",
]);

export const VALID_SCOPES = validScopesSchema.options;

/**
 * Scopes whose searcher takes no QueryEmbeddingContext: they have no vector
 * column and rank on MiniSearch or a PostgreSQL aggregate alone.
 *
 * A scope absent from this set is assumed to consume the query embedding, so a
 * new hybrid scope needs no edit here and a stale entry costs a wasted call
 * rather than a missing vector. Both the site-wide route and the RAG retriever
 * bind this rather than restating it.
 */
export const KEYWORD_ONLY_SCOPES: ReadonlySet<SearchScope> = new Set([
  "experience",
  "education",
  "tags",
]);

/** Extended search scope including "all" for cross-index searches */
export const searchScopeSchema = z.enum([
  "all",
  "blog",
  "posts",
  "investments",
  "experience",
  "education",
  "bookmarks",
  "projects",
  "books",
  "thoughts",
  "tags",
  "analysis",
]);

export type SearchScope = z.infer<typeof searchScopeSchema>;

/** Search result type discriminator */
export const searchResultTypeSchema = z.enum([
  "bookmark",
  "blog-post",
  "project",
  "page",
  "tag",
  "book",
]);

export type SearchResultType = z.infer<typeof searchResultTypeSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Search API Params
// ─────────────────────────────────────────────────────────────────────────────

/** Pagination and query parameters for bookmark search API */
export const bookmarkSearchParamsSchema = z.object({
  q: z.string().min(1).max(100),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(24),
});

export type BookmarkSearchParams = z.infer<typeof bookmarkSearchParamsSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Index Input Types (for building search indexes)
// ─────────────────────────────────────────────────────────────────────────────

/** Minimal bookmark shape for search indexing (distinct from full RawBookmark) */
export const bookmarkIndexInputSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  description: z.string(),
  summary: z.string().nullable().optional(),
  slug: z.string().optional(),
  tags: z.array(z.union([z.string(), z.object({ name: z.string().optional() })])).optional(),
  content: z
    .object({
      author: z.string().nullable().optional(),
      publisher: z.string().nullable().optional(),
    })
    .optional(),
});

export type BookmarkIndexInput = z.infer<typeof bookmarkIndexInputSchema>;

/** Education item for search indexing */
export const educationItemSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  path: z.string(),
});

export type EducationEntry = z.infer<typeof educationItemSchema>;

/** Bookmark index item (processed for MiniSearch) */
export const bookmarkIndexItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  summary: z.string(),
  tags: z.string(),
  url: z.string(),
  author: z.string(),
  publisher: z.string(),
  slug: z.string(), // REQUIRED for idempotent routing
});

export type BookmarkIndexEntry = z.infer<typeof bookmarkIndexItemSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Serialized Index Types (for S3 persistence)
// ─────────────────────────────────────────────────────────────────────────────

/** Build metadata shared across persisted search artifacts */
export const searchIndexBuildMetadataSchema = z.object({
  buildTime: z.string(),
  version: z.string(),
  environment: z.string(),
});

export type SearchIndexBuildMetadata = z.infer<typeof searchIndexBuildMetadataSchema>;

/** Persisted search index artifact domains */
export const searchIndexArtifactDomainSchema = z.enum([
  "posts",
  "investments",
  "experience",
  "education",
  "projects",
  "bookmarks",
  "books",
  "build-metadata",
]);

export type SearchIndexArtifactDomain = z.infer<typeof searchIndexArtifactDomainSchema>;

/** Persisted index artifact domains that contain serialized MiniSearch payloads */
export type SerializedSearchIndexArtifactDomain = Exclude<
  SearchIndexArtifactDomain,
  "build-metadata"
>;

/** Persisted index artifact domains used by static-content index loaders */
export type StaticSearchIndexArtifactDomain = Extract<
  SearchIndexArtifactDomain,
  "investments" | "experience" | "education" | "projects"
>;

/** Serialized MiniSearch index with metadata */
export const serializedIndexSchema = z.object({
  index: z.union([z.string(), z.record(z.string(), z.unknown())]), // MiniSearch serialized JSON format
  metadata: z.object({
    itemCount: z.number(),
    buildTime: z.string(),
    version: z.string(),
  }),
});

export type SerializedIndex = z.infer<typeof serializedIndexSchema>;

/** Unified payload schema for persisted search index artifacts */
export const searchIndexArtifactPayloadSchema = z.union([
  serializedIndexSchema,
  searchIndexBuildMetadataSchema,
]);

export type SearchIndexArtifact = z.infer<typeof searchIndexArtifactPayloadSchema>;

/** All serialized indexes for S3 storage */
export const allSerializedIndexesSchema = z.object({
  posts: serializedIndexSchema,
  investments: serializedIndexSchema,
  experience: serializedIndexSchema,
  education: serializedIndexSchema,
  projects: serializedIndexSchema,
  bookmarks: serializedIndexSchema,
  books: serializedIndexSchema,
  buildMetadata: searchIndexBuildMetadataSchema,
});

export type AllSerializedIndexes = z.infer<typeof allSerializedIndexesSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Tag Types
// ─────────────────────────────────────────────────────────────────────────────

/** Content types that support tags */
export const tagContentTypeSchema = z.enum(["blog", "bookmarks", "projects", "books"]);

export type TagContentType = z.infer<typeof tagContentTypeSchema>;

/** Aggregated tag with metadata for tag sub-index search */
export const aggregatedTagSchema = z.object({
  name: z.string(),
  slug: z.string(),
  contentType: tagContentTypeSchema,
  count: z.number(),
  url: z.string(),
});

export type AggregatedTag = z.infer<typeof aggregatedTagSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Search Result Types
// ─────────────────────────────────────────────────────────────────────────────

/** Individual search result schema */
export const searchResultSchema = z.object({
  id: z.string().min(1, "Search result ID cannot be empty"),
  type: searchResultTypeSchema,
  title: z.string(),
  description: z.string().optional(),
  url: z.string(),
  score: z.number(),
  highlights: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type SearchResult = z.infer<typeof searchResultSchema>;

export type BookSearchHit = Omit<SearchResult, "type" | "title"> & {
  type: "book";
  title: z.infer<typeof indexedBookFieldsSchema>["title"];
};

export type SearchHit = SearchResult | BookSearchHit;

export const searchResultsSchema = z.array(searchResultSchema);
export const searchResponseSchema = z.object({ results: searchResultsSchema });

export type SearchResults = z.infer<typeof searchResultsSchema>;

/** The failure event of a streamed site-wide search */
export const searchStreamErrorSchema = z.object({ error: z.string().min(1) });

export const bookmarkSearchResultSchema = searchResultSchema
  .pick({ id: true, title: true, description: true, url: true, score: true })
  .extend({ type: z.literal("bookmark") })
  .strict();

export type BookmarkSearchResult = z.infer<typeof bookmarkSearchResultSchema>;

/** Compact response returned by the paginated bookmark search API. */
export const bookmarkSearchResponseSchema = z
  .object({
    results: z.array(bookmarkSearchResultSchema),
    totalCount: z.number().int().min(0),
    hasMore: z.boolean(),
    meta: z
      .object({
        query: z.string(),
        scope: z.literal("bookmarks"),
        count: z.number().int().min(0),
        timestamp: z.string(),
        buildPhase: z.literal(true).optional(),
      })
      .strict(),
  })
  .strict();

export type BookmarkSearchResponse = z.infer<typeof bookmarkSearchResponseSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// MiniSearch Internal Types
// ─────────────────────────────────────────────────────────────────────────────

/** MiniSearch stored fields shape for index deserialization */
export const miniSearchStoredFieldsSchema = z.object({
  id: z.unknown().optional(),
  title: z.unknown().optional(),
  description: z.unknown().optional(),
  url: z.unknown().optional(),
  slug: z.unknown().optional(),
});

export type MiniSearchStoredFields = z.infer<typeof miniSearchStoredFieldsSchema>;
