/**
 * Semantic Book Content Search API Route
 *
 * Searches indexed EPUB chapter passages stored in PostgreSQL (pgvector)
 * and returns matching chapter excerpts alongside parent book metadata.
 *
 * @module app/api/books/search/route
 */

import { NextResponse } from "next/server";
import { searchBookChunks } from "@/lib/db/queries/book-chunks";
import { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";
import logger from "@/lib/utils/logger";
import { sanitizeSearchQuery } from "@/lib/validators/search";
import { bookPassageSearchQuerySchema } from "@/types/books/ingestion";

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const params = Object.fromEntries(url.searchParams.entries());
  const parsed = bookPassageSearchQuerySchema.safeParse(params);

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid search parameters", details: parsed.error.issues },
      { status: 400 },
    );
  }

  const sanitizedQuery = sanitizeSearchQuery(parsed.data.q);
  if (!sanitizedQuery) {
    return NextResponse.json({ results: [], meta: { count: 0, query: "" } });
  }

  try {
    const embedding = await buildQueryEmbedding(sanitizedQuery, "[BooksSearchAPI]", "book");
    const hits = await searchBookChunks({
      query: sanitizedQuery,
      embedding,
      bookId: parsed.data.bookId,
      limit: parsed.data.limit,
    });

    return NextResponse.json(
      {
        results: hits,
        meta: {
          count: hits.length,
          query: sanitizedQuery,
          semantic: Boolean(embedding),
        },
      },
      {
        headers: {
          "Cache-Control": "public, max-age=60, s-maxage=300",
        },
      },
    );
  } catch (error: unknown) {
    logger.error(
      "[BooksSearchAPI] Failed to search book passages",
      { query: sanitizedQuery },
      error,
    );
    return NextResponse.json({ error: "Failed to search book content" }, { status: 500 });
  }
}
