/**
 * Smoke tests for external Bookmarks API backend connectivity
 *
 * Validates real connection to the bookmarks API service:
 * - API authentication with bearer token
 * - Cursor-based pagination handling
 * - Response schema validation
 * - Minimum data availability checks
 *
 * Requires environment variables:
 * - BOOKMARKS_API_URL: Service URL (example: https://bookmarks.example.com)
 * - BOOKMARK_BEARER_TOKEN: API authentication token
 * - BOOKMARKS_LIST_ID: Target bookmark list identifier
 *
 * Skips automatically when credentials are not available (CI/local without secrets)
 *
 * @fileoverview External API connectivity smoke test for bookmarks backend
 */

import { BOOKMARKS_API_CONFIG } from "@/lib/constants";
import { bookmarksApiResponseSchema } from "@/types/schemas/bookmark";
import { z } from "zod/v4";

const bookmarkPageSchema = z.object({
  bookmarks: z.array(z.unknown()),
  nextCursor: bookmarksApiResponseSchema.shape.nextCursor.optional(),
});
const firstBookmarkSchema = z.object({ content: z.unknown() });

const {
  API_URL,
  BEARER_TOKEN: BOOKMARK_BEARER_TOKEN,
  LIST_ID: BOOKMARKS_LIST_ID,
} = BOOKMARKS_API_CONFIG;
const hasConfiguration = Boolean(API_URL && BOOKMARK_BEARER_TOKEN && BOOKMARKS_LIST_ID);

describe("Bookmarks API URL configuration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["https://bookmarks.example.com/", "https://bookmarks.example.com/api/v1/"])(
    "normalizes %s without switching hosts",
    (configuredUrl) => {
      vi.stubEnv("BOOKMARKS_API_URL", configuredUrl);
      expect(BOOKMARKS_API_CONFIG.API_URL).toBe("https://bookmarks.example.com/api/v1");
    },
  );

  it("has no upstream when BOOKMARKS_API_URL is unset", () => {
    vi.stubEnv("BOOKMARKS_API_URL", undefined);
    expect(BOOKMARKS_API_CONFIG.API_URL).toBeUndefined();
  });
});

/**
 * Smoke test suite for bookmarks API backend connectivity
 *
 * Tests real external API connection when credentials are available.
 * Automatically skipped in environments without API credentials.
 */
describe.skipIf(!hasConfiguration)("Bookmarks API Backend Connection", () => {
  const API_ENDPOINT = `${API_URL}/lists/${BOOKMARKS_LIST_ID}/bookmarks`;

  // Extended timeout for external API calls with pagination
  vi.setConfig({ testTimeout: 60000 });

  it("should connect and fetch all bookmarks via cursor pagination", async () => {
    const allBookmarks: unknown[] = [];
    let nextCursor: string | null = null;
    let page = 1;
    // The API maximum: smaller pages grow the request count with the collection until the test times out.
    const limit = 100;
    const expectedMinBookmarks = 25;

    // Fetch all pages using cursor-based pagination
    let hasMore = true;
    while (hasMore) {
      const url = nextCursor
        ? `${API_ENDPOINT}?limit=${limit}&cursor=${nextCursor}`
        : `${API_ENDPOINT}?limit=${limit}`;

      console.log(`[Smoke] Fetching page ${page}: ${url}`);

      const response = await fetch(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${BOOKMARK_BEARER_TOKEN}`,
        },
      });

      // Validate response status
      expect(response.status).toBe(200);

      // Validate content type
      const contentType = response.headers.get("content-type");
      expect(contentType).toEqual(expect.stringContaining("application/json"));

      // Parse and validate response structure
      const data = bookmarkPageSchema.parse(await response.json());
      expect(Array.isArray(data.bookmarks)).toBe(true);
      allBookmarks.push(...data.bookmarks);
      nextCursor = data.nextCursor || null;
      hasMore = Boolean(nextCursor);
      page++;
    }

    // Validate minimum data availability
    const bookmarkCount = allBookmarks.length;
    console.log(`[Smoke] Total bookmarks fetched: ${bookmarkCount}`);
    expect(bookmarkCount).toBeGreaterThanOrEqual(expectedMinBookmarks);

    // Validate first bookmark structure
    if (bookmarkCount > 0) {
      const first = allBookmarks[0];
      expect(first).toHaveProperty("id");
      expect(first).toHaveProperty("content");

      const { content } = firstBookmarkSchema.parse(first);
      if (content) {
        expect(content).toHaveProperty("url");
        expect(content).toHaveProperty("title");
      }
    }
  });

  it("should return 401 with invalid token", async () => {
    const response = await fetch(`${API_ENDPOINT}?limit=1`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: "Bearer invalid-token-12345",
      },
    });

    expect(response.status).toBe(401);
  });
});
