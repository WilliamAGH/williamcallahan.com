/**
 * @fileoverview Unit tests for pgvector EPUB ingestion and SHA-256 caching
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { embedTextsWithEndpointCompatibleModel } from "@/lib/ai/openai-compatible/embeddings-client";
import type { resolveDefaultEndpointCompatibleEmbeddingConfig } from "@/lib/ai/openai-compatible/feature-config";
import type { parseEpubFromBuffer } from "@/lib/books/epub-parser";
import {
  buildBookChunkEntityId,
  extractParentBookId,
  ingestEpubBuffer,
} from "@/lib/books/epub-ingestion";
import { CONTENT_EMBEDDING_DIMENSIONS } from "@/lib/db/schema/content-embeddings";

const mocks = vi.hoisted(() => {
  const executeMock = vi.fn<(...args: unknown[]) => Promise<unknown[]>>();
  const insertOnConflictDoNothingMock = vi
    .fn<(...args: unknown[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const insertOnConflictDoUpdateMock = vi
    .fn<(...args: unknown[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const insertValuesMock = vi.fn<(...args: unknown[]) => Promise<void>>().mockImplementation(() => {
    const basePromise = Promise.resolve(undefined);
    return Object.assign(basePromise, {
      onConflictDoNothing: insertOnConflictDoNothingMock,
      onConflictDoUpdate: insertOnConflictDoUpdateMock,
    });
  });
  const insertMock = vi.fn<(...args: unknown[]) => { values: typeof insertValuesMock }>(() => ({
    values: insertValuesMock,
  }));
  const deleteWhereMock = vi
    .fn<(...args: unknown[]) => Promise<void>>()
    .mockResolvedValue(undefined);
  const deleteMock = vi.fn<(...args: unknown[]) => { where: typeof deleteWhereMock }>(() => ({
    where: deleteWhereMock,
  }));
  const tx = { insert: insertMock, delete: deleteMock, execute: executeMock };
  const transactionMock = vi.fn<(cb: (client: typeof tx) => Promise<void>) => Promise<void>>(
    async (cb) => cb(tx),
  );

  return {
    executeMock,
    insertMock,
    insertValuesMock,
    deleteMock,
    deleteWhereMock,
    transactionMock,
    assertDatabaseWriteAllowed: vi.fn<(operation: string) => void>(),
    parseEpubMock: vi.fn<typeof parseEpubFromBuffer>(),
    embedTextsMock: vi.fn<typeof embedTextsWithEndpointCompatibleModel>(),
    resolveEmbeddingConfigMock: vi.fn<typeof resolveDefaultEndpointCompatibleEmbeddingConfig>(),
    clearBooksCacheMock: vi.fn<() => void>(),
  };
});

vi.mock("@/lib/db/connection", () => ({
  assertDatabaseWriteAllowed: mocks.assertDatabaseWriteAllowed,
  db: {
    execute: mocks.executeMock,
    transaction: mocks.transactionMock,
  },
}));

vi.mock("@/lib/books/epub-parser", () => ({
  parseEpubFromBuffer: mocks.parseEpubMock,
}));

vi.mock("@/lib/ai/openai-compatible/embeddings-client", () => ({
  embedTextsWithEndpointCompatibleModel: mocks.embedTextsMock,
}));

vi.mock("@/lib/ai/openai-compatible/feature-config", () => ({
  resolveDefaultEndpointCompatibleEmbeddingConfig: mocks.resolveEmbeddingConfigMock,
}));

vi.mock("@/lib/books/books-data-access.server", () => ({
  clearBooksCache: mocks.clearBooksCacheMock,
}));

const sampleVector = Array.from({ length: CONTENT_EMBEDDING_DIMENSIONS }, () => 0.01);

describe("epub-ingestion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.parseEpubMock.mockResolvedValue({
      metadata: {
        title: "Designing Data-Intensive Applications",
        author: "Martin Kleppmann",
        isbn: "9781449373320",
        description: "Reliable, scalable, maintainable systems.",
      },
      chapters: [
        {
          id: "ch1",
          title: "Chapter 1",
          order: 0,
          htmlContent: "",
          textContent: "Distributed systems reliability and scalability foundations.",
          wordCount: 7,
        },
      ],
      totalWordCount: 7,
      totalChapters: 1,
    });
    mocks.resolveEmbeddingConfigMock.mockReturnValue({
      baseUrl: "https://gateway.example",
      apiKey: "test-key",
      embeddingSpaceId: "qwen3-embedding-4b",
      model: "Qwen/Qwen3-Embedding-4B",
    });
  });

  it("formats and parses parent book IDs from chunk entity IDs", () => {
    expect(buildBookChunkEntityId("li_abc123", 4)).toBe("li_abc123#chunk-4");
    expect(extractParentBookId("li_abc123#chunk-4")).toBe("li_abc123");
    expect(extractParentBookId("li_abc123")).toBe("li_abc123");
  });

  it("returns cached result and skips embedding calls when SHA-256 matches existing chunks", async () => {
    mocks.executeMock
      .mockResolvedValueOnce([
        { id: "li_ddia", slug: "designing-data-intensive-applications-li_ddia" },
      ])
      .mockResolvedValueOnce([{ chunk_count: 3, matched_hash: 3 }]);

    const result = await ingestEpubBuffer({
      buffer: Buffer.from("same-epub-bytes"),
      s3Key: "books/epubs/ddia.epub",
    });

    expect(result.cached).toBe(true);
    expect(result.bookId).toBe("li_ddia");
    expect(result.chunksIndexed).toBe(3);
    expect(mocks.embedTextsMock).not.toHaveBeenCalled();
    expect(mocks.transactionMock).not.toHaveBeenCalled();
  });

  it("embeds summary and chapter chunks and persists them into pgvector embeddings", async () => {
    mocks.executeMock
      .mockResolvedValueOnce([]) // ISBN lookup
      .mockResolvedValueOnce([]) // title lookup
      .mockResolvedValueOnce([{ chunk_count: 0, matched_hash: 0 }]); // cache check

    mocks.embedTextsMock.mockResolvedValueOnce([sampleVector, sampleVector]);

    const result = await ingestEpubBuffer({
      buffer: Buffer.from("fresh-epub-bytes"),
      s3Key: "books/epubs/ddia.epub",
    });

    expect(result.cached).toBe(false);
    expect(result.bookId).toMatch(/^epub_[0-9a-f]{16}$/);
    expect(result.chunksIndexed).toBe(1);
    expect(mocks.embedTextsMock).toHaveBeenCalledOnce();
    expect(mocks.transactionMock).toHaveBeenCalledOnce();
    expect(mocks.deleteMock).toHaveBeenCalledOnce();
    expect(mocks.clearBooksCacheMock).toHaveBeenCalledOnce();
  });
});
