/**
 * @fileoverview Unit tests for POST /api/admin/upload
 * @vitest-environment node
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/admin/upload/route";
import type { ingestEpubBuffer } from "@/lib/books/epub-ingestion";
import type { parseEpubFromBuffer } from "@/lib/books/epub-parser";
import type { writeBinaryS3 } from "@/lib/s3/binary";
import type { deleteFromS3 } from "@/lib/s3/objects";
import type { resolveDefaultEndpointCompatibleEmbeddingConfig } from "@/lib/ai/openai-compatible/feature-config";

const mocks = vi.hoisted(() => ({
  auth: vi.fn<() => Promise<{ userId: string | null; sessionClaims?: unknown }>>(),
  writeBinaryS3: vi.fn<typeof writeBinaryS3>(),
  deleteFromS3: vi.fn<typeof deleteFromS3>(),
  ingestEpubBuffer: vi.fn<typeof ingestEpubBuffer>(),
  parseEpubFromBuffer: vi.fn<typeof parseEpubFromBuffer>(),
  resolveEmbeddingConfig: vi.fn<typeof resolveDefaultEndpointCompatibleEmbeddingConfig>(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/s3/binary", () => ({
  writeBinaryS3: mocks.writeBinaryS3,
}));

vi.mock("@/lib/s3/objects", () => ({
  deleteFromS3: mocks.deleteFromS3,
}));

vi.mock("@/lib/books/epub-ingestion", () => ({
  ingestEpubBuffer: mocks.ingestEpubBuffer,
}));

vi.mock("@/lib/books/epub-parser", () => ({
  parseEpubFromBuffer: mocks.parseEpubFromBuffer,
}));

vi.mock("@/lib/ai/openai-compatible/feature-config", () => ({
  resolveDefaultEndpointCompatibleEmbeddingConfig: mocks.resolveEmbeddingConfig,
}));

describe("POST /api/admin/upload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({
      userId: "user_admin",
      sessionClaims: { metadata: { role: "admin" } },
    });
    mocks.writeBinaryS3.mockResolvedValue(undefined);
    mocks.deleteFromS3.mockResolvedValue(undefined);
    mocks.resolveEmbeddingConfig.mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.auth.mockResolvedValueOnce({ userId: null });
    const form = new FormData();
    form.set("destination", "images/");

    const response = await POST(
      new Request("http://localhost/api/admin/upload", { method: "POST", body: form }),
    );
    expect(response.status).toBe(401);
    expect(mocks.writeBinaryS3).not.toHaveBeenCalled();
  });

  it("returns 403 when signed in without admin role", async () => {
    mocks.auth.mockResolvedValueOnce({ userId: "user_viewer", sessionClaims: {} });
    const form = new FormData();
    form.set("destination", "images/");

    const response = await POST(
      new Request("http://localhost/api/admin/upload", { method: "POST", body: form }),
    );
    expect(response.status).toBe(403);
    expect(mocks.writeBinaryS3).not.toHaveBeenCalled();
  });

  it("rejects mismatched extension for books/epubs/", async () => {
    const form = new FormData();
    form.set("destination", "books/epubs/");
    form.set("file", new File(["hello"], "notes.txt", { type: "text/plain" }));

    const response = await POST(
      new Request("http://localhost/api/admin/upload", { method: "POST", body: form }),
    );
    expect(response.status).toBe(400);
    expect(mocks.writeBinaryS3).not.toHaveBeenCalled();
  });

  it("uploads an image to images/ and returns public URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_S3_CDN_URL", "https://cdn.example.com");
    const form = new FormData();
    form.set("destination", "images/");
    form.set(
      "file",
      new File([new Uint8Array([137, 80, 78, 71])], "cover.png", { type: "image/png" }),
    );

    const response = await POST(
      new Request("http://localhost/api/admin/upload", { method: "POST", body: form }),
    );
    expect(response.status).toBe(200);
    const outcome = (await response.json()) as { success: boolean; s3Key: string; url: string };
    expect(outcome.success).toBe(true);
    expect(outcome.s3Key).toMatch(/^images\/\d+-[0-9a-f]{8}-cover\.png$/);
    expect(outcome.url).toBe(`https://cdn.example.com/${outcome.s3Key}`);
    expect(mocks.writeBinaryS3).toHaveBeenCalledOnce();
  });

  it("triggers EPUB pgvector ingestion when uploading to books/epubs/", async () => {
    vi.stubEnv("DATABASE_URL", "postgres://localhost:5432/test");
    mocks.resolveEmbeddingConfig.mockReturnValue({
      baseUrl: "https://gateway.example",
      apiKey: "test-key",
      embeddingSpaceId: "qwen3-embedding-4b",
      model: "Qwen/Qwen3-Embedding-4B",
    });
    mocks.ingestEpubBuffer.mockResolvedValueOnce({
      bookId: "epub_123",
      bookSlug: "test-book-epub_123",
      title: "Test Book",
      author: "Test Author",
      contentHash: "deadbeef",
      cached: false,
      chunksIndexed: 6,
      totalWords: 3200,
      totalChapters: 3,
    });

    const form = new FormData();
    form.set("destination", "books/epubs/");
    form.set(
      "file",
      new File([new Uint8Array([80, 75, 3, 4])], "sample.epub", { type: "application/epub+zip" }),
    );

    const response = await POST(
      new Request("http://localhost/api/admin/upload", { method: "POST", body: form }),
    );
    expect(response.status).toBe(200);
    const outcome = (await response.json()) as {
      success: boolean;
      ingestion?: { status: string; chunksIndexed: number; bookSlug: string };
    };
    expect(outcome.success).toBe(true);
    expect(outcome.ingestion?.status).toBe("complete");
    expect(outcome.ingestion?.chunksIndexed).toBe(6);
    expect(outcome.ingestion?.bookSlug).toBe("test-book-epub_123");
    expect(mocks.ingestEpubBuffer).toHaveBeenCalledOnce();
  });
});
