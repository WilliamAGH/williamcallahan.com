/**
 * AI Analysis Search
 *
 * Searches AI-generated analysis content (summaries, highlights, themes)
 * across all domains: bookmarks, books, projects.
 *
 * Strategy: Query-time search using existing searchers to find parent items,
 * then fetch/filter their AI analysis from PostgreSQL.
 *
 * @module lib/search/searchers/ai-analysis-searcher
 */

import type { SearchResult } from "@/types/schemas/search";
import type {
  AnyAnalysisResponse,
  AnalysisDomainConfig,
  QueryEmbeddingContext,
} from "@/types/search";
import type { AnalysisDomain } from "@/types/ai-analysis";
import type { BookmarkAiAnalysisResponse } from "@/types/schemas/bookmark-ai-analysis";
import type { BookAiAnalysisResponse } from "@/types/schemas/book-ai-analysis";
import type { ProjectAiAnalysisResponse } from "@/types/schemas/project-ai-analysis";
import { readLatestAnalyses } from "@/lib/db/queries/ai-analysis";
import { sanitizeSearchQuery } from "@/lib/validators/search";
import { getFailureMessage } from "@/lib/utils/error-utils";
import { searchBooks, searchBookmarks } from "./dynamic-searchers";
import { searchProjects } from "./static-searchers";
import { scoreByRank } from "../search-content";
import { MAX_RECIPROCAL_RANK_SCORE } from "@/lib/db/queries/hybrid-search-config";

