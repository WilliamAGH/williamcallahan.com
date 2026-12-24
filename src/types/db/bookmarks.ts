import type { bookmarks } from "@/lib/db/schema/bookmarks";
import type { UnifiedBookmark } from "@/types/schemas/bookmark";

export type BookmarkSelect = typeof bookmarks.$inferSelect;
export type BookmarkInsert = typeof bookmarks.$inferInsert;

/** Subset of BookmarkSelect for optimized list views. Excludes heavy fields. */
export type BookmarkLightweightSelect = Omit<
  BookmarkSelect,
  "scrapedContentText" | "searchVector" | "assets"
>;

/** Union type for bookmark records in various stages of data completeness. */
export type BookmarkRef = BookmarkSelect | BookmarkLightweightSelect;

export type BookmarkFtsSearchHit = {
  bookmark: UnifiedBookmark;
  score: number;
};

/** The bookmark fields a ranked search result shows. */
export type BookmarkSearchSummary = Pick<UnifiedBookmark, "id" | "slug" | "title" | "description">;

export type BookmarkHybridSearchHit = {
  bookmark: BookmarkSearchSummary;
  score: number;
};

export type BookmarkFtsSearchPageResult = {
  items: BookmarkFtsSearchHit[];
  totalCount: number;
};

export type BookmarkTagResolution = {
  requestedSlug: string;
  canonicalSlug: string;
  canonicalTagName: string | null;
  isAlias: boolean;
};

/** Row shape for embedding backfill queries (subset of bookmark columns). */
export type BookmarkEmbeddingSelect = {
  id: string;
  url: string;
  title: string;
  description: string;
  summary: string | null;
  note: string | null;
  domain: string | null;
  scrapedContentText: string | null;
  tags: unknown;
  content: unknown;
};

export type BookmarkEmbeddingBackfillOptions = {
  batchSize?: number;
  maxRows?: number;
  bookmarkIds?: string[];
  dryRun?: boolean;
  retryTransientFailures?: boolean;
};

export type BookmarkEmbeddingBackfillResult = {
  processedRows: number;
  updatedRows: number;
  remainingRows: number;
  usedModel: string;
  dryRun: boolean;
};

export type BookmarkWriteExecutor = Pick<
  typeof import("@/lib/db/connection").db,
  "delete" | "insert"
>;
