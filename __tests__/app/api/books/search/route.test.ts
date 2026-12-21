/**
 * @fileoverview Unit tests for GET /api/books/search
 * @vitest-environment node
 */

import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/books/search/route";

import type { searchBookChunks } from "@/lib/db/queries/book-chunks";
import type { buildQueryEmbedding } from "@/lib/db/queries/query-embedding";

const mocks = vi.hoisted(() => ({
  buildQueryEmbedding: vi.fn<typeof buildQueryEmbedding>(),
  searchBookChunks: vi.fn<typeof searchBookChunks>(),
}));

vi.mock("@/lib/db/queries/query-embedding", () => ({
  buildQueryEmbedding: mocks.buildQueryEmbedding,
}));

vi.mock("@/lib/db/queries/book-chunks", () => ({
  searchBookChunks: mocks.searchBookChunks,
}));

describe("GET /api/books/search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns 400 when q parameter is missing", async () => {
    const req = new NextRequest("http://localhost/api/books/search");
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it("returns semantic book passage results", async () => {
    mocks.buildQueryEmbedding.mockResolvedValueOnce([0.1, 0.2]);
    mocks.searchBookChunks.mockResolvedValueOnce([
      {
        bookId: "li_1",
        bookTitle: "Distributed Systems",
        bookSlug: "distributed-systems-li_1",
        authors: ["Martin Kleppmann"],
        chunkEntityId: "li_1#chunk-0",
        chapterTitle: "Replication",
        excerpt: "Leader-based replication keeps replicas in sync.",
        similarity: 0.91,
      },
    ]);

    const req = new NextRequest("http://localhost/api/books/search?q=replication&limit=5");
    const res = await GET(req);
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.meta).toEqual({ count: 1, query: "replication", semantic: true });
    expect(data.results).toHaveLength(1);
    expect(data.results[0].chapterTitle).toBe("Replication");
  });
});
