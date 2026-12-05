/**
 * OpenGraph Fetch Module
 *
 * Retries OpenGraph fetches with circuit breaking and deduplicates concurrent requests.
 * The single-source request lives in ./fetch-single
 * Includes request deduplication to prevent duplicate concurrent fetches
 *
 * @module opengraph/fetch
 */

import { debug, debugWarn } from "@/lib/utils/debug";
import { envLogger } from "@/lib/utils/env-logger";
import { retryWithThrow, RETRY_CONFIGS } from "@/lib/utils/retry";
import { type ValidatedKarakeepImageFallback } from "@/types/seo/opengraph";
import type { OgResult } from "@/types/opengraph";

import { fetchExternalOpenGraph } from "./fetch-single";

/**
 * In-memory map to track ongoing OpenGraph fetch requests
 * Used for request deduplication to prevent duplicate fetches
 */
const ongoingRequests = new Map<
  string,
  Promise<OgResult | { networkFailure: true; lastError: Error | null } | null>
>();

/**
 * Fetches OpenGraph data from external source with retry logic and request deduplication
 *
 * @param url - URL to fetch
 * @param fallbackImageData - Optional Karakeep fallback data
 * @returns Promise resolving to OpenGraph result or null if failed
 */
export async function fetchExternalOpenGraphWithRetry(
  url: string,
  fallbackImageData?: ValidatedKarakeepImageFallback,
): Promise<OgResult | { networkFailure: true; lastError: Error | null } | null> {
  // Check if there's already an ongoing request for this URL
  const cacheKey = `${url}:${fallbackImageData?.idempotencyKey || "default"}`;
  const existingRequest = ongoingRequests.get(cacheKey);
  if (existingRequest) {
    debug(`[OpenGraph Dedup] Returning existing request for URL: ${url}`);
    return existingRequest;
  }

  // Create new request promise and store it
  const requestPromise = performFetchWithRetry(url, fallbackImageData);
  ongoingRequests.set(cacheKey, requestPromise);

  // Clean up the map entry when request completes
  void requestPromise.finally(() => {
    ongoingRequests.delete(cacheKey);
    debug(`[OpenGraph Dedup] Cleaned up request for URL: ${url}`);
  });

  return requestPromise;
}

/**
 * Internal function that performs the actual fetch with retry logic
 * Separated to support request deduplication
 */
async function performFetchWithRetry(
  url: string,
  fallbackImageData?: ValidatedKarakeepImageFallback,
): Promise<OgResult | { networkFailure: true; lastError: Error | null } | null> {
  const originalUrl = new URL(url);
  const isTwitter =
    originalUrl.hostname.endsWith("twitter.com") || originalUrl.hostname.endsWith("x.com");
  // Only use vxtwitter.com - fxtwitter.com returns empty metadata for profiles as of 2025
  const proxies = isTwitter ? ["vxtwitter.com"] : [];

  try {
    // Use the shared retry utility with custom logic for OpenGraph
    const result = await retryWithThrow(
      async () => {
        let lastAttemptError: Error | null = null;

        // For X/Twitter: try proxy first (direct fetch is always blocked by X)
        const proxyUrls = proxies.map((proxy) => {
          const proxyUrl = new URL(url);
          proxyUrl.hostname = proxy;
          return proxyUrl.toString();
        });
        const urlsToTry = isTwitter ? [...proxyUrls, url] : [url, ...proxyUrls];

        for (const effectiveUrl of urlsToTry) {
          const isProxy = effectiveUrl !== url;
          if (isProxy) {
            envLogger.log(
              `Trying proxy for OpenGraph fetch`,
              {
                proxyHost: new URL(effectiveUrl).hostname,
                type: url.includes("/status/") ? "tweet" : "profile",
                effectiveUrl,
              },
              { category: "OpenGraph" },
            );
          } else {
            envLogger.log(`Attempting direct fetch`, { url }, { category: "OpenGraph" });
          }

          try {
            const ogResult = await fetchExternalOpenGraph(effectiveUrl, fallbackImageData);

            if (ogResult && typeof ogResult === "object" && "permanentFailure" in ogResult) {
              envLogger.log(
                `Permanent failure for OpenGraph fetch, trying next option`,
                { effectiveUrl, status: ogResult.status },
                { category: "OpenGraph" },
              );
              continue;
            }

            if (ogResult && typeof ogResult === "object" && "blocked" in ogResult) {
              envLogger.log(
                `Access blocked for OpenGraph fetch, trying next option`,
                { effectiveUrl },
                { category: "OpenGraph" },
              );
              continue;
            }

            if (ogResult && !("permanentFailure" in ogResult) && !("blocked" in ogResult)) {
              // Check if we actually got meaningful data
              const hasValidData = ogResult.title || ogResult.description || ogResult.imageUrl;

              if (hasValidData) {
                envLogger.log(
                  `Successfully crawled OpenGraph`,
                  {
                    url,
                    title: ogResult.title,
                    descriptionPreview: ogResult.description?.substring(0, 100) ?? null,
                    imageUrl: ogResult.imageUrl ?? null,
                  },
                  { category: "OpenGraph" },
                );
                return ogResult; // Success!
              } else {
                envLogger.log(
                  `Empty metadata from OpenGraph fetch, trying next option`,
                  { url, via: isProxy ? "proxy" : "direct" },
                  { category: "OpenGraph" },
                );
              }
            }
          } catch (error: unknown) {
            lastAttemptError = error instanceof Error ? error : new Error(String(error));
            debugWarn(
              `[DataAccess/OpenGraph] Failed to fetch ${effectiveUrl}:`,
              lastAttemptError.message,
            );
          }
        }

        // All attempts failed
        throw lastAttemptError || new Error("All OpenGraph fetch attempts failed");
      },
      {
        ...RETRY_CONFIGS.OPENGRAPH_FETCH,
        onRetry: (error: unknown, attempt: number) => {
          const errorMessage = error instanceof Error ? error.message : String(error);
          debug(`[OpenGraph Retry] Attempt ${attempt} after error: ${errorMessage}`);
        },
      },
    );

    return result;
  } catch (finalError: unknown) {
    // retryWithThrow preserves the terminal error for classification here.
    const error = finalError instanceof Error ? finalError : new Error(String(finalError));
    const errorMessage = error.message;

    const isNetworkError =
      errorMessage.includes("fetch failed") ||
      errorMessage.includes("ENOTFOUND") ||
      errorMessage.includes("timeout") ||
      errorMessage.includes("ECONNREFUSED");

    const isHttpError =
      errorMessage.includes("HTTP 4") ||
      errorMessage.includes("HTTP 5") ||
      errorMessage.includes("All OpenGraph fetch attempts failed");

    if (isNetworkError) {
      debug(`[DataAccess/OpenGraph] Final network connectivity issue for ${url}: ${errorMessage}`);
    } else if (isHttpError) {
      debug(`[DataAccess/OpenGraph] Final HTTP error for ${url}: ${errorMessage}`);
    } else {
      envLogger.log(
        `Final unexpected error for OpenGraph fetch`,
        { url, error: errorMessage },
        { category: "OpenGraph" },
      );
    }

    return { networkFailure: true, lastError: error };
  }
}
