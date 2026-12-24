/**
 * Site-Wide Search API Route
 *
 * Aggregates search results from various sections of the site (blog, investments,
 * experience, education, bookmarks) based on a single query.
 *
 * Query parameters:
 * - q: Search query string (required)
 * - scope: Comma-separated list of sources to search (optional)
 *   Valid scopes: blog, investments, experience, education, bookmarks, projects, books, thoughts, tags, analysis
 *   Example: ?q=react&scope=blog,projects
 *   analysis runs only when named: its rows repeat bookmarks, books, and projects
 *   the default search already lists.
 * - focus: A single scope that keeps its full searcher budget while every other
 *   source stays capped; unlike scope it never removes a source from the search.
 *   Example: ?q=react&focus=bookmarks
 *
 * A client that sends `Accept: text/event-stream` gets the best word matches in a `matches`
 * event while the query embedding is still in flight, then the full list, which keeps those
 * rows in place, in a `done` event (or an `error` event). Everyone else gets one JSON response.
 */

import {
  applySearchGuards,
  createSearchErrorResponse,
  withNoStoreHeaders,
} from "@/lib/search/api-guards";
import { coalesceSearchRequest } from "@/lib/search/coalesce-search-request.server";
import { preventCaching } from "@/lib/utils/api-utils";
import { getFailureMessage } from "@/lib/utils/error-utils";
import { validateSearchQuery } from "@/lib/validators/search";
import { SSE_RESPONSE_HEADERS, formatSseEvent } from "@/lib/utils/sse";
import { searchSite } from "@/lib/search/site-wide-search";
import { VALID_SCOPES, type SearchResult, type SearchScope } from "@/types/schemas/search";
import type { SiteSearchRequest } from "@/types/search";
import { NextResponse, connection, type NextRequest } from "next/server";

// CRITICAL: Check build phase AT RUNTIME using dynamic property access.
// Direct property access (process.env.NEXT_PHASE) gets inlined by Turbopack/webpack
// during build, permanently baking "phase-production-build" into the bundle.
// Using bracket notation with a variable key prevents static analysis and inlining.
const PHASE_ENV_KEY = "NEXT_PHASE" as const;
const BUILD_PHASE_VALUE = "phase-production-build" as const;
const isProductionBuildPhase = (): boolean => process.env[PHASE_ENV_KEY] === BUILD_PHASE_VALUE;

/**
 * Parse and validate scope parameter.
 * Returns null to search all scopes, or a Set of specific scopes to search.
 */
function parseScopes(scopeParam: string | null): Set<SearchScope> | null {
  if (!scopeParam) return null; // null = search all

  const requestedScopes = scopeParam
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  const validScopes = new Set<SearchScope>();

  for (const scope of requestedScopes) {
    // Check if scope is in VALID_SCOPES array (excludes "all" which uses this route)
    if ((VALID_SCOPES as readonly string[]).includes(scope)) {
      validScopes.add(scope as SearchScope);
    }
  }

  return validScopes.size > 0 ? validScopes : null;
}

/**
 * Streams a search as a `matches` event (early word matches, when there are any) and then a
 * `done` event with the full list.
 *
 * The response starts only once its first rows exist. Until then a failure is still an ordinary
 * error response, and the Cloudflare hedge (lib/worker-placement.mjs), which times the wait for
 * response headers, can still take over from a slow home server.
 */
async function streamSiteSearch(searchRequest: SiteSearchRequest): Promise<Response> {
  let reportWordMatches: (rows: SearchResult[]) => void = () => {};
  const wordMatches = new Promise<SearchResult[]>((resolve) => {
    reportWordMatches = resolve;
  });
  const fullSearch = searchSite(searchRequest, reportWordMatches);
  const early = await Promise.race([wordMatches, fullSearch.then(() => null)]);

  const encoder = new TextEncoder();
  let isCanceled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        if (!isCanceled) controller.enqueue(encoder.encode(formatSseEvent({ event, data })));
      };
      if (early) send("matches", { results: early });
      try {
        send("done", { results: await fullSearch });
      } catch (error: unknown) {
        console.error("Site-wide search failed after its word matches:", getFailureMessage(error));
        send("error", { error: "Failed to perform site-wide search" });
      }
      if (!isCanceled) controller.close();
    },
    cancel() {
      isCanceled = true;
    },
  });
  return new Response(stream, { headers: SSE_RESPONSE_HEADERS });
}

/**
 * Server-side API route for site-wide search.
 *
 * This route handles GET requests to search across multiple sections of the site
 * (blog, investments, experience, education, bookmarks) based on a single query.
 *
 * @param request - The HTTP request object.
 * @returns A JSON response containing the search results or an error message.
 */
export async function GET(request: NextRequest) {
  // connection(): ensure this handler stays request-time under cacheComponents
  await connection();
  // CRITICAL: Call preventCaching() FIRST to prevent Next.js from caching ANY response
  // If called after the build phase check, the buildPhase:true response gets cached
  preventCaching();
  if (isProductionBuildPhase()) {
    return NextResponse.json(
      {
        results: [],
        meta: {
          query: "",
          scope: "all",
          count: 0,
          timestamp: new Date().toISOString(),
          buildPhase: true,
        },
      },
      { headers: withNoStoreHeaders({ "X-Search-Build-Phase": "true" }) },
    );
  }
  try {
    // Apply request guards (rate limiting)
    const guardResponse = applySearchGuards(request);
    if (guardResponse) return guardResponse;

    const rawQuery = request.nextUrl.searchParams.get("q");

    // Validate and sanitize the query
    const validation = validateSearchQuery(rawQuery);

    if (!validation.isValid) {
      return NextResponse.json(
        { error: validation.error || "Invalid search query" },
        {
          status: 400,
          headers: withNoStoreHeaders(),
        },
      );
    }

    const query = validation.sanitized;

    // Parse optional scope parameter
    const scopeParam = request.nextUrl.searchParams.get("scope");
    const scopes = parseScopes(scopeParam);

    // Optional focus parameter: one scope keeps its full budget, the rest stay capped
    const focusScopes = parseScopes(request.nextUrl.searchParams.get("focus"));
    const [requestedFocus = null] = focusScopes?.size === 1 ? [...focusScopes] : [];
    const focus = requestedFocus === "posts" ? "blog" : requestedFocus;

    // Early exit if the sanitized query is empty
    if (query.length === 0) {
      return NextResponse.json(
        {
          results: [],
          meta: {
            query: "",
            scope: scopes ? Array.from(scopes).join(",") : "all",
            count: 0,
            timestamp: new Date().toISOString(),
          },
        },
        { headers: withNoStoreHeaders() },
      );
    }

    const searchRequest: SiteSearchRequest = { query, scopes, focus };
    // Each stream reports its own early rows, so streamed searches are never coalesced.
    if (request.headers.get("accept")?.includes("text/event-stream")) {
      return await streamSiteSearch(searchRequest);
    }

    // Build cache key including scope for proper coalescing
    const scopeKey = scopes ? Array.from(scopes).toSorted().join(",") : "all";
    const cacheKey = `${scopeKey}:${focus ?? "none"}:${query}`;

    const results = await coalesceSearchRequest(cacheKey, () => searchSite(searchRequest));

    return NextResponse.json(
      {
        results,
        meta: {
          query,
          scope: scopeKey,
          count: results.length,
          timestamp: new Date().toISOString(),
        },
      },
      { headers: withNoStoreHeaders() },
    );
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : "An unknown error occurred";
    console.error("Site-wide search API error:", errorMessage);
    return createSearchErrorResponse("Failed to perform site-wide search", errorMessage);
  }
}
