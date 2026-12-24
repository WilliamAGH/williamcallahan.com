/** Row shapes the queries under test request through `db.execute<Row>()`. */
type ExecuteRow =
  | { exists: number }
  | { domain: string; entity_id: string; title: string; content_date: string; similarity: number }
  | { id: string; slug: string; title: string; description: string; hybrid_score: string }
  | {
      id: string;
      title: string;
      slug: string;
      authors: string[] | null;
      description: string | null;
      cover_url: string | null;
      keyword_score: string;
    };
type ExecuteStub = (query: SQL) => Promise<ExecuteRow[]>;

const { mockExecute } = vi.hoisted(() => ({
  mockExecute: vi.fn<ExecuteStub>(),
}));

vi.mock("@/lib/db/connection", () => ({
  db: {
    execute: mockExecute,
  },
}));

import { is, SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { CONTENT_EMBEDDING_DIMENSIONS } from "@/lib/db/schema/content-embeddings";
import { hybridSearchBooks } from "@/lib/db/queries/hybrid-search-books-blog";
import { hybridSearchProjects } from "@/lib/db/queries/hybrid-search-investments";
import { hybridSearchBookmarks, hybridSearchThoughts } from "@/lib/db/queries/hybrid-search";
import {
  computeEmbeddingBlendScore,
  findRelatedBookmarkIdsForSeeds,
  findSimilarByEmbedding,
  rankEmbeddingCandidates,
} from "@/lib/db/queries/embedding-similarity";

/**
 * The rendered SQL is the only boundary these queries expose without a live
 * database, so the assertions below read it. Whitespace is collapsed first so
 * they pin the query's shape rather than its formatting.
 */
function renderLastExecuteSql(): string {
  const call = mockExecute.mock.calls.at(-1);
  if (!call) throw new Error("Expected db.execute to be called");
  const query = call[0];
  if (!is(query, SQL)) throw new Error("Expected db.execute to receive a SQL query");
  return new PgDialect().sqlToQuery(query).sql.replace(/\s+/g, " ").trim();
}

describe("embedding-similarity query helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("excludes the source entity from similarity results", async () => {
    mockExecute.mockResolvedValueOnce([{ exists: 1 }]).mockResolvedValueOnce([
      {
        domain: "bookmark",
        entity_id: "source-1",
        title: "Source",
        content_date: "2026-02-20T00:00:00.000Z",
        similarity: 0.99,
      },
      {
        domain: "blog",
        entity_id: "related-1",
        title: "Related",
        content_date: "2026-02-19T00:00:00.000Z",
        similarity: 0.91,
      },
    ]);

    const results = await findSimilarByEmbedding("bookmark", "source-1", 10);

    expect(results).toHaveLength(1);
    expect(results[0]?.entityId).toBe("related-1");
  });

  it("returns an empty list when no source embedding exists", async () => {
    mockExecute.mockResolvedValueOnce([]);

    const results = await findSimilarByEmbedding("bookmark", "missing-id", 10);

    expect(results).toEqual([]);
    expect(mockExecute).toHaveBeenCalledTimes(1);
  });

  it("applies blended scoring weights for ranking", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-27T00:00:00.000Z"));

    const score = computeEmbeddingBlendScore({
      similarity: 0.8,
      contentDate: "2026-02-20T00:00:00.000Z",
      sourceDomain: "bookmark",
      candidateDomain: "blog",
      hasDescription: true,
      isFavorite: true,
      hasWordCount: true,
    });
    const ranked = rankEmbeddingCandidates({
      sourceDomain: "bookmark",
      candidates: [
        {
          domain: "bookmark",
          entityId: "b1",
          title: "Bookmark A",
          similarity: 0.8,
          contentDate: "2026-02-20T00:00:00.000Z",
        },
        {
          domain: "blog",
          entityId: "blog-1",
          title: "Blog B",
          similarity: 0.79,
          contentDate: "2026-02-25T00:00:00.000Z",
        },
      ],
      bookmarkQualityById: new Map([
        ["b1", { hasDescription: true, isFavorite: true, hasWordCount: true }],
      ]),
      maxPerDomain: 5,
      maxTotal: 2,
    });

    expect(score).toBeCloseTo(0.8173, 3);
    expect(ranked[0]?.domain).toBe("bookmark");
    vi.useRealTimers();
  });

  it("boosts bookmark ranking when canonical tag overlap is higher", () => {
    const ranked = rankEmbeddingCandidates({
      sourceDomain: "bookmark",
      candidates: [
        {
          domain: "bookmark",
          entityId: "low-overlap",
          title: "Low overlap",
          similarity: 0.8,
          contentDate: null,
          tagOverlap: 0,
        },
        {
          domain: "bookmark",
          entityId: "high-overlap",
          title: "High overlap",
          similarity: 0.79,
          contentDate: null,
          tagOverlap: 1,
        },
      ],
      bookmarkQualityById: new Map([
        ["low-overlap", { hasDescription: true, isFavorite: true, hasWordCount: true }],
        ["high-overlap", { hasDescription: true, isFavorite: true, hasWordCount: true }],
      ]),
      maxPerDomain: 5,
      maxTotal: 2,
    });

    expect(ranked[0]?.entityId).toBe("high-overlap");
  });

  it("aggregates related bookmark IDs across multiple seed bookmarks", async () => {
    mockExecute
      .mockResolvedValueOnce([{ exists: 1 }])
      .mockResolvedValueOnce([
        {
          domain: "bookmark",
          entity_id: "related-1",
          title: "Related 1",
          content_date: "2026-02-22T00:00:00.000Z",
          similarity: 0.82,
        },
        {
          domain: "blog",
          entity_id: "blog-1",
          title: "Blog",
          content_date: "2026-02-22T00:00:00.000Z",
          similarity: 0.99,
        },
      ])
      .mockResolvedValueOnce([{ exists: 1 }])
      .mockResolvedValueOnce([
        {
          domain: "bookmark",
          entity_id: "related-2",
          title: "Related 2",
          content_date: "2026-02-24T00:00:00.000Z",
          similarity: 0.93,
        },
        {
          domain: "bookmark",
          entity_id: "related-1",
          title: "Related 1",
          content_date: "2026-02-22T00:00:00.000Z",
          similarity: 0.9,
        },
      ]);

    const result = await findRelatedBookmarkIdsForSeeds({
      seedBookmarkIds: ["seed-1", "seed-2"],
      limit: 5,
      minSimilarity: 0.8,
    });

    expect(result).toEqual(["related-2", "related-1"]);
  });
});

