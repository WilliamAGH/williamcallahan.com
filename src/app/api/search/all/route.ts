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
 */

import { searchBlogPostsServerSide } from "@/lib/blog/server-search";
import { searchBookmarks, searchBooks } from "@/lib/search/searchers/dynamic-searchers";
import {
  searchEducation,
  searchExperience,
  searchInvestments,
  searchProjects,
} from "@/lib/search/searchers/static-searchers";
import { searchThoughts } from "@/lib/search/searchers/thoughts-search";
import { searchTags } from "@/lib/search/searchers/tag-search";
import { searchAiAnalysis } from "@/lib/search/searchers/ai-analysis-searcher";
import {
  applySearchGuards,
  createSearchErrorResponse,
  withNoStoreHeaders,
} from "@/lib/search/api-guards";
import { coalesceSearchRequest } from "@/lib/search/coalesce-search-request.server";
import { preventCaching } from "@/lib/utils/api-utils";
import { getFailureMessage } from "@/lib/utils/error-utils";
import { validateSearchQuery } from "@/lib/validators/search";
import { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";
import {
  KEYWORD_ONLY_SCOPES,
  VALID_SCOPES,
  type SearchResult,
  type SearchScope,
} from "@/types/schemas/search";
import { NextResponse, connection, type NextRequest } from "next/server";

// CRITICAL: Check build phase AT RUNTIME using dynamic property access.
// Direct property access (process.env.NEXT_PHASE) gets inlined by Turbopack/webpack
// during build, permanently baking "phase-production-build" into the bundle.
// Using bracket notation with a variable key prevents static analysis and inlining.
const PHASE_ENV_KEY = "NEXT_PHASE" as const;
const BUILD_PHASE_VALUE = "phase-production-build" as const;
const isProductionBuildPhase = (): boolean => process.env[PHASE_ENV_KEY] === BUILD_PHASE_VALUE;

// Per-source timeout in milliseconds (prevents slow sources from blocking entire search)
// Note: Cold starts require S3 index loading which can take 2-8+ seconds depending on:
//   - S3 latency and index size
//   - Slug mapping load time
//   - Memory pressure conditions
// Default increased to 20 seconds to handle worst-case cold starts.
// Override via SEARCH_SOURCE_TIMEOUT_MS environment variable if needed.
const SOURCE_TIMEOUT_MS = Number(process.env.SEARCH_SOURCE_TIMEOUT_MS) || 20_000;

/**
 * Bounds one source: a timeout yields no results, so a slow source cannot block the entire
 * search. A failure is logged under the source's name and rethrown for allSettled to isolate.
 */
async function withTimeout<T>(
  promise: Promise<T[]>,
  timeoutMs: number,
  sourceName: string,
): Promise<T[]> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<T[]>((resolve) => {
    timeoutId = setTimeout(() => {
      console.warn(`[Search] ${sourceName} search timed out after ${timeoutMs}ms`);
      resolve([]);
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } catch (error) {
    console.error(
      `[Search] ${sourceName} search failed; its results are missing:`,
      getFailureMessage(error),
    );
    throw error;
  } finally {
    // Clear timeout to prevent spurious warning logs when the actual search wins the race
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

// Helper to safely extract fulfilled values from Promise.allSettled
function getFulfilled<T>(result: PromiseSettledResult<T>): T | [] {
  return result.status === "fulfilled" ? result.value : [];
}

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
    // Analysis rows only repeat other scopes, so the default search leaves them out.
    const shouldSearch = (scope: SearchScope): boolean =>
      scopes === null ? scope !== "analysis" : scopes.has(scope);
    // "posts" is an alias for "blog", so either scope runs the blog searcher.
    const runsScope = (scope: SearchScope): boolean =>
      scope === "blog" ? shouldSearch("blog") || shouldSearch("posts") : shouldSearch(scope);
    // A request scoped entirely to keyword-only domains must not wait on the
    // embedding round trip for a vector no searcher reads.
    const needsEmbedding =
      scopes === null || Array.from(scopes).some((scope) => !KEYWORD_ONLY_SCOPES.has(scope));

    // Optional focus parameter: one scope keeps its full budget, the rest stay capped
    const focusScopes = parseScopes(request.nextUrl.searchParams.get("focus"));
    const [requestedFocus = null] = focusScopes?.size === 1 ? [...focusScopes] : [];
    const focusScope = requestedFocus === "posts" ? "blog" : requestedFocus;
    // A focus the scope filter excludes never runs, so honoring it would only
    // spend the focused budget on nothing and shrink the domains that did run.
    const focus = focusScope && runsScope(focusScope) ? focusScope : null;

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

    // Build cache key including scope for proper coalescing
    const scopeKey = scopes ? Array.from(scopes).toSorted().join(",") : "all";
    const cacheKey = `${scopeKey}:${focus ?? "none"}:${query}`;

    // Perform site-wide search with request coalescing
    const results = await coalesceSearchRequest<SearchResult[]>(cacheKey, async () => {
      // These read no vector, so they run while the embedding request is in flight.
      // allSettled is attached now so an early rejection is never unhandled.
      const keywordOnlySearches = Promise.allSettled([
        shouldSearch("experience")
          ? withTimeout(searchExperience(query), SOURCE_TIMEOUT_MS, "experience")
          : Promise.resolve([]),
        shouldSearch("education")
          ? withTimeout(searchEducation(query), SOURCE_TIMEOUT_MS, "education")
          : Promise.resolve([]),
        shouldSearch("tags")
          ? withTimeout(searchTags(query), SOURCE_TIMEOUT_MS, "tags")
          : Promise.resolve([]),
      ]);
      // Embed the query once; every searcher reuses the vector instead of racing
      // nine embedding calls against the per-call timeout.
      const context = needsEmbedding
        ? { precomputed: await buildQueryEmbedding(query, "[search/all]", "all") }
        : {};
      // Only run searches for requested scopes (or all if no scope specified)
      // Each search is wrapped with a timeout to prevent slow sources from blocking
      // Note: "posts" is an alias for "blog" (handled identically to scoped route)
      const settled = await Promise.allSettled([
        runsScope("blog")
          ? withTimeout(searchBlogPostsServerSide(query, context), SOURCE_TIMEOUT_MS, "blog")
          : Promise.resolve([]),
        shouldSearch("investments")
          ? withTimeout(searchInvestments(query, context), SOURCE_TIMEOUT_MS, "investments")
          : Promise.resolve([]),
        shouldSearch("bookmarks")
          ? withTimeout(searchBookmarks(query, context), SOURCE_TIMEOUT_MS, "bookmarks")
          : Promise.resolve([]),
        shouldSearch("projects")
          ? withTimeout(searchProjects(query, context), SOURCE_TIMEOUT_MS, "projects")
          : Promise.resolve([]),
        shouldSearch("books")
          ? withTimeout(searchBooks(query, context), SOURCE_TIMEOUT_MS, "books")
          : Promise.resolve([]),
        shouldSearch("thoughts")
          ? withTimeout(searchThoughts(query, context), SOURCE_TIMEOUT_MS, "thoughts")
          : Promise.resolve([]),
        shouldSearch("analysis")
          ? withTimeout(searchAiAnalysis(query, context), SOURCE_TIMEOUT_MS, "analysis")
          : Promise.resolve([]),
      ]);

      const [
        blogResults,
        investmentResults,
        bookmarkResults,
        projectResults,
        bookResults,
        thoughtResults,
        analysisResults,
      ] = settled.map(getFulfilled) as [
        SearchResult[],
        SearchResult[],
        SearchResult[],
        SearchResult[],
        SearchResult[],
        SearchResult[],
        SearchResult[],
      ];
      const keywordOnlySettled = await keywordOnlySearches;
      const [experienceResults, educationResults, tagResults] = keywordOnlySettled.map(
        getFulfilled,
      ) as [SearchResult[], SearchResult[], SearchResult[]];

      // Add category prefixes for clarity in terminal (single source of truth for all prefixes)
      const prefixedBlogResults = blogResults.map((r) => ({ ...r, title: `[Blog] ${r.title}` }));
      const prefixedInvestmentResults = investmentResults.map((r) => ({
        ...r,
        title: `[Investments] ${r.title}`,
      }));
      const prefixedExperienceResults = experienceResults.map((r) => ({
        ...r,
        title: `[Experience] ${r.title}`,
      }));
      const prefixedEducationResults = educationResults.map((r) => ({
        ...r,
        title: `[Education] ${r.title}`,
      }));
      const prefixedBookmarkResults = bookmarkResults.map((r) => ({
        ...r,
        title: `[Bookmark] ${r.title}`,
      }));
      const prefixedProjectResults = projectResults.map((r) => ({
        ...r,
        title: `[Projects] ${r.title}`,
      }));
      const prefixedBookResults = bookResults.map((r) => ({ ...r, title: `[Books] ${r.title}` }));
      const prefixedThoughtResults = thoughtResults.map((r) => ({
        ...r,
        title: `[Thoughts] ${r.title}`,
      }));
      // Tag results already have hierarchical format: [Blog] > [Tags] > React
      // Analysis results already have hierarchical format: [Books] > Clean Code > "Summary: ..."
      // No additional prefix needed for these

      // Limit results per category to prevent memory explosion
      const MAX_TOTAL_RESULTS = 50;
      const DEFAULT_RESULTS_PER_CATEGORY = 24;
      // The per-category cap keeps one domain from crowding out the others in a
      // mixed list; a single-scope request has nothing to share the budget with.
      const MAX_RESULTS_PER_CATEGORY =
        scopes?.size === 1 ? MAX_TOTAL_RESULTS : DEFAULT_RESULTS_PER_CATEGORY;
      // Tag rows are navigation, not content: a bookmark or post that matches the
      // query outranks every "[Tags] > ..." row regardless of score, and tags only
      // fill slots that content left empty.
      const navigational = (result: SearchResult): number => (result.type === "tag" ? 1 : 0);
      const byRelevance = (a: SearchResult, b: SearchResult) =>
        navigational(a) - navigational(b) || b.score - a.score;
      const byScope: Array<[SearchScope, SearchResult[]]> = [
        ["blog", prefixedBlogResults],
        ["investments", prefixedInvestmentResults],
        ["experience", prefixedExperienceResults],
        ["education", prefixedEducationResults],
        ["bookmarks", prefixedBookmarkResults],
        ["projects", prefixedProjectResults],
        ["books", prefixedBookResults],
        ["thoughts", prefixedThoughtResults],
        ["tags", tagResults],
        ["analysis", analysisResults],
      ];

      // A focused domain keeps its whole searcher budget (up to MAX_TOTAL_RESULTS);
      // every other domain is capped per category and then competes for the
      // remaining slots, so the focused hits are never evicted by the merge.
      const focused = byScope
        .filter(([scope]) => scope === focus)
        .flatMap(([, rows]) => rows.slice(0, MAX_TOTAL_RESULTS));
      const others = byScope
        .filter(([scope]) => scope !== focus)
        .flatMap(([, rows]) => rows.slice(0, MAX_RESULTS_PER_CATEGORY))
        .toSorted(byRelevance)
        .slice(0, focus ? DEFAULT_RESULTS_PER_CATEGORY : MAX_TOTAL_RESULTS);

      return [...focused, ...others].toSorted(byRelevance);
    });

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
