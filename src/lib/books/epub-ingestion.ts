/**
 * EPUB Ingestion Pipeline (PostgreSQL + pgvector halfvec(2560))
 *
 * Parses EPUB archives, chunks chapter content, computes Qwen3-Embedding-4B
 * vectors, and persists both book-level and chapter-chunk embeddings into the
 * unified `embeddings` table (`domain = 'book'`, zero structural DDL).
 *
 * Uses SHA-256 content hashes stored in `content_date` (`sha256:<digest>`) to
 * skip redundant re-embedding of unchanged EPUB files.
 *
 * @module lib/books/epub-ingestion
 */

import { and, eq, like, sql } from "drizzle-orm";
import { embedTextsWithEndpointCompatibleModel } from "@/lib/ai/openai-compatible/embeddings-client";
import { resolveDefaultEndpointCompatibleEmbeddingConfig } from "@/lib/ai/openai-compatible/feature-config";
import { clearBooksCache } from "@/lib/books/books-data-access.server";
import { parseEpubFromBuffer } from "@/lib/books/epub-parser";
import { computeEpubSha256, streamEpubFromS3 } from "@/lib/books/epub-s3";
import { generateBookSlug } from "@/lib/books/slug-helpers";
import { chunkChapters } from "@/lib/books/text-chunker";
import { assertDatabaseWriteAllowed, db } from "@/lib/db/connection";
import { booksIndividual } from "@/lib/db/schema/books-individual";
import {
  CONTENT_EMBEDDING_DIMENSIONS,
  embeddings as embeddingsTable,
} from "@/lib/db/schema/content-embeddings";
import logger from "@/lib/utils/logger";
import type { EpubIngestionResult } from "@/types/books/ingestion";
import type { ParsedEpub } from "@/types/books/parsing";

const EMBEDDING_BATCH_SIZE = 16;
const EMBEDDING_BATCH_CHAR_BUDGET = 240_000;
const CHUNK_ENTITY_SEPARATOR = "#chunk-";
const HASH_PREFIX = "sha256:";
const HASH_ID_LENGTH = 16;
const SUMMARY_EXCERPT_CHAR_LIMIT = 4_000;
const ISBN_13_LENGTH = 13;
const ISBN_10_LENGTH = 10;

export function buildBookChunkEntityId(bookId: string, chunkIndex: number): string {
  return `${bookId}${CHUNK_ENTITY_SEPARATOR}${chunkIndex}`;
}

export function extractParentBookId(entityId: string): string {
  const separatorIndex = entityId.indexOf(CHUNK_ENTITY_SEPARATOR);
  return separatorIndex === -1 ? entityId : entityId.slice(0, separatorIndex);
}

function buildHalfvecLiteral(embedding: number[]): string {
  if (embedding.length !== CONTENT_EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Embedding dimension mismatch. Expected ${CONTENT_EMBEDDING_DIMENSIONS}, received ${embedding.length}.`,
    );
  }
  const serialized = embedding.map((value, idx) => {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Embedding contains non-finite value at index ${idx}.`);
    }
    return value.toString();
  });
  return `'[${serialized.join(",")}]'::halfvec(${CONTENT_EMBEDDING_DIMENSIONS})`;
}

function normalizeIsbn(isbn?: string): { isbn10?: string; isbn13?: string } {
  if (!isbn) return {};
  const digits = isbn.replace(/[^0-9X]/gi, "");
  if (digits.length === ISBN_13_LENGTH) return { isbn13: digits };
  if (digits.length === ISBN_10_LENGTH) return { isbn10: digits };
  return {};
}

async function resolveTargetBookIdentity(
  parsed: ParsedEpub,
  sha256: string,
  explicitBookId?: string,
): Promise<{ bookId: string; bookSlug: string; existingRecord: boolean }> {
  const { isbn10, isbn13 } = normalizeIsbn(parsed.metadata.isbn);

  if (explicitBookId) {
    const rows = await db.execute<{ id: string; slug: string }>(sql`
      SELECT id, slug FROM books WHERE id = ${explicitBookId} LIMIT 1
    `);
    const matched = rows[0];
    if (matched) {
      return { bookId: matched.id, bookSlug: matched.slug, existingRecord: true };
    }
    return {
      bookId: explicitBookId,
      bookSlug: generateBookSlug(
        parsed.metadata.title,
        explicitBookId,
        [parsed.metadata.author],
        isbn13,
        isbn10,
      ),
      existingRecord: false,
    };
  }

  if (isbn13 || isbn10) {
    const rows = await db.execute<{ id: string; slug: string }>(sql`
      SELECT id, slug FROM books
      WHERE (${isbn13 ?? null}::text IS NOT NULL AND isbn13 = ${isbn13 ?? null})
         OR (${isbn10 ?? null}::text IS NOT NULL AND isbn10 = ${isbn10 ?? null})
      LIMIT 1
    `);
    const matched = rows[0];
    if (matched) {
      return { bookId: matched.id, bookSlug: matched.slug, existingRecord: true };
    }
  }

  const normalizedTitle = parsed.metadata.title.trim().toLowerCase();
  const titleRows = await db.execute<{ id: string; slug: string }>(sql`
    SELECT id, slug FROM books WHERE lower(trim(title)) = ${normalizedTitle} LIMIT 1
  `);
  const matchedByTitle = titleRows[0];
  if (matchedByTitle) {
    return { bookId: matchedByTitle.id, bookSlug: matchedByTitle.slug, existingRecord: true };
  }

  const generatedId = `epub_${sha256.slice(0, HASH_ID_LENGTH)}`;
  return {
    bookId: generatedId,
    bookSlug: generateBookSlug(
      parsed.metadata.title,
      generatedId,
      [parsed.metadata.author],
      isbn13,
      isbn10,
    ),
    existingRecord: false,
  };
}

