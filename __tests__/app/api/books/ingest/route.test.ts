/**
 * @fileoverview Unit tests for POST /api/books/ingest
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/books/ingest/route";
import { S3NotFoundError } from "@/lib/s3/errors";

import type { ingestEpubFromS3 } from "@/lib/books/epub-ingestion";

const mocks = vi.hoisted(() => ({
  auth: vi.fn<() => Promise<{ userId: string | null; sessionClaims?: unknown }>>(),
  ingestEpubFromS3: vi.fn<typeof ingestEpubFromS3>(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/books/epub-ingestion", () => ({
  ingestEpubFromS3: mocks.ingestEpubFromS3,
}));

describe("POST /api/books/ingest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({
      userId: "user_admin_1",
      sessionClaims: { metadata: { role: "admin" } },
    });
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.auth.mockResolvedValueOnce({ userId: null });
    const req = new Request("http://localhost/api/books/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ s3Key: "books/epubs/book.epub" }),
    });

    const res = await POST(req);
    expect(res.status).toBe(401);
    expect(mocks.ingestEpubFromS3).not.toHaveBeenCalled();
  });

  it("returns 403 when signed in without admin role", async () => {
    mocks.auth.mockResolvedValueOnce({ userId: "user_viewer", sessionClaims: {} });
    const req = new Request("http://localhost/api/books/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ s3Key: "books/epubs/book.epub" }),
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    expect(mocks.ingestEpubFromS3).not.toHaveBeenCalled();
  });

  it("returns 400 for disallowed S3 key prefix or extension", async () => {
    const req = new Request("http://localhost/api/books/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ s3Key: "images/not-a-book.png" }),
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mocks.ingestEpubFromS3).not.toHaveBeenCalled();
  });

  it("returns 404 when EPUB object is missing in S3", async () => {
    mocks.ingestEpubFromS3.mockRejectedValueOnce(
      new S3NotFoundError({ operation: "streamEpubFromS3", key: "books/epubs/missing.epub" }),
    );
    const req = new Request("http://localhost/api/books/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ s3Key: "books/epubs/missing.epub" }),
    });

    const res = await POST(req);
    expect(res.status).toBe(404);
  });

  it("returns 200 with ingestion statistics for authenticated valid requests", async () => {
    mocks.ingestEpubFromS3.mockResolvedValueOnce({
      bookId: "epub_1234",
      bookSlug: "test-book-epub_1234",
      title: "Test Book",
      author: "Author",
      s3Key: "books/epubs/test.epub",
      contentHash: "abc123",
      cached: false,
      chunksIndexed: 8,
      totalWords: 4200,
      totalChapters: 4,
    });

    const req = new Request("http://localhost/api/books/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ s3Key: "books/epubs/test.epub" }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    const data: unknown = await res.json();
    expect(data).toHaveProperty("success", true);
    expect(data).toHaveProperty("chunksIndexed", 8);
    expect(mocks.ingestEpubFromS3).toHaveBeenCalledWith({
      s3Key: "books/epubs/test.epub",
      bookId: undefined,
      force: false,
    });
  });
});
