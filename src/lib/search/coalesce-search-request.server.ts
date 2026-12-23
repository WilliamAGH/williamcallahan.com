import { isCloudflareWorkerRuntime } from "@/lib/utils/cloudflare-runtime";

/**
 * In-flight search request map for request coalescing.
 * Prevents duplicate concurrent API calls for the same search key.
 * Key format: "scope:query" for scoped searches or just "query" for site-wide.
 */
const inFlightSearches = new Map<string, Promise<unknown>>();

/**
 * Coalesces concurrent search requests with the same key.
 * If a search with the same key is already in-flight, returns the existing promise.
 * Otherwise, executes the search function and caches the promise until completion.
 *
 * @template T - The return type of the search function
 * @param key - Unique key for this search (e.g., "blog:typescript" or "all:react")
 * @param searchFn - Async function that performs the actual search
 * @returns Promise resolving to search results
 *
 * @example
 * // For scoped search
 * const results = await coalesceSearchRequest(
 *   `${scope}:${query}`,
 *   () => searchBlogPostsServerSide(query)
 * );
 *
 * @example
 * // For site-wide search
 * const results = await coalesceSearchRequest(
 *   `all:${query}`,
 *   () => performSiteWideSearch(query)
 * );
 */
export async function coalesceSearchRequest<T>(
  key: string,
  searchFn: () => Promise<T>,
): Promise<T> {
  // On Workers a request that awaits a search started by another request hangs when that request
  // is canceled, so each one runs its own.
  if (isCloudflareWorkerRuntime()) return searchFn();

  // Check for existing in-flight search
  const existing = inFlightSearches.get(key);
  if (existing) {
    console.log(`[Search] Reusing in-flight search for key: "${key}"`);
    return existing as Promise<T>;
  }

  // Create new search promise with cleanup
  const searchPromise = (async () => {
    try {
      return await searchFn();
    } finally {
      // Always clean up after completion
      inFlightSearches.delete(key);
    }
  })();

  // Store for coalescing
  inFlightSearches.set(key, searchPromise);

  return searchPromise;
}