async function checkCachedIngestion(
  bookId: string,
  sha256: string,
): Promise<{ cached: boolean; chunkCount: number }> {
  const expectedTag = `${HASH_PREFIX}${sha256}`;
  const chunkPrefix = `${bookId}${CHUNK_ENTITY_SEPARATOR}%`;

  const rows = await db.execute<{ chunk_count: number; matched_hash: number }>(sql`
    SELECT
      count(*)::int AS chunk_count,
      count(*) FILTER (WHERE content_date = ${expectedTag})::int AS matched_hash
    FROM embeddings
    WHERE domain = 'book'
      AND entity_id LIKE ${chunkPrefix}
      AND qwen_4b_fp16_embedding IS NOT NULL
  `);

  const row = rows[0];
  if (!row || row.chunk_count === 0) {
    return { cached: false, chunkCount: 0 };
  }
  return {
    cached: row.matched_hash === row.chunk_count,
    chunkCount: row.chunk_count,
  };
}

async function embedInBatches(texts: string[]): Promise<number[][]> {
  const config = resolveDefaultEndpointCompatibleEmbeddingConfig();
  if (!config) {
    throw new Error(
      "AI_DEFAULT_EMBEDDING_MODEL is not configured. Set it to enable EPUB vector ingestion.",
    );
  }

  const allVectors: number[][] = [];
  let cursor = 0;

  while (cursor < texts.length) {
    const batch: string[] = [];
    let chars = 0;
    while (cursor < texts.length && batch.length < EMBEDDING_BATCH_SIZE) {
      const text = texts[cursor];
      if (text === undefined) break;
      if (batch.length > 0 && chars + text.length > EMBEDDING_BATCH_CHAR_BUDGET) break;
      batch.push(text);
      chars += text.length;
      cursor += 1;
    }

    const vectors = await embedTextsWithEndpointCompatibleModel({
      config,
      input: batch,
      tier: "batch",
      workload: "williamcallahan.com:bookIndexEmbedding:batch",
      retry: { maxRetries: 2, baseDelayMs: 1_000, maxDelayMs: 10_000 },
    });

    if (vectors.length !== batch.length) {
      throw new Error(
        `EPUB embedding count mismatch. Expected ${batch.length}, received ${vectors.length}.`,
      );
    }
    allVectors.push(...vectors);
  }

  return allVectors;
}

/**
 * Ingest an in-memory EPUB buffer into PostgreSQL + pgvector (`embeddings`).
 */
