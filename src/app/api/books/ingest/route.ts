/**
 * EPUB Ingestion API Route
 *
 * Streams an EPUB from S3, chunks chapters, generates Qwen3-Embedding-4B
 * vectors, and persists chapter-level embeddings in PostgreSQL (pgvector).
 * Protected by Clerk authentication or optional `BOOK_INGEST_SECRET` Bearer.
 *
 * @module app/api/books/ingest/route
 */

import { timingSafeEqual } from "node:crypto";
import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { ingestEpubFromS3 } from "@/lib/books/epub-ingestion";
import { isAllowedEpubS3Key } from "@/lib/books/epub-s3";
import { S3NotFoundError } from "@/lib/s3/errors";
import {
  hasClerkAdminRole,
  isMissingClerkMiddlewareError,
  requireCloudflareHeaders,
} from "@/lib/utils/api-utils";
import logger from "@/lib/utils/logger";
import { epubIngestRequestSchema } from "@/types/books/ingestion";

function hasValidIngestSecret(request: Request): boolean {
  const configured = process.env.BOOK_INGEST_SECRET?.trim();
  if (!configured) return false;
  const authHeader = request.headers.get("authorization");
  if (!authHeader?.startsWith("Bearer ")) return false;
  const token = authHeader.slice("Bearer ".length).trim();
  const a = Buffer.from(token);
  const b = Buffer.from(configured);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function authorizeIngestRequest(
  request: Request,
): Promise<"authorized" | "unauthenticated" | "forbidden"> {
  if (hasValidIngestSecret(request)) return "authorized";

  try {
    const { userId, sessionClaims } = await auth();
    if (!userId) return "unauthenticated";
    return hasClerkAdminRole(sessionClaims) ? "authorized" : "forbidden";
  } catch (error) {
    if (isMissingClerkMiddlewareError(error)) {
      return "unauthenticated";
    }
    throw error;
  }
}

export async function POST(request: Request): Promise<Response> {
  const cloudflareResponse = requireCloudflareHeaders(request.headers, {
    route: "/api/books/ingest",
  });
  if (cloudflareResponse) return cloudflareResponse;

  const authStatus = await authorizeIngestRequest(request);
  if (authStatus === "unauthenticated") {
    return NextResponse.json(
      { success: false, error: "Authentication required to ingest EPUB files." },
      { status: 401 },
    );
  }
  if (authStatus === "forbidden") {
    return NextResponse.json(
      { success: false, error: "Admin access required to ingest EPUB files." },
      { status: 403 },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  const parsed = epubIngestRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Invalid EPUB ingestion request.",
        details: parsed.error.issues,
      },
      { status: 400 },
    );
  }

  if (!isAllowedEpubS3Key(parsed.data.s3Key)) {
    return NextResponse.json(
      {
        success: false,
        error: "s3Key must reference a .epub object under books/epubs/ or books/epub/.",
      },
      { status: 400 },
    );
  }

  try {
    const result = await ingestEpubFromS3({
      s3Key: parsed.data.s3Key,
      bookId: parsed.data.bookId,
      force: parsed.data.force,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (error: unknown) {
    if (error instanceof S3NotFoundError) {
      return NextResponse.json(
        { success: false, error: `EPUB not found in storage: ${parsed.data.s3Key}` },
        { status: 404 },
      );
    }

    logger.error("[Books Ingest API] EPUB ingestion failed", { s3Key: parsed.data.s3Key }, error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "EPUB ingestion failed",
      },
      { status: 500 },
    );
  }
}
