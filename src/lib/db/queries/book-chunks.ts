/**
 * Semantic Book Chapter Chunk Queries (pgvector halfvec(2560))
 *
 * Retrieves chapter-level EPUB passages stored in the unified `embeddings`
 * table (`domain = 'book'`, `entity_id = '<bookId>#chunk-<n>'`) for book
 * semantic search and LLM context enrichment.
 *
 * @module lib/db/queries/book-chunks
 */

import { sql } from "drizzle-orm";
import { db } from "@/lib/db/connection";
import { CONTENT_EMBEDDING_DIMENSIONS } from "@/lib/db/schema/content-embeddings";
import type { BookChunkSearchHit } from "@/types/books/ingestion";

const DEFAULT_CHUNK_LIMIT = 10;
const EXCERPT_PREVIEW_LENGTH = 420;

function extractChapterTitle(rowTitle: string, bookTitle: string): string {
  const prefix = `${bookTitle} — `;
  if (rowTitle.startsWith(prefix)) {
    return rowTitle.slice(prefix.length).trim() || "Excerpt";
  }
  return rowTitle.trim() || "Excerpt";
}

function formatChunkExcerpt(embeddingText: string | null): string {
  if (!embeddingText) return "";
  const separator = embeddingText.indexOf("\n\n");
  const body = separator === -1 ? embeddingText : embeddingText.slice(separator + 2);
  const compact = body.replace(/\s+/g, " ").trim();
  if (compact.length <= EXCERPT_PREVIEW_LENGTH) return compact;
  return `${compact.slice(0, EXCERPT_PREVIEW_LENGTH - 1).trimEnd()}…`;
}

/**
 * Search indexed EPUB chapter passages by semantic vector similarity (or text
 * fallback when no query embedding is available).
 */
export async function searchBookChunks(options: {
  query: string;
  embedding?: number[] | undefined;
  bookId?: string | undefined;
  limit?: number;
}): Promise<BookChunkSearchHit[]> {
  const { query, embedding, bookId, limit = DEFAULT_CHUNK_LIMIT } = options;
  const trimmed = query.trim();
  if (!trimmed) return [];

  const bookFilter = bookId ? sql`AND split_part(e.entity_id, '#chunk-', 1) = ${bookId}` : sql``;

  if (embedding && embedding.length === CONTENT_EMBEDDING_DIMENSIONS) {
    const vecLit = `[${embedding.join(",")}]`;
    const castVec = sql.raw(`'${vecLit}'::halfvec(${CONTENT_EMBEDDING_DIMENSIONS})`);

    const rows = await db.execute<{
      book_id: string;
      book_title: string;
      book_slug: string;
      authors: string[] | null;
      chunk_entity_id: string;
      chunk_title: string;
      embedding_text: string | null;
      similarity: string | number;
    }>(sql`
      SELECT
        b.id AS book_id,
        b.title AS book_title,
        b.slug AS book_slug,
        b.authors,
        e.entity_id AS chunk_entity_id,
        e.title AS chunk_title,
        e.embedding_text,
        1.0 - (e.qwen_4b_fp16_embedding <=> ${castVec}) AS similarity
      FROM embeddings e
      JOIN books b ON b.id = split_part(e.entity_id, '#chunk-', 1)
      WHERE e.domain = 'book'
        AND e.entity_id LIKE '%#chunk-%'
        AND e.qwen_4b_fp16_embedding IS NOT NULL
        ${bookFilter}
      ORDER BY e.qwen_4b_fp16_embedding <=> ${castVec}, e.entity_id
      LIMIT ${limit}
    `);

    return rows.map((row) => ({
      bookId: row.book_id,
      bookTitle: row.book_title,
      bookSlug: row.book_slug,
      authors: row.authors,
      chunkEntityId: row.chunk_entity_id,
      chapterTitle: extractChapterTitle(row.chunk_title, row.book_title),
      excerpt: formatChunkExcerpt(row.embedding_text),
      similarity: Number(row.similarity),
    }));
  }

  const tsQuery = sql`websearch_to_tsquery('english', ${trimmed})`;
  const rows = await db.execute<{
    book_id: string;
    book_title: string;
    book_slug: string;
    authors: string[] | null;
    chunk_entity_id: string;
    chunk_title: string;
    embedding_text: string | null;
    rank: string | number;
  }>(sql`
    SELECT
      b.id AS book_id,
      b.title AS book_title,
      b.slug AS book_slug,
      b.authors,
      e.entity_id AS chunk_entity_id,
      e.title AS chunk_title,
      e.embedding_text,
      ts_rank_cd(to_tsvector('english', coalesce(e.embedding_text, '')), ${tsQuery}) AS rank
    FROM embeddings e
    JOIN books b ON b.id = split_part(e.entity_id, '#chunk-', 1)
    WHERE e.domain = 'book'
      AND e.entity_id LIKE '%#chunk-%'
      AND to_tsvector('english', coalesce(e.embedding_text, '')) @@ ${tsQuery}
      ${bookFilter}
    ORDER BY rank DESC, e.entity_id
    LIMIT ${limit}
  `);

  return rows.map((row) => ({
    bookId: row.book_id,
    bookTitle: row.book_title,
    bookSlug: row.book_slug,
    authors: row.authors,
    chunkEntityId: row.chunk_entity_id,
    chapterTitle: extractChapterTitle(row.chunk_title, row.book_title),
    excerpt: formatChunkExcerpt(row.embedding_text),
    similarity: Number(row.rank),
  }));
}

/**
 * Retrieve opening indexed chapter excerpts for a specific book (LLM context).
 */
export async function getBookSampleChunks(bookId: string, limit = 3): Promise<string[]> {
  const prefix = `${bookId}#chunk-%`;
  const rows = await db.execute<{ embedding_text: string | null }>(sql`
    SELECT embedding_text
    FROM embeddings
    WHERE domain = 'book'
      AND entity_id LIKE ${prefix}
    ORDER BY entity_id ASC
    LIMIT ${limit}
  `);
  return rows.map((row) => formatChunkExcerpt(row.embedding_text)).filter(Boolean);
}
