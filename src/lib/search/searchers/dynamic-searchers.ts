/**
 * Dynamic Content Search Functions
 *
 * Hybrid PostgreSQL search (FTS + trigram + pgvector) for bookmarks and books.
 *
 * @module lib/search/searchers/dynamic-searchers
 */

import {
  indexedBookFieldsSchema,
  type BookSearchHit,
  type SearchResult,
} from "@/types/schemas/search";
import type { QueryEmbeddingContext } from "@/types/search";
import { sanitizeSearchQuery } from "@/lib/validators/search";
import { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";
import { hybridSearchBookmarks } from "@/lib/db/queries/hybrid-search";
import { hybridSearchBooks } from "@/lib/db/queries/hybrid-search-books-blog";
import { searchBookChunks } from "@/lib/db/queries/book-chunks";
import { generateBookSlug } from "@/lib/books/slug-helpers";
import { buildBookmarkPath } from "@/lib/bookmarks/bookmark-helpers";
import { getBooksIndex } from "@/lib/search/loaders/dynamic-content";
import { envLogger } from "@/lib/utils/env-logger";
import { scoreByRank } from "@/lib/search/search-content";

const SEARCH_LIMIT = 50;

/**
 * Search bookmarks via hybrid PostgreSQL (FTS + trigram + pgvector).
 */
export async function searchBookmarks(
  query: string,
  context?: QueryEmbeddingContext,
): Promise<SearchResult[]> {
  const sanitizedQuery = sanitizeSearchQuery(query);
  if (!sanitizedQuery) return [];

  const embedding = await buildQueryEmbedding(
    sanitizedQuery,
    "[searchBookmarks]",
    "bookmark",
    context,
  );
  const rows = await hybridSearchBookmarks({
    query: sanitizedQuery,
    embedding,
    limit: SEARCH_LIMIT,
  });

  return rows.map(({ bookmark, score }) => ({
    id: bookmark.id,
    type: "bookmark" as const,
    title: bookmark.title,
    description: bookmark.description,
    url: buildBookmarkPath(bookmark.slug),
    score,
  }));
}

async function searchBooksIndex(query: string): Promise<BookSearchHit[]> {
  const index = await getBooksIndex();
  const results = index
    .search(query, { prefix: true, fuzzy: 0.2 })
    .slice(0, SEARCH_LIMIT)
    .map((hit) => {
      const { id, title, authors } = indexedBookFieldsSchema.parse(hit);
      if (typeof authors === "string") throw new TypeError("The book index stored authors as text");
      return {
        id,
        type: "book" as const,
        title,
        description: authors?.join(", "),
        url: `/books/${generateBookSlug(title, id, authors)}`,
        score: hit.score,
      };
    });
  return scoreByRank(results);
}

/**
 * Search books via hybrid PostgreSQL (FTS + trigram + pgvector).
 */
export async function searchBooks(
  query: string,
  context?: QueryEmbeddingContext,
): Promise<BookSearchHit[]> {
  const sanitizedQuery = sanitizeSearchQuery(query);
  if (!sanitizedQuery) return [];

  let rows: Awaited<ReturnType<typeof hybridSearchBooks>>;
  const topExcerptByBookId = new Map<string, string>();
  try {
    const embedding = await buildQueryEmbedding(sanitizedQuery, "[searchBooks]", "book", context);
    rows = await hybridSearchBooks({ query: sanitizedQuery, embedding, limit: SEARCH_LIMIT });
    if (rows.length > 0) {
      try {
        const chunkHits = await searchBookChunks({
          query: sanitizedQuery,
          embedding,
          limit: Math.min(rows.length * 2, 10),
        });
        for (const hit of chunkHits) {
          if (!topExcerptByBookId.has(hit.bookId) && hit.excerpt) {
            topExcerptByBookId.set(hit.bookId, `${hit.chapterTitle}: ${hit.excerpt}`);
          }
        }
      } catch {
        // Chapter excerpt enrichment is additive; book results stay intact if chunk lookup fails.
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    envLogger.log(
      "[searchBooks] Hybrid book search failed; using indexed fallback",
      { error: message },
      { category: "Search" },
    );
    return searchBooksIndex(sanitizedQuery);
  }

  return rows.map((r) => {
    const excerpt = topExcerptByBookId.get(r.id);
    const authorLabel = r.authors?.join(", ");
    const description = excerpt ? [authorLabel, excerpt].filter(Boolean).join(" — ") : authorLabel;
    return {
      id: r.id,
      type: "book" as const,
      title: r.title,
      description,
      url: `/books/${r.slug}`,
      score: r.score,
    };
  });
}