export async function ingestEpubBuffer(options: {
  buffer: Buffer;
  s3Key?: string;
  bookId?: string | undefined;
  sha256?: string;
  force?: boolean | undefined;
}): Promise<EpubIngestionResult> {
  assertDatabaseWriteAllowed("ingestEpubBuffer");

  const sha256 = options.sha256 ?? computeEpubSha256(options.buffer);
  const parsed = await parseEpubFromBuffer(options.buffer, { includeHtml: false });
  const { bookId, bookSlug, existingRecord } = await resolveTargetBookIdentity(
    parsed,
    sha256,
    options.bookId,
  );

  if (!options.force) {
    const cacheStatus = await checkCachedIngestion(bookId, sha256);
    if (cacheStatus.cached) {
      logger.info("[EPUB Ingestion] Skipping unchanged EPUB (SHA-256 cache hit)", {
        bookId,
        s3Key: options.s3Key,
        contentHash: sha256,
        chunksIndexed: cacheStatus.chunkCount,
      });
      return {
        bookId,
        bookSlug,
        title: parsed.metadata.title,
        author: parsed.metadata.author,
        ...(options.s3Key ? { s3Key: options.s3Key } : {}),
        contentHash: sha256,
        cached: true,
        chunksIndexed: cacheStatus.chunkCount,
        totalWords: parsed.totalWordCount,
        totalChapters: parsed.totalChapters,
      };
    }
  }

  const chunks = chunkChapters(
    parsed.chapters.map((chapter) => ({
      id: chapter.id,
      title: chapter.title,
      text: chapter.textContent,
    })),
  );

  const summaryText = [
    `Title: ${parsed.metadata.title}`,
    `Author: ${parsed.metadata.author}`,
    parsed.metadata.publisher ? `Publisher: ${parsed.metadata.publisher}` : null,
    parsed.metadata.description ? `Description: ${parsed.metadata.description}` : null,
    chunks[0]?.text
      ? `Opening Excerpt: ${chunks[0].text.slice(0, SUMMARY_EXCERPT_CHAR_LIMIT)}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");

  const chunkInputs = chunks.map((chunk) => {
    const chapterHeading = chunk.chapterTitle ?? `Section ${chunk.index + 1}`;
    return `Book: ${parsed.metadata.title}\nAuthor: ${parsed.metadata.author}\nChapter: ${chapterHeading}\n\n${chunk.text}`;
  });

  const vectors = await embedInBatches([summaryText, ...chunkInputs]);
  const summaryVector = vectors[0];
  if (!summaryVector) {
    throw new Error("Failed to generate book summary embedding vector.");
  }

  const now = Date.now();
  const hashTag = `${HASH_PREFIX}${sha256}`;
  const { isbn10, isbn13 } = normalizeIsbn(parsed.metadata.isbn);
  const publishedYear = parsed.metadata.date?.match(/\b(19|20)\d{2}\b/)?.[0] ?? null;

  await db.transaction(async (tx) => {
    if (!existingRecord) {
      await tx
        .insert(booksIndividual)
        .values({
          id: bookId,
          title: parsed.metadata.title,
          slug: bookSlug,
          authors: [parsed.metadata.author],
          publisher: parsed.metadata.publisher ?? null,
          publishedYear,
          genres: parsed.metadata.subjects ?? null,
          description: parsed.metadata.description ?? null,
          formats: ["ebook"],
          isbn10: isbn10 ?? null,
          isbn13: isbn13 ?? null,
        })
        .onConflictDoNothing({ target: booksIndividual.id });
    }

    await tx
      .insert(embeddingsTable)
      .values({
        domain: "book",
        entityId: bookId,
        title: parsed.metadata.title,
        embeddingText: summaryText,
        contentDate: hashTag,
        qwen4bFp16Embedding: sql.raw(buildHalfvecLiteral(summaryVector)),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [embeddingsTable.domain, embeddingsTable.entityId],
        set: {
          title: parsed.metadata.title,
          embeddingText: summaryText,
          contentDate: hashTag,
          qwen4bFp16Embedding: sql.raw(buildHalfvecLiteral(summaryVector)),
          updatedAt: now,
        },
      });

    // Clear previous chunks for this book before writing current chunk vectors
    await tx
      .delete(embeddingsTable)
      .where(
        and(
          eq(embeddingsTable.domain, "book"),
          like(embeddingsTable.entityId, `${bookId}${CHUNK_ENTITY_SEPARATOR}%`),
        ),
      );

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      const chunkVector = vectors[index + 1];
      const chunkText = chunkInputs[index];
      if (!chunk || !chunkVector || chunkText === undefined) continue;

      const chapterTitle = chunk.chapterTitle ?? `Section ${chunk.index + 1}`;
      await tx.insert(embeddingsTable).values({
        domain: "book",
        entityId: buildBookChunkEntityId(bookId, chunk.index),
        title: `${parsed.metadata.title} — ${chapterTitle}`,
        embeddingText: chunkText,
        contentDate: hashTag,
        qwen4bFp16Embedding: sql.raw(buildHalfvecLiteral(chunkVector)),
        updatedAt: now,
      });
    }
  });

  clearBooksCache();

  logger.info("[EPUB Ingestion] Indexed EPUB chapter embeddings", {
    bookId,
    s3Key: options.s3Key,
    chunksIndexed: chunks.length,
    totalWords: parsed.totalWordCount,
    totalChapters: parsed.totalChapters,
  });

  return {
    bookId,
    bookSlug,
    title: parsed.metadata.title,
    author: parsed.metadata.author,
    ...(options.s3Key ? { s3Key: options.s3Key } : {}),
    contentHash: sha256,
    cached: false,
    chunksIndexed: chunks.length,
    totalWords: parsed.totalWordCount,
    totalChapters: parsed.totalChapters,
  };
}

/**
 * Stream an EPUB from S3 and ingest its chapter embeddings into pgvector.
 */
export async function ingestEpubFromS3(options: {
  s3Key: string;
  bookId?: string | undefined;
  force?: boolean;
}): Promise<EpubIngestionResult> {
  const streamed = await streamEpubFromS3(options.s3Key);
  return ingestEpubBuffer({
    buffer: streamed.buffer,
    s3Key: options.s3Key,
    bookId: options.bookId,
    sha256: streamed.sha256,
    force: options.force,
  });
}