describe("hybrid search SQL ranking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the shown fields of each ranked bookmark without its saved page content", async () => {
    mockExecute.mockResolvedValueOnce([
      { id: "bk-1", slug: "one", title: "One", description: "First", hybrid_score: "0.91" },
      { id: "bk-2", slug: "two", title: "Two", description: "Second", hybrid_score: "0.83" },
    ]);

    const results = await hybridSearchBookmarks({
      query: "cache components",
      embedding: Array.from({ length: CONTENT_EMBEDDING_DIMENSIONS }, () => 0),
      limit: 2,
    });

    const rendered = renderLastExecuteSql();
    const existenceJoin = "JOIN bookmarks existing_bookmark ON existing_bookmark.id = e.entity_id";
    expect(rendered).toContain(
      "SELECT b.id, b.slug, b.title, b.description, c.score AS hybrid_score",
    );
    // Embeddings of deleted bookmarks must be dropped before the semantic limit is applied.
    expect(rendered).toContain(existenceJoin);
    expect(rendered.indexOf(existenceJoin)).toBeLessThan(
      rendered.indexOf("LIMIT", rendered.indexOf("semantic_results AS")),
    );
    expect(results).toEqual([
      {
        bookmark: { id: "bk-1", slug: "one", title: "One", description: "First" },
        score: 0.91,
      },
      {
        bookmark: { id: "bk-2", slug: "two", title: "Two", description: "Second" },
        score: 0.83,
      },
    ]);
  });

  it("rejects a stored bookmark that cannot be shown or linked", async () => {
    mockExecute.mockResolvedValueOnce([
      { id: "bk-1", slug: "one", title: "", description: "", hybrid_score: "0.91" },
    ]);

    await expect(
      hybridSearchBookmarks({
        query: "cache",
        embedding: Array.from({ length: CONTENT_EMBEDDING_DIMENSIONS }, () => 0),
      }),
    ).rejects.toThrow("title");
  });

  it("compares thought ids as text, the type their embeddings store them in", async () => {
    mockExecute.mockResolvedValueOnce([]);
    await hybridSearchThoughts({
      query: "patience",
      embedding: Array.from({ length: CONTENT_EMBEDDING_DIMENSIONS }, () => 0),
    });

    // PostgreSQL rejects uuid = text, which failed every semantic thoughts search.
    const rendered = renderLastExecuteSql();
    expect(rendered).toContain("SELECT id::text AS id");
    expect(rendered).toContain("JOIN thoughts t ON t.id::text = c.id");
  });

  it("ranks keyword and semantic candidates separately and fuses them by reciprocal rank", async () => {
    mockExecute.mockResolvedValueOnce([]);
    const embedding = Array.from({ length: CONTENT_EMBEDDING_DIMENSIONS }, () => 0);

    await hybridSearchProjects({ query: "aventure", embedding, limit: 5 });

    const rendered = renderLastExecuteSql();
    expect(rendered).toContain("AS keyword_rank");
    expect(rendered).toContain("ORDER BY keyword_rank");
    expect(rendered).toContain("AS semantic_rank");
    expect(rendered).toContain("k.keyword_rank), 0)");
    expect(rendered).toContain("s.semantic_rank), 0) AS score");
    expect(rendered).toContain("ORDER BY c.score DESC, c.keyword_rank NULLS LAST, c.id");
    expect(rendered).toContain("LIMIT $");
  });

  it.each([
    ["projects", hybridSearchProjects],
    ["books", hybridSearchBooks],
  ])(
    "breaks tied cosine distances on entity_id in the %s semantic CTE, rank and candidate set alike",
    async (_name, search) => {
      // Ordering on distance alone hands tied rows arbitrary row_number() values.
      // The window order decides the rank the RRF score is computed from; the
      // CTE order decides which rows survive SEMANTIC_CANDIDATE_LIMIT. Both need
      // the tie-break, and the outer ORDER BY can repair neither.
      mockExecute.mockResolvedValueOnce([]);
      const embedding = Array.from({ length: CONTENT_EMBEDDING_DIMENSIONS }, () => 0);

      await search({ query: "aventure", embedding, limit: 5 });

      const rendered = renderLastExecuteSql();
      const semanticCte = rendered.slice(
        rendered.indexOf("semantic_results AS ("),
        rendered.indexOf("combined AS ("),
      );

      expect(semanticCte).not.toBe("");
      // one in the window ORDER BY, one in the CTE ORDER BY
      expect(semanticCte.split(", entity_id").length - 1).toBe(2);
    },
  );

  it("uses word-level trigram similarity and reciprocal rank for book fallback search", async () => {
    mockExecute.mockResolvedValueOnce([
      {
        id: "book-1",
        title: "TypeScript Quickly",
        slug: "typescript-quickly",
        authors: ["Yakov Fain"],
        description: null,
        cover_url: null,
        keyword_score: "0.25",
      },
    ]);

    const results = await hybridSearchBooks({ query: "typescrip", limit: 1 });

    const rendered = renderLastExecuteSql();
    expect(rendered).toContain("word_similarity(");
    expect(rendered).toContain("<% title");
    expect(rendered).toContain("row_number() OVER (ORDER BY");
    expect(rendered).toContain("AS keyword_score");
    expect(rendered).toContain("ORDER BY keyword_score DESC LIMIT");
    expect(results[0]?.score).toBe(0.25);
  });
});
