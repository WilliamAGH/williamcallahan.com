import MiniSearch from "minisearch";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_RECIPROCAL_RANK_SCORE } from "@/lib/db/queries/hybrid-search-config";
import { BOOKS_INDEX_CONFIG } from "@/lib/search/config";
import type { SerializedIndex } from "@/types/schemas/search";

const { readArtifact } = vi.hoisted(() => ({
  readArtifact: vi.fn<() => Promise<[SerializedIndex][]>>(),
}));
const hybridFailure = new Error("Book search query failed");

vi.mock("postgres", () => ({
  default: () => ({
    options: { parsers: {}, serializers: {} },
    unsafe: (query: string) =>
      query.includes('"search_index_artifacts"')
        ? { values: readArtifact }
        : Promise.reject(hybridFailure),
  }),
}));

beforeAll(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function usePersistedBookIndex(includeStoredFields: boolean): void {
  const index = new MiniSearch(BOOKS_INDEX_CONFIG);
  index.add({ id: "li_nodepatterns", title: "Node.js Patterns", authors: ["Mario Casciaro"] });
  const serialized = index.toJSON();
  if (!includeStoredFields) serialized.storedFields = {};
  readArtifact.mockResolvedValueOnce([
    [
      {
        index: JSON.stringify(serialized),
        metadata: { itemCount: 1, buildTime: "2026-12-31T12:00:00Z", version: "1.0" },
      },
    ],
  ]);
  vi.stubEnv("USE_S3_SEARCH_INDEXES", "true");
}

describe("Persisted book search fallback", () => {
  it("returns the book ID and URL when the matched document has no stored fields", async () => {
    usePersistedBookIndex(false);
    const { searchBooks } = await import("@/lib/search/searchers/dynamic-searchers");

    await expect(searchBooks("Node.js", {})).resolves.toStrictEqual([
      {
        id: "li_nodepatterns",
        type: "book",
        title: undefined,
        description: undefined,
        url: "/books/li_nodepatterns",
        score: MAX_RECIPROCAL_RANK_SCORE,
      },
    ]);
  });

  it("still rejects a matched document whose stored authors are text", async () => {
    usePersistedBookIndex(true);
    const { searchBooks } = await import("@/lib/search/searchers/dynamic-searchers");

    await expect(searchBooks("Node.js", {})).rejects.toThrow(
      "The book index stored authors as text",
    );
  });
});
