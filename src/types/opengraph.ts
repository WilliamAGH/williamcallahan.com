/**
 * @fileoverview Type definitions for OpenGraph data handling.
 * @description Contains types for OpenGraph results, errors, and cache entries.
 * @module types/opengraph
 */

import type { SocialPlatform } from "./social";

/** For OG Image API results */
export interface OgFetchResult {
  imageUrl: string | null;
  bannerImageUrl?: string | null | undefined;
  profileImageUrl?: string | null | undefined;
  ogMetadata?: Record<string, string | undefined | null> | undefined;
  error?: string | undefined;
}

export type VerifiedImageRedirect =
  | { status: "verified"; url: string }
  | { status: "blocked"; reason: string };

/**
 * Enhanced OpenGraph result with caching metadata.
 * This interface is the primary type for OpenGraph data
 * after it has been processed and enriched within the application.
 */
export interface OgResult extends OgFetchResult {
  /** The original URL requested */
  url: string;
  /** The final, canonical URL after any redirects */
  finalUrl?: string | null | undefined;
  /** The page title */
  title?: string | null | undefined;
  /** The page description */
  description?: string | null | undefined;
  /** The site name */
  siteName?: string | null | undefined;
  /** The page's locale */
  locale?: string | null | undefined;
  /** The timestamp of when the data was fetched */
  timestamp: number;
  /** The source of the data (e.g., "cache", "s3", "external") */
  source: "cache" | "s3" | "external" | "fallback";
  /** A hash of the original URL */
  urlHash?: string | undefined;
  /** The error object, if one was thrown (may be OgError or plain object when loaded from S3) */
  errorDetails?: unknown;
  /** A unique ID for the image asset in S3 */
  imageAssetId?: string | undefined;
  /** A unique ID for the screenshot asset in S3 */
  screenshotAssetId?: string | undefined;
  /** Associated social profiles */
  socialProfiles?: Partial<Record<SocialPlatform, string>> | undefined;
  /** Number of times a fetch has been retried */
  retryCount?: number | undefined;
  /** The actual URL resolved after redirects */
  actualUrl?: string | null | undefined;
}

import type { ValidatedKarakeepImageFallback } from "./seo/opengraph";

// Type alias with extra fields
export interface OgCacheEntry {
  data: OgResult;
  lastFetchedAt: number;
  lastAttemptedAt: number;
  isFailure?: boolean;
}

/**
 * Custom error for OpenGraph operations
 */
export class OgError extends Error {
  /** The source of the error (e.g., "fetch", "s3", "cache") */
  public source: string;
  /** The original error that was caught */
  public originalError?: unknown;

  constructor(
    message: string,
    source: string,
    options?: ErrorOptions & { originalError?: unknown },
  ) {
    super(message, options);
    this.name = "OgError";
    this.source = source;
    this.originalError = options?.originalError;
  }
}

/**
 * Type guard to check if an object is a valid OgResult.
 * @param data - The data to check.
 * @returns True if the data is a valid OgResult.
 */
export function isOgResult(data: unknown): data is OgResult {
  if (typeof data !== "object" || data === null) {
    return false;
  }
  const d = data as OgResult;
  return typeof d.url === "string" && typeof d.timestamp === "number";
}

/**
 * Result of persisting an image to S3
 */
export interface PersistImageResult {
  s3Url: string | null;
  wasNewlyPersisted: boolean;
}

/** Function signature for refreshing OpenGraph data */
export type RefreshOpenGraph = (
  url: string,
  idempotencyKey?: string,
  fallbackImageData?: unknown,
) => Promise<OgResult | null>;

/** Input parameters for cached OpenGraph data retrieval */
export type CachedOpenGraphInput = {
  normalizedUrl: string;
  skipExternalFetch: boolean;
  idempotencyKey?: string | undefined;
  validatedFallback?: ValidatedKarakeepImageFallback | null | undefined;
  getOgTimestamp: () => number;
  refreshOpenGraphData: RefreshOpenGraph;
};

/** The box an image renders into with object-fit cover. */
export interface OgImageBox {
  width: number;
  height: number;
}

/** Pixel-bounded image header inspection metadata for OG image fetching. */
export interface BoundedImageMetadata {
  width: number;
  height: number;
  format: "png" | "jpeg" | "gif" | "webp" | "svg" | "unknown";
  buffer: Buffer;
}
