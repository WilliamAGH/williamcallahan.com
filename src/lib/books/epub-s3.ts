/**
 * S3 EPUB Source & Streaming Download
 *
 * Streams EPUB archives from S3 / DigitalOcean Spaces with incremental
 * SHA-256 hashing and hard size enforcement to avoid unbounded memory
 * pressure on large files.
 *
 * @module lib/books/epub-s3
 */

import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getS3Client } from "@/lib/s3/client";
import { getS3Config } from "@/lib/s3/config";
import { S3NotFoundError, S3OperationError } from "@/lib/s3/errors";
import { safeStringifyValue } from "@/lib/utils/error-utils";
import { isS3Error, isS3NotFound } from "@/lib/utils/s3-error-guards";
import type { StreamedS3Epub } from "@/types/books/ingestion";

/** Canonical S3 storage path prefixes for book assets. */
export const BOOK_S3_PREFIXES = {
  epubs: "books/epubs/",
  legacyEpubs: "books/epub/",
  pdfs: "books/pdf/",
  covers: "books/covers/",
} as const;

/** Maximum EPUB download size (50 MB). */
export const MAX_EPUB_S3_BYTES = 50 * 1024 * 1024;

/**
 * Validate that an S3 key targets a safe `.epub` path under a books prefix.
 */
export function isAllowedEpubS3Key(key: string): boolean {
  const normalized = key.trim();
  if (!normalized || normalized.includes("..") || normalized.startsWith("/")) {
    return false;
  }
  const hasAllowedPrefix =
    normalized.startsWith(BOOK_S3_PREFIXES.epubs) ||
    normalized.startsWith(BOOK_S3_PREFIXES.legacyEpubs);
  return hasAllowedPrefix && normalized.toLowerCase().endsWith(".epub");
}

/**
 * Compute SHA-256 hex digest of an in-memory EPUB buffer.
 */
export function computeEpubSha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function consumeStreamWithHash(
  body: unknown,
  s3Key: string,
  maxBytes: number,
): Promise<{ buffer: Buffer; sha256: string; byteLength: number }> {
  const hash = createHash("sha256");

  if (Buffer.isBuffer(body)) {
    if (body.byteLength > maxBytes) {
      throw new S3OperationError(
        `EPUB ${s3Key} exceeds maximum size of ${maxBytes} bytes (${body.byteLength} bytes)`,
        { operation: "streamEpubFromS3", key: s3Key },
      );
    }
    hash.update(body);
    return { buffer: body, sha256: hash.digest("hex"), byteLength: body.byteLength };
  }

  if (body instanceof Uint8Array) {
    const buffer = Buffer.from(body);
    if (buffer.byteLength > maxBytes) {
      throw new S3OperationError(
        `EPUB ${s3Key} exceeds maximum size of ${maxBytes} bytes (${buffer.byteLength} bytes)`,
        { operation: "streamEpubFromS3", key: s3Key },
      );
    }
    hash.update(buffer);
    return { buffer, sha256: hash.digest("hex"), byteLength: buffer.byteLength };
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  const pushChunk = (rawChunk: unknown, abortStream?: () => void): void => {
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : rawChunk instanceof Uint8Array
        ? Buffer.from(rawChunk)
        : Buffer.from(String(rawChunk));
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      abortStream?.();
      throw new S3OperationError(`EPUB ${s3Key} exceeds maximum size of ${maxBytes} bytes`, {
        operation: "streamEpubFromS3",
        key: s3Key,
      });
    }
    hash.update(chunk);
    chunks.push(chunk);
  };

  if (body instanceof Readable) {
    const nodeStream: AsyncIterable<unknown> = body;
    for await (const rawChunk of nodeStream) {
      pushChunk(rawChunk, () => {
        if (!body.destroyed) body.destroy();
      });
    }
    return { buffer: Buffer.concat(chunks), sha256: hash.digest("hex"), byteLength: totalBytes };
  }

  if (typeof ReadableStream !== "undefined" && body instanceof ReadableStream) {
    const reader: ReadableStreamDefaultReader<unknown> = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          pushChunk(value, () => {
            void reader.cancel("EPUB exceeded size limit");
          });
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { buffer: Buffer.concat(chunks), sha256: hash.digest("hex"), byteLength: totalBytes };
  }

  if (typeof Blob !== "undefined" && body instanceof Blob) {
    if (body.size > maxBytes) {
      throw new S3OperationError(
        `EPUB ${s3Key} exceeds maximum size of ${maxBytes} bytes (${body.size} bytes)`,
        { operation: "streamEpubFromS3", key: s3Key },
      );
    }
    const buffer = Buffer.from(await body.arrayBuffer());
    hash.update(buffer);
    return { buffer, sha256: hash.digest("hex"), byteLength: buffer.byteLength };
  }

  throw new S3OperationError("Unsupported S3 response body type for EPUB stream", {
    operation: "streamEpubFromS3",
    key: s3Key,
  });
}

/**
 * Stream an EPUB object from S3 while hashing and enforcing size limits.
 */
export async function streamEpubFromS3(
  s3Key: string,
  maxBytes: number = MAX_EPUB_S3_BYTES,
): Promise<StreamedS3Epub> {
  if (!isAllowedEpubS3Key(s3Key)) {
    throw new S3OperationError(`Disallowed EPUB S3 key: ${s3Key}`, {
      operation: "streamEpubFromS3",
      key: s3Key,
    });
  }

  const config = getS3Config();
  const client = getS3Client();

  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: s3Key,
      }),
    );

    if (typeof response.ContentLength === "number" && response.ContentLength > maxBytes) {
      throw new S3OperationError(
        `EPUB ${s3Key} exceeds maximum size of ${maxBytes} bytes (${response.ContentLength} bytes)`,
        { operation: "streamEpubFromS3", key: s3Key },
      );
    }

    const { buffer, sha256, byteLength } = await consumeStreamWithHash(
      response.Body,
      s3Key,
      maxBytes,
    );

    return {
      buffer,
      sha256,
      byteLength,
      contentType: response.ContentType,
    };
  } catch (error: unknown) {
    if (error instanceof S3NotFoundError || error instanceof S3OperationError) {
      throw error;
    }
    const context = isS3Error(error)
      ? {
          operation: "streamEpubFromS3",
          key: s3Key,
          code: error.code ?? error.name,
          httpStatus: error.$metadata?.httpStatusCode,
        }
      : { operation: "streamEpubFromS3", key: s3Key };

    if (isS3NotFound(error)) {
      throw new S3NotFoundError(context, error);
    }

    throw new S3OperationError(
      `Failed to stream EPUB ${s3Key} from S3: ${safeStringifyValue(error)}`,
      context,
      error,
    );
  }
}
