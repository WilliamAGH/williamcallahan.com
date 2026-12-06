/**
 * Batch Processing Type Definitions
 */

import type { DataUpdaterFlag, RetryConfig } from "@/types/lib";

export type BootstrapDatasetFreshnessSnapshot = {
  bookmarksFetchedAt: number | null;
  booksUpdatedAt: number | null;
  githubUpdatedAt: number | null;
  githubCooldownResetAtMs: number | null;
  logosUpdatedAt: number | null;
  searchIndexesUpdatedAt: number | null;
};

export type BootstrapFreshnessProbe = {
  bookmarks_fetched_at: string | number | null;
  books_updated_at: string | number | null;
  logos_updated_at: string | number | null;
  search_indexes_updated_at: string | number | null;
  github_updated_at: string | number | null;
  github_cooldown_payload: {
    resetAtMs?: number;
    source?: string;
    recordedAtMs?: number;
  } | null;
};

export type BootstrapUpdatePlan = {
  flagsToRun: DataUpdaterFlag[];
  allStale: boolean;
  allFresh: boolean;
  skippedReasons: string[];
};

export type LogLevel = "info" | "warn" | "error";

export interface BatchProcessorOptions<T> {
  /** Batch size for concurrent processing */
  batchSize?: number;
  /** Delay between batches in ms */
  batchDelay?: number;
  /** Rate limit namespace */
  rateLimitNamespace?: string;
  /** Progress callback */
  onProgress?: (current: number, total: number, failed: number) => void;
  /** Error callback for individual items */
  onItemError?: (item: T, error: Error) => void;
  /** Operation timeout in ms */
  timeout?: number;
  /** Retry options for failed items */
  retryOptions?: Partial<RetryConfig>;
  /** Debug logging */
  debug?: boolean;
}

export interface BatchResult<T, R> {
  successful: Map<T, R>;
  failed: Map<T, Error>;
  skipped: T[];
  totalTime: number;
}