/** Extract searchable text from bookmark analysis. */
function extractBookmarkText(analysis: AnyAnalysisResponse): string[] {
  const a = analysis as BookmarkAiAnalysisResponse;
  return [
    a.summary,
    a.category,
    ...a.highlights,
    a.targetAudience,
    ...a.relatedResources,
    a.contextualDetails.primaryDomain,
    a.contextualDetails.format,
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
}

/** Extract searchable text from book analysis. */
function extractBookText(analysis: AnyAnalysisResponse): string[] {
  const a = analysis as BookAiAnalysisResponse;
  return [
    a.summary,
    a.category,
    ...a.keyThemes,
    a.idealReader,
    ...a.relatedReading,
    a.whyItMatters,
    a.contextualDetails.writingStyle,
    a.contextualDetails.readingLevel,
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
}

/** Extract searchable text from project analysis. */
function extractProjectText(analysis: AnyAnalysisResponse): string[] {
  const a = analysis as ProjectAiAnalysisResponse;
  return [
    a.summary,
    a.category,
    ...a.keyFeatures,
    a.targetUsers,
    ...a.relatedProjects,
    a.uniqueValue,
    a.technicalDetails.architecture,
    a.technicalDetails.complexity,
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
}

const truncate = (text: string, maxLength: number): string =>
  text.length <= maxLength ? text : text.slice(0, maxLength - 3) + "...";

/** Extract best-matching snippet from analysis for display. */
function extractSnippetFromTexts(texts: string[], query: string, fieldLabels: string[]): string {
  const queryLower = query.toLowerCase();
  const terms = queryLower.split(/\s+/).filter(Boolean);

  // Score each text by query match quality
  const scored = texts.map((text, index) => {
    const textLower = text.toLowerCase();
    let score = 0;

    // Exact phrase match is best
    if (textLower.includes(queryLower)) {
      score = 3;
    } else if (terms.every((term) => textLower.includes(term))) {
      score = 2;
    } else if (terms.some((term) => textLower.includes(term))) {
      score = 1;
    }

    return { text, score, label: fieldLabels[index] ?? "" };
  });

  // Get best match
  const best = scored.toSorted((a, b) => b.score - a.score)[0];
  if (!best || best.score === 0) {
    // Fall back to summary (first text)
    return texts[0] ? `Summary: ${truncate(texts[0], 100)}` : "";
  }

  return best.label ? `${best.label}: ${truncate(best.text, 100)}` : truncate(best.text, 100);
}

/** Domain configs mapping domain name to search behavior. */
const DOMAIN_CONFIGS: Record<AnalysisDomain, AnalysisDomainConfig> = {
  bookmarks: {
    searcher: searchBookmarks,
    prefix: "Bookmarks",
    extractSearchableText: extractBookmarkText,
    extractSnippet: (analysis, query) => {
      const a = analysis as BookmarkAiAnalysisResponse;
      return extractSnippetFromTexts(
        [a.summary, ...a.highlights, a.targetAudience, a.category],
        query,
        ["Summary", ...a.highlights.map(() => "Highlight"), "Audience", "Category"],
      );
    },
  },
  books: {
    searcher: searchBooks,
    prefix: "Books",
    extractSearchableText: extractBookText,
    extractSnippet: (analysis, query) => {
      const a = analysis as BookAiAnalysisResponse;
      return extractSnippetFromTexts(
        [a.summary, ...a.keyThemes, a.idealReader, a.whyItMatters],
        query,
        ["Summary", ...a.keyThemes.map(() => "Theme"), "Ideal Reader", "Why It Matters"],
      );
    },
  },
  projects: {
    searcher: searchProjects,
    prefix: "Projects",
    extractSearchableText: extractProjectText,
    extractSnippet: (analysis, query) => {
      const a = analysis as ProjectAiAnalysisResponse;
      return extractSnippetFromTexts(
        [a.summary, ...a.keyFeatures, a.targetUsers, a.uniqueValue],
        query,
        ["Summary", ...a.keyFeatures.map(() => "Feature"), "Target Users", "Unique Value"],
      );
    },
  },
};

const MAX_PARENT_RESULTS = 10; // Limit parent items to check per domain
const MAX_TOTAL_RESULTS = 15;

/**
 * Score how well analysis content matches the query.
 */
function scoreAnalysisMatch(texts: string[], query: string): { score: number; matchCount: number } {
  const queryLower = query.toLowerCase();
  const terms = queryLower.split(/\s+/).filter(Boolean);

  let matchCount = 0;
  let totalScore = 0;

  for (const text of texts) {
    const textLower = text.toLowerCase();

    // Exact phrase match
    if (textLower.includes(queryLower)) {
      matchCount++;
      totalScore += 1.0;
    } else if (terms.every((term) => textLower.includes(term))) {
      matchCount++;
      totalScore += 0.7;
    } else if (terms.some((term) => textLower.includes(term))) {
      matchCount++;
      totalScore += 0.3;
    }
  }

  return { score: totalScore, matchCount };
}

/**
 * Search AI analysis for a single domain.
 */
async function searchDomainAnalysis(
  domain: AnalysisDomain,
  query: string,
  context?: QueryEmbeddingContext,
): Promise<SearchResult[]> {
  const config = DOMAIN_CONFIGS[domain];
  const results: SearchResult[] = [];

  try {
    // Step 1: Search parent items to get candidates
    const parentResults = await config.searcher(query, context);
    const topParents = parentResults.slice(0, MAX_PARENT_RESULTS);

    // Step 2: Fetch their AI analyses in one query. Analyses are stored by parent id, never by slug.
    const analysisById = await readLatestAnalyses(
      domain,
      topParents.map(({ id }) => id),
    );

    // Step 3: Score and filter by analysis content match
    for (const parent of topParents) {
      const { id } = parent;
      const analysis = analysisById.get(id)?.analysis as AnyAnalysisResponse | undefined;
      if (!analysis) continue;

      const searchableTexts = config.extractSearchableText(analysis);
      const { score, matchCount } = scoreAnalysisMatch(searchableTexts, query);

      // Only include if analysis content actually matches the query
      if (matchCount > 0) {
        const snippet = config.extractSnippet(analysis, query);
        if (parent.title === undefined)
          throw new Error("The analysis search hit has no parent title");

        results.push({
          id: `analysis:${domain}:${id}`,
          type: "page",
          // Hierarchical format: [Domain] > [Parent Title] > "Snippet..."
          title: `[${config.prefix}] > ${parent.title.replace(/^\[.*?\]\s*/, "")} > "${snippet}"`,
          description: truncate("summary" in analysis ? analysis.summary : "", 150),
          url: parent.url,
          // Both terms on 0..1 before weighting. parent.score is a
          // reciprocal-rank value capped at MAX_RECIPROCAL_RANK_SCORE, while
          // scoreAnalysisMatch adds up to 1.0 per matched text and so runs to
          // several units; blending them raw let the analysis term outweigh
          // parent relevance by roughly two orders of magnitude, which made the
          // 0.4 weight decorative.
          score: (parent.score / MAX_RECIPROCAL_RANK_SCORE) * 0.4 + (score / matchCount) * 0.6,
        });
      }
    }
  } catch (error) {
    console.error(`[Search] AI analysis search failed for ${domain}:`, getFailureMessage(error));
  }

  return results;
}

/** Search AI-generated analysis content across all domains. */
export async function searchAiAnalysis(
  query: string,
  context?: QueryEmbeddingContext,
): Promise<SearchResult[]> {
  const sanitizedQuery = sanitizeSearchQuery(query);
  if (!sanitizedQuery) return [];

  // Search all domains in parallel
  const domains: AnalysisDomain[] = ["bookmarks", "books", "projects"];
  const domainResults = await Promise.all(
    domains.map((domain) => searchDomainAnalysis(domain, sanitizedQuery, context)),
  );

  // Combine, sort by score, and limit
  return scoreByRank(
    domainResults
      .flat()
      .toSorted((a, b) => b.score - a.score)
      .slice(0, MAX_TOTAL_RESULTS),
  );
}
