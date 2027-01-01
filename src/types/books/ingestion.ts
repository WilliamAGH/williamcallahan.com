/**
 * EPUB Ingestion & Book Passage Search Types & Schemas
 *
 * @module types/books/ingestion
 */

import { z } from "zod/v4";

export const epubIngestRequestSchema = z.object({
  s3Key: z.string().trim().min(1, "s3Key is required"),
  bookId: z.string().trim().min(1).max(160).optional(),
  force: z.boolean().optional().default(false),
});
export type EpubIngestInput = z.infer<typeof epubIngestRequestSchema>;

export interface EpubIngestionResult {
  bookId: string;
  bookSlug: string;
  title: string;
  author: string;
  s3Key?: string;
  contentHash: string;
  cached: boolean;
  chunksIndexed: number;
  totalWords: number;
  totalChapters: number;
}

export interface StreamedS3Epub {
  buffer: Buffer;
  sha256: string;
  byteLength: number;
  contentType?: string | undefined;
}

export interface BookChunkSearchHit {
  bookId: string;
  bookTitle: string;
  bookSlug: string;
  authors: string[] | null;
  chunkEntityId: string;
  chapterTitle: string;
  excerpt: string;
  similarity: number;
}

export const bookPassageSearchQuerySchema = z.object({
  q: z.string().trim().min(1, "Query parameter q is required").max(500),
  bookId: z.string().trim().min(1).max(160).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export type BookPassageFilter = z.infer<typeof bookPassageSearchQuerySchema>;
