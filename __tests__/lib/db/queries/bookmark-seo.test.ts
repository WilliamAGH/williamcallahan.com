/**
 * listGraduatedBookmarkSitemapEntries: the rows PostgreSQL returns pass through the same policy the
 * page uses, so the sitemap never lists a page that serves noindex. The SQL itself needs a database
 * and is not exercised here.
 *
 * @module __tests__/lib/db/queries/bookmark-seo
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SQL } from "drizzle-orm";
import type { GraduatedBookmarkCandidate } from "@/types/schemas/bookmark-seo";

const { mockExecute } = vi.hoisted(() => ({
  mockExecute: vi.fn<(query: SQL) => Promise<GraduatedBookmarkCandidate[]>>(),
}));
vi.mock("@/lib/db/connection", () => ({ db: { execute: mockExecute } }));

import { listGraduatedBookmarkSitemapEntries } from "@/lib/db/queries/bookmark-seo";

const SAVED = "2025-08-19T00:00:00.000Z";
const ANALYZED = "2026-09-15T19:52:39.067Z";
const candidate = (
  slug: string,
  fields: Partial<GraduatedBookmarkCandidate>,
): GraduatedBookmarkCandidate => ({
  slug,
  url: `https://example.com/${slug}`,
  lastModified: SAVED,
  note: null,
  summary: null,
  description: "Publisher description.",
  analysisGeneratedAt: null,
  ...fields,
});

describe("listGraduatedBookmarkSitemapEntries", () => {
  beforeEach(() => mockExecute.mockReset());

  it("lists analyzed or annotated bookmarks and dates each by its newest content", async () => {
    mockExecute.mockResolvedValueOnce([
      candidate("analyzed", { analysisGeneratedAt: ANALYZED }),
      candidate("edited-after-analysis", {
        analysisGeneratedAt: SAVED,
        lastModified: ANALYZED,
      }),
      candidate("annotated", {
        note: "We study this guide to compare agent workflows and verify changes before shipping reliable software.",
        summary: "Explains review checkpoints and repeatable checks for maintainers. ".repeat(3),
      }),
      candidate("short-note", { note: "Great tool" }),
      candidate("placeholder", { url: "about:blank", analysisGeneratedAt: ANALYZED }),
    ]);

    await expect(listGraduatedBookmarkSitemapEntries()).resolves.toEqual([
      { slug: "analyzed", lastModified: ANALYZED },
      { slug: "edited-after-analysis", lastModified: ANALYZED },
      { slug: "annotated", lastModified: SAVED },
    ]);
  });
});
