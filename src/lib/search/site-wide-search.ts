/**
 * Site-Wide Search
 *
 * Runs one query across every section of the site and merges the sections into one ranked list.
 *
 * Matching by meaning waits on an embedding from an outside provider, the longest step of a
 * search. A caller that passes `onWordMatches` receives the best word matches while that request
 * is in flight, and those rows then keep their places at the top of the full list.
 *
 * @module lib/search/site-wide-search
 */

import { searchBlogPostsServerSide } from "@/lib/blog/server-search";
import { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";
import { searchAiAnalysis } from "@/lib/search/searchers/ai-analysis-searcher";
import { searchBookmarks, searchBooks } from "@/lib/search/searchers/dynamic-searchers";
import {
  searchEducation,
  searchExperience,
  searchInvestments,
  searchProjects,
} from "@/lib/search/searchers/static-searchers";
import { searchTags } from "@/lib/search/searchers/tag-search";
import { searchThoughts } from "@/lib/search/searchers/thoughts-search";
import { getFailureMessage } from "@/lib/utils/error-utils";
import {
  KEYWORD_ONLY_SCOPES,
  VALID_SCOPES,
  type SearchResult,
  type SearchScope,
} from "@/types/schemas/search";
import type { QueryEmbeddingContext, SiteSearchRequest } from "@/types/search";

// Per-source timeout in milliseconds (prevents slow sources from blocking entire search)
// Note: Cold starts require S3 index loading which can take 2-8+ seconds depending on:
//   - S3 latency and index size
//   - Slug mapping load time
//   - Memory pressure conditions
// Default increased to 20 seconds to handle worst-case cold starts.
// Override via SEARCH_SOURCE_TIMEOUT_MS environment variable if needed.
const SOURCE_TIMEOUT_MS = Number(process.env.SEARCH_SOURCE_TIMEOUT_MS) || 20_000;

// Limit results per category to prevent memory explosion
const MAX_TOTAL_RESULTS = 50;
const DEFAULT_RESULTS_PER_CATEGORY = 24;

/**
 * Word matches shown early keep their places, so each one can hold a better full-list row lower.
 * Over 24 real queries, five early rows kept every one of the full list's top five inside the
 * first nine; a page of 24 pushed them as low as 25th.
 */
const EARLY_WORD_MATCH_LIMIT = 5;

/** Category prefixes for the terminal; tag and analysis titles already carry their hierarchy. */
const TITLE_PREFIXES: Partial<Record<SearchScope, string>> = {
  blog: "[Blog]",
  investments: "[Investments]",
  experience: "[Experience]",
  education: "[Education]",
  bookmarks: "[Bookmark]",
  projects: "[Projects]",
  books: "[Books]",
  thoughts: "[Thoughts]",
};

const SCOPE_ORDER: readonly SearchScope[] = VALID_SCOPES;

/** `early` rows are a preview; `full` rows are the list the reader ends up with. */
type SearchPass = "early" | "full";

/** One scope's ranked rows; empty when its searcher failed or timed out. */
type SourceRows = readonly [scope: SearchScope, rows: SearchResult[]];

/**
 * Bounds one source: a timeout yields no results, so a slow source cannot block the entire
 * search. A failure is logged under the source's name and rethrown for allSettled to isolate.
 * One in the early pass costs only the preview, because the full pass runs the source again.
 */
async function withTimeout<T>(
  promise: Promise<T[]>,
  timeoutMs: number,
  sourceName: string,
  pass: SearchPass,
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
    const cause = getFailureMessage(error);
    if (pass === "early") {
      console.warn(
        `[Search] ${sourceName} search failed; its early word matches are missing:`,
        cause,
      );
    } else {
      console.error(`[Search] ${sourceName} search failed; its results are missing:`, cause);
    }
    throw error;
  } finally {
    // Clear timeout to prevent spurious warning logs when the actual search wins the race
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}

function runSource(
  scope: SearchScope,
  query: string,
  context: QueryEmbeddingContext,
): Promise<SearchResult[]> {
  switch (scope) {
    case "blog":
      return searchBlogPostsServerSide(query, context);
    case "investments":
      return searchInvestments(query, context);
    case "experience":
      return searchExperience(query);
    case "education":
      return searchEducation(query);
    case "bookmarks":
      return searchBookmarks(query, context);
    case "projects":
      return searchProjects(query, context);
    case "books":
      return searchBooks(query, context);
    case "thoughts":
      return searchThoughts(query, context);
    case "tags":
      return searchTags(query);
    case "analysis":
      return searchAiAnalysis(query, context);
    default:
      return Promise.resolve([]);
  }
}

/** Runs each scope's searcher; one that fails contributes no rows and never rejects the group. */
async function runSources(
  scopes: readonly SearchScope[],
  query: string,
  pass: SearchPass,
  context: QueryEmbeddingContext = {},
): Promise<SourceRows[]> {
  const settled = await Promise.allSettled(
    scopes.map((scope) =>
      withTimeout(runSource(scope, query, context), SOURCE_TIMEOUT_MS, scope, pass),
    ),
  );
  return scopes.map((scope, index) => {
    const outcome = settled[index];
    return [scope, outcome?.status === "fulfilled" ? outcome.value : []];
  });
}

/** The scopes a request runs. */
function resolveSearchedScopes(scopes: SiteSearchRequest["scopes"]): SearchScope[] {
  return VALID_SCOPES.filter((scope) => {
    // "posts" is an alias for "blog", so either scope runs the blog searcher once.
    if (scope === "posts") return false;
    if (scope === "blog" && scopes?.has("posts")) return true;
    // Analysis rows only repeat other scopes, so the default search leaves them out.
    return scopes === null ? scope !== "analysis" : scopes.has(scope);
  });
}

// Tag rows are navigation, not content: a bookmark or post that matches the
// query outranks every "[Tags] > ..." row regardless of score, and tags only
// fill slots that content left empty.
const isNavigational = (result: SearchResult): boolean => result.type === "tag";
const byRelevance = (a: SearchResult, b: SearchResult): number =>
  Number(isNavigational(a)) - Number(isNavigational(b)) || b.score - a.score;

function mergeSources(
  sources: readonly SourceRows[],
  focus: SearchScope | null,
  isSingleScope: boolean,
): SearchResult[] {
  // The per-category cap keeps one domain from crowding out the others in a
  // mixed list; a single-scope request has nothing to share the budget with.
  const perCategory = isSingleScope ? MAX_TOTAL_RESULTS : DEFAULT_RESULTS_PER_CATEGORY;
  // Every section's best row scores the same, so the fixed scope order decides those ties.
  const labeled = sources
    .toSorted(([a], [b]) => SCOPE_ORDER.indexOf(a) - SCOPE_ORDER.indexOf(b))
    .map(([scope, rows]): SourceRows => {
      const prefix = TITLE_PREFIXES[scope];
      return [
        scope,
        prefix ? rows.map((row) => ({ ...row, title: `${prefix} ${row.title}` })) : rows,
      ];
    });

  // A focused domain keeps its whole searcher budget (up to MAX_TOTAL_RESULTS);
  // every other domain is capped per category and then competes for the
  // remaining slots, so the focused hits are never evicted by the merge.
  const focused = labeled
    .filter(([scope]) => scope === focus)
    .flatMap(([, rows]) => rows.slice(0, MAX_TOTAL_RESULTS));
  const others = labeled
    .filter(([scope]) => scope !== focus)
    .flatMap(([, rows]) => rows.slice(0, perCategory))
    .toSorted(byRelevance)
    .slice(0, focus ? DEFAULT_RESULTS_PER_CATEGORY : MAX_TOTAL_RESULTS);

  return [...focused, ...others].toSorted(byRelevance);
}

/**
 * The rows to show before the full list is ready. A reader sees only titles, so rows whose title
 * holds every searched word come before rows that match somewhere in their text.
 */
function pickWordMatches(query: string, ranked: SearchResult[]): SearchResult[] {
  const words = query.toLowerCase().split(/\s+/);
  const isInTitle = ({ title }: SearchResult): boolean => {
    const lowerTitle = title.toLowerCase();
    return words.every((word) => lowerTitle.includes(word));
  };
  return ranked
    .filter((row) => !isNavigational(row))
    .toSorted((a, b) => Number(isInTitle(b)) - Number(isInTitle(a)))
    .slice(0, EARLY_WORD_MATCH_LIMIT);
}

/**
 * Puts the rows already on screen first, unmoved, and fills in the rest of the ranked list. A
 * shown row missing from that list makes it longer, by a few rows at most, instead of costing
 * another section a row of its budget.
 */
function keepInPlace(shown: readonly SearchResult[], ranked: SearchResult[]): SearchResult[] {
  if (shown.length === 0) return ranked;
  const keyOf = (row: SearchResult): string => `${row.type}:${row.id}`;
  const shownKeys = new Set(shown.map(keyOf));
  return [...shown, ...ranked.filter((row) => !shownKeys.has(keyOf(row)))];
}

/**
 * Searches the requested scopes (or all of them) and returns the merged, ranked list.
 *
 * @param onWordMatches - Called at most once, before the full list is ready, with the best rows
 *   that match the query's words. The returned list then starts with exactly those rows. It is
 *   not called when nothing matches by word or when the full list is ready first.
 */
export async function searchSite(
  { query, scopes, focus: requestedFocus }: SiteSearchRequest,
  onWordMatches?: (rows: SearchResult[]) => void,
): Promise<SearchResult[]> {
  const searched = resolveSearchedScopes(scopes);
  const isSingleScope = scopes?.size === 1;
  // A focus the scope filter excludes never runs, so honoring it would only
  // spend the focused budget on nothing and shrink the domains that did run.
  const focus = requestedFocus && searched.includes(requestedFocus) ? requestedFocus : null;

  // Keyword-only scopes read no vector, so they run while the embedding request is in flight,
  // and a request for only those scopes never waits on an embedding at all.
  const keywordOnlyScopes = searched.filter((scope) => KEYWORD_ONLY_SCOPES.has(scope));
  const embeddedScopes = searched.filter((scope) => !KEYWORD_ONLY_SCOPES.has(scope));
  const keywordOnlyRows = runSources(keywordOnlyScopes, query, "full");

  let isComplete = false;
  let shown: SearchResult[] = [];
  const wordRows =
    onWordMatches && embeddedScopes.length > 0 ? runSources(embeddedScopes, query, "early") : null;
  const showWordMatches = async (): Promise<void> => {
    if (!wordRows || !onWordMatches) return;
    const sources = [...(await wordRows), ...(await keywordOnlyRows)];
    if (isComplete) return;
    shown = pickWordMatches(query, mergeSources(sources, focus, isSingleScope));
    if (shown.length > 0) onWordMatches(shown);
  };
  void showWordMatches();

  // Embed the query once; every searcher reuses the vector instead of racing
  // nine embedding calls against the per-call timeout.
  const precomputed =
    embeddedScopes.length > 0 ? await buildQueryEmbedding(query, "[search/all]", "all") : undefined;
  // With no vector (the provider failed), every searcher ranks by words alone.
  const embeddedRows = await runSources(embeddedScopes, query, "full", { precomputed });
  const sources = [...embeddedRows, ...(await keywordOnlyRows)];

  isComplete = true;
  return keepInPlace(shown, mergeSources(sources, focus, isSingleScope));
}
