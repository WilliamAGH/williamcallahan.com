/**
 * Admin Destination File Upload API Route
 *
 * Accepts authenticated multipart file uploads for configured S3 destinations
 * (`books/epubs/`, `books/covers/`, `images/`, `documents/`), uploads to
 * DigitalOcean Spaces, and triggers EPUB chapter ingestion for `books/epubs/`.
 *
 * @module app/api/admin/upload/route
 */

import { createHash } from "node:crypto";
import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { resolveDefaultEndpointCompatibleEmbeddingConfig } from "@/lib/ai/openai-compatible/feature-config";
import { ingestEpubBuffer } from "@/lib/books/epub-ingestion";
import { parseEpubFromBuffer } from "@/lib/books/epub-parser";
import { writeBinaryS3 } from "@/lib/s3/binary";
import { deleteFromS3 } from "@/lib/s3/objects";
import {
  hasClerkAdminRole,
  isMissingClerkMiddlewareError,
  requireCloudflareHeaders,
} from "@/lib/utils/api-utils";
import logger from "@/lib/utils/logger";
import {
  UPLOAD_DESTINATION_CONFIGS,
  UploadDestinationSchema,
  validateFileForDestination,
  type AdminIngestionSummary,
  type UploadDestination,
} from "@/types/schemas/upload";

const SHORT_HASH_LENGTH = 8;
const DEFAULT_CDN_BASE = "https://s3-storage.callahan.cloud";

const EXTENSION_CONTENT_TYPES: { readonly [ext: string]: string } = {
  ".epub": "application/epub+zip",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function sanitizeFileName(fileName: string): string {
  const baseName = fileName.split(/[\\/]/).pop() ?? "upload";
  return baseName
    .toLowerCase()
    .replace(/[^a-z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function buildDestinationS3Key(
  destination: UploadDestination,
  fileName: string,
  buffer: Buffer,
): string {
  const timestamp = Date.now();
  const shortHash = createHash("sha256").update(buffer).digest("hex").slice(0, SHORT_HASH_LENGTH);
  const safeName = sanitizeFileName(fileName) || "file";
  return `${destination}${timestamp}-${shortHash}-${safeName}`;
}

function resolveContentType(file: File, destination: UploadDestination): string {
  const lowerName = file.name.toLowerCase();
  for (const [ext, mime] of Object.entries(EXTENSION_CONTENT_TYPES)) {
    if (lowerName.endsWith(ext)) return mime;
  }
  const declared = file.type.trim();
  if (declared) return declared;
  return UPLOAD_DESTINATION_CONFIGS[destination].mimeTypes[0] || "application/octet-stream";
}

function buildPublicAssetUrl(s3Key: string): string {
  const rawBase =
    process.env.NEXT_PUBLIC_S3_CDN_URL?.trim() ||
    process.env.S3_CDN_URL?.trim() ||
    DEFAULT_CDN_BASE;
  return `${rawBase.replace(/\/+$/, "")}/${s3Key}`;
}

async function runEpubIngestion(buffer: Buffer, s3Key: string): Promise<AdminIngestionSummary> {
  const embeddingConfig = resolveDefaultEndpointCompatibleEmbeddingConfig();
  if (embeddingConfig && process.env.DATABASE_URL?.trim()) {
    const ingested = await ingestEpubBuffer({ buffer, s3Key });
    return {
      status: ingested.cached ? "cached" : "complete",
      bookId: ingested.bookId,
      bookSlug: ingested.bookSlug,
      title: ingested.title,
      chunksIndexed: ingested.chunksIndexed,
      totalWords: ingested.totalWords,
    };
  }

  const parsed = await parseEpubFromBuffer(buffer, { includeHtml: false });
  return {
    status: "skipped",
    title: parsed.metadata.title,
    chunksIndexed: 0,
    totalWords: parsed.totalWordCount,
  };
}

export async function POST(request: Request): Promise<Response> {
  const cloudflareResponse = requireCloudflareHeaders(request.headers, {
    route: "/api/admin/upload",
  });
  if (cloudflareResponse) return cloudflareResponse;

  try {
    const { userId, sessionClaims } = await auth();
    if (!userId) {
      return NextResponse.json(
        { success: false, error: "Sign in required to upload files" },
        { status: 401 },
      );
    }
    if (!hasClerkAdminRole(sessionClaims)) {
      return NextResponse.json(
        { success: false, error: "Admin access required to upload files" },
        { status: 403 },
      );
    }
  } catch (error) {
    if (!isMissingClerkMiddlewareError(error)) {
      throw error;
    }
    return NextResponse.json(
      { success: false, error: "Sign in required to upload files" },
      { status: 401 },
    );
  }

  const contentTypeHeader = request.headers.get("content-type");
  if (!contentTypeHeader?.toLowerCase().includes("multipart/form-data")) {
    return NextResponse.json(
      { success: false, error: "Expected multipart/form-data upload request" },
      { status: 415 },
    );
  }

  let s3Key: string | null = null;
  let uploaded = false;

  try {
    const formData = await request.formData();
    const file = formData.get("file");
    const destinationRaw = formData.get("destination");

    if (!file || !(file instanceof File)) {
      return NextResponse.json({ success: false, error: "No file selected" }, { status: 400 });
    }

    const destinationResult = UploadDestinationSchema.safeParse(destinationRaw);
    if (!destinationResult.success) {
      return NextResponse.json(
        { success: false, error: "Unsupported upload destination" },
        { status: 400 },
      );
    }
    const destination = destinationResult.data;

    const validation = validateFileForDestination(file, destination);
    if ("error" in validation) {
      return NextResponse.json({ success: false, error: validation.error }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    s3Key = buildDestinationS3Key(destination, file.name, buffer);
    const contentType = resolveContentType(file, destination);

    await writeBinaryS3(s3Key, buffer, contentType);
    uploaded = true;

    let ingestion: AdminIngestionSummary | undefined;
    if (UPLOAD_DESTINATION_CONFIGS[destination].triggersIngestion) {
      try {
        ingestion = await runEpubIngestion(buffer, s3Key);
      } catch (ingestionError) {
        if (uploaded && s3Key) {
          try {
            await deleteFromS3(s3Key);
          } catch (cleanupError) {
            logger.error(
              "[Admin Upload API] Failed S3 cleanup after EPUB error",
              { s3Key },
              cleanupError,
            );
          }
        }
        throw ingestionError;
      }
    }

    const url = buildPublicAssetUrl(s3Key);
    return NextResponse.json({
      success: true,
      s3Key,
      url,
      destination,
      fileName: file.name,
      fileSize: file.size,
      uploadedAt: new Date().toISOString(),
      ...(ingestion ? { ingestion } : {}),
    });
  } catch (error: unknown) {
    logger.error("[Admin Upload API] Upload failed", { s3Key }, error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Upload failed",
      },
      { status: 500 },
    );
  }
}
