/**
 * Search Types
 *
 * Public entrypoint for all search-related types and schemas.
 *
 * Zod schemas live in `@/types/schemas/search` (runtime validation source of truth).
 */

import type MiniSearch from "minisearch";
import type { SearchOptions } from "minisearch";
import type { z } from "zod/v4";
import type {
  AggregatedTag as AggregatedTagShape,
  indexedBookFieldsSchema,
  SearchResult as SearchResultShape,
  SearchScope,
} from "./schemas/search";

// ─────────────────────────────────────────────────────────────────────────────
// Generic Interfaces (can't be Zod schemas due to TypeScript generics)
// ─────────────────────────────────────────────────────────────────────────────

/** A book found in the search index, which can hold an entry without a stored title. */
export type BookSearchHit = Omit<SearchResultShape, "type" | "title"> & {
  type: "book";
  title: z.infer<typeof indexedBookFieldsSchema>["title"];
};

/** A search result as the searchers return it, before the public response. */
export type SearchHit = SearchResultShape | BookSearchHit;

/** Search result with relevance score wrapper. Generic — cannot be a Zod schema. */
export type ScoredResult<T> = { item: T; score: number };

/**
 * Per-request context for deduping query embedding calls across a fan-out.
 *
 * A caller running many searchers in parallel (e.g. the RAG retriever) computes
 * the query embedding once and threads this object through every searcher, so
 * concurrent searchers share one embedding HTTP call instead of each firing
 * their own and queueing behind the inference server.
 */
export interface QueryEmbeddingContext {
  /** Query vector embedded once per request; undefined means keyword-only for every domain. */
  precomputed?: number[] | undefined;
}

/** One validated site-wide search. */
export interface SiteSearchRequest {
  /** Sanitized, non-empty query */
  query: string;
  /** Scopes to search; null searches all of them except `analysis` */
  scopes: ReadonlySet<SearchScope> | null;
  /** A single scope that keeps its full result budget while the others stay capped */
  focus: SearchScope | null;
}

/**
 * Configuration for a MiniSearch index.
 * Centralizes the repetitive MiniSearch options used across all index builders.
 *
 * @template T - The document type being indexed
 * @template VirtualFields - Optional virtual field names (extracted via extractField)
 */
export interface IndexFieldConfig<T, VirtualFields extends string = never> {
  /** Fields to index for searching (includes both document keys and virtual fields) */
  fields: ((keyof T & string) | VirtualFields)[];
  /** Fields to store in the index for retrieval */
  storeFields: (keyof T & string)[];
  /** Field to use as the document ID */
  idField: keyof T & string;
  /** Boost factors for specific fields (higher = more weight) */
  boost: NonNullable<SearchOptions["boost"]>;
  /** Fuzzy matching tolerance (0-1, default 0.2) */
  fuzzy?: number;
  /** Custom field extraction function for complex fields (required when VirtualFields is set) */
  extractField?: (document: T, fieldName: string) => string;
}

/**
 * Configuration for creating a cached search function.
 * Used by the search factory to generate consistent search implementations.
 *
 * @template TDoc - The document type being searched
 * @template TResult - The search result type (extends SearchResult)
 */
export interface SearchFunctionConfig<TDoc, TResult extends SearchResultShape> {
  /** Cache key for storing/retrieving results */
  cacheKey: string;
  /** Function to retrieve or build the MiniSearch index */
  getIndex: () => Promise<MiniSearch<TDoc>>;
  /** Function to get the source documents */
  getItems: () => TDoc[] | Promise<TDoc[]>;
  /** Function to extract searchable text fields from a document */
  getSearchableFields: (item: TDoc) => (string | undefined | null)[];
  /** Optional function to get a field for exact matching */
  getExactMatchField?: (item: TDoc) => string;
  /** Optional function to extract the document ID */
  getItemId?: (item: TDoc) => string;
  /** Function to transform a matched document into a search result */
  transformResult: (item: TDoc, score: number) => TResult;
}

/**
 * Configuration for a tag source.
 * Used by the tag aggregator to collect tags from different content types.
 *
 * @template T - The item type containing tags
 */
export interface TagSource<T> {
  /** Items to extract tags from, or async function to get them */
  items: T[] | (() => Promise<T[]>);
  /** Function to extract tag strings from an item */
  getTags: (item: T) => string[] | undefined;
  /** Content type for the aggregated tags */
  contentType: AggregatedTagShape["contentType"];
  /** URL pattern generator for tag pages */
  /** Builds the listing URL from the raw tag; the entry owns its own slugging. */
  urlPattern: (tag: string) => string;
}

// ─────────────────────────────────────────────────────────────────────────────
// AI Analysis Search Types
// ─────────────────────────────────────────────────────────────────────────────

import type { BookmarkAiAnalysisResponse } from "@/types/schemas/bookmark-ai-analysis";
import type { BookAiAnalysisResponse } from "@/types/schemas/book-ai-analysis";
import type { ProjectAiAnalysisResponse } from "@/types/schemas/project-ai-analysis";

/** Union type for all domain-specific analysis responses */
export type AnyAnalysisResponse =
  | BookmarkAiAnalysisResponse
  | BookAiAnalysisResponse
  | ProjectAiAnalysisResponse;

/** Configuration for each AI analysis search domain */
export interface AnalysisDomainConfig {
  searcher: (query: string, context?: QueryEmbeddingContext) => Promise<SearchHit[]>;
  prefix: string;
  extractSearchableText: (analysis: AnyAnalysisResponse) => string[];
  extractSnippet: (analysis: AnyAnalysisResponse, query: string) => string;
}

/** `early` rows are a preview; `full` rows are the list the reader ends up with. */
export type SearchPass = "early" | "full";

/** One scope's ranked rows; empty when its searcher failed or timed out. */
export type SourceRows = readonly [scope: SearchScope, rows: SearchHit[]];
