#!/usr/bin/env node

/**
 * Bookmark search parity gate: site hybrid search vs. upstream Karakeep search.
 *
 * IMPORTANT: This script MUST run under Node.js (not bun). Bun's TLS
 * implementation fails SSL negotiation with PostgreSQL. See CLAUDE.md [RT1].
 *
 * For each query in the fixed query set below the script calls the upstream
 * Karakeep search API and the site's own search API, then measures how much of
 * Karakeep's answer the site reproduces.
 *
 * Scope rules that make the comparison apples-to-apples:
 *   - Karakeep holds bookmarks outside the mirrored list, so its hits are
 *     restricted to ids that exist in the site's `bookmarks` table. Membership
 *     comes from one `select id from bookmarks` — the same table the site's
 *     search reads, so it is authoritative and needs no pagination (the site's
 *     /api/bookmarks route would need paging and still projects this table).
 *   - A single-scope /api/search/all request returns up to MAX_TOTAL_RESULTS
 *     = 50 bookmarks (src/app/api/search/all/route.ts). Both engines pad broad
 *     queries with semantic neighbours out to their own page size, so the
 *     reference set is Karakeep's top KARAKEEP_REFERENCE_DEPTH in-scope hits:
 *     the site's 50 slots must contain upstream's best answers. Scoring the
 *     full 50-deep upstream tail would measure page sizes, not accuracy.
 *
 * Gate (all three must hold, else exit code 1):
 *   - mean inclusion >= 0.90
 *   - no single query below 0.50
 *   - site_count >= reference_count for every query
 *
 * Usage:
 *   set -a; source .env; set +a
 *   node scripts/compare-bookmark-search.node.mjs
 *
 * Env:
 *   BOOKMARKS_API_URL, BOOKMARK_BEARER_TOKEN, DATABASE_URL  (required; read by
 *   src/lib/constants.ts and src/lib/db/connection.ts)
 *   SITE_SEARCH_BASE   site origin, default http://localhost:3000
 *
 * Flags:
 *   --verbose   print the query rationale list and every missing id/title
 */

import { z } from "zod/v4";
import { withDatabase } from "./lib/with-database.node.mjs";

const karakeepSearchSchema = z.object({ bookmarks: z.array(z.unknown()) });
const siteSearchSchema = z.object({ results: z.array(z.unknown()) });
const hitIdentitySchema = z.object({ id: z.unknown().optional() });
const bookmarkSchema = hitIdentitySchema.extend({
  title: z.unknown().optional(),
  content: z.unknown().optional(),
});
const bookmarkContentSchema = z.object({
  title: z.unknown().optional(),
  url: z.unknown().optional(),
});

/** Karakeep page size per query. */
const KARAKEEP_LIMIT = 50;

/** Bookmark results a single-scope site request can return (MAX_TOTAL_RESULTS). */
const SITE_RESULT_BUDGET = 50;

/** Upstream hits the site's SITE_RESULT_BUDGET slots must contain. */
const KARAKEEP_REFERENCE_DEPTH = 10;

/** Site search API allows 30 requests/min/IP; stay under it. */
const SITE_REQUEST_DELAY_MS = 2_200;

const REQUEST_TIMEOUT_MS = 30_000;

/** Mean inclusion of upstream's reference hits, semantic-only ones included. */
const MEAN_INCLUSION_FLOOR = 0.9;
/**
 * Per-query floor over the reference hits whose title, description, or tag
 * names match the query (the curated, high-weight fields). Upstream hits that
 * match only in page text, or only in Karakeep's embedding space, still count
 * toward the mean but cannot fail a single query on their own: "descript"
 * stems to the same token as "description", so upstream's top 10 is mostly
 * pages whose body says "description", which no ranking should reproduce.
 */
const PER_QUERY_LEXICAL_INCLUSION_FLOOR = 0.5;

/**
 * Fixed query set, every entry derived from a real Karakeep bookmark title or
 * tag so each query has known-relevant upstream results.
 */
const QUERIES = [
  { q: "pgmustard", why: "product name inside a bookmark title, near-unique upstream" },
  { q: "ripwire", why: "repo name (redhat-et/ripwire), single upstream hit" },
  { q: "weknora", why: "repo name (Tencent/WeKnora), single upstream hit" },
  { q: "nitter", why: "project name (zedeus/nitter), distinctive token" },
  { q: "libgdx", why: "framework name, title-only token with no description support" },
  { q: "exoharness", why: "project name spanning several bookmarks" },
  { q: "descript", why: "product name that upstream expands into a long fuzzy tail" },
  { q: "next.js", why: "punctuation inside a token; must stay one term, not two" },
  { q: "trigram grep", why: "two-word phrase describing microsoft/tgrep" },
  { q: "cuda rust gpu kernels", why: "multi-word phrase from an NVIDIA blog title" },
  { q: "safari mcp server", why: "multi-word phrase matching two bookmarks" },
  { q: "postgres query plans", why: "multi-word phrase; title + summary evidence" },
  { q: "qwen3.8 flash next", why: "model name with a version number and punctuation" },
  { q: "screen recorder demo videos", why: "descriptive phrase, no exact title match" },
  { q: "spotify portal token usage", why: "long phrase matching one engineering-blog title" },
  { q: "anti-slop oxlint", why: "hyphenated repo name plus a tool name" },
  { q: "nvfp4", why: "quantization format token that appears only in titles" },
  { q: "dgx spark", why: "hardware name recurring across many bookmark titles" },
  { q: "speculative decoding", why: "Karakeep tag name (14 tagged bookmarks)" },
  { q: "model context protocol", why: "Karakeep tag name (16 tagged bookmarks)" },
  { q: "vector databases", why: "Karakeep tag name (15 tagged bookmarks)" },
  { q: "browser automation", why: "Karakeep tag name (21 tagged bookmarks)" },
  { q: "claude code", why: "Karakeep tag name (42 tagged bookmarks), broad query" },
  { q: "postgress", why: "near-misspelling of postgres; tests fuzzy recall" },
  { q: "annthropic", why: "near-misspelling of anthropic; tests fuzzy recall" },
];

/** @param {string} url @param {RequestInit} [init] @returns {Promise<unknown>} */
async function fetchJson(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    throw new Error(`${url.split("?")[0]} responded ${response.status} ${response.statusText}`);
  }
  return response.json();
}

/** Upstream hits in upstream rank order. @param {string} baseUrl @param {string} token @param {string} query */
async function searchKarakeep(baseUrl, token, query) {
  const url = `${baseUrl}/bookmarks/search?q=${encodeURIComponent(query)}&limit=${KARAKEEP_LIMIT}`;
  const payload = karakeepSearchSchema.safeParse(
    await fetchJson(url, { headers: { Authorization: `Bearer ${token}` } }),
  );
  if (!payload.success) {
    throw new TypeError(`Karakeep search returned no bookmarks array for "${query}"`);
  }
  return payload.data.bookmarks.map((hit) => {
    if (hit === null) throw new TypeError("Search returned a null hit.");
    const bookmark = bookmarkSchema.safeParse(hit).data;
    const content = bookmarkContentSchema.safeParse(bookmark?.content).data;
    return {
      id: bookmark?.id,
      title: bookmark?.title ?? content?.title ?? content?.url ?? "(untitled)",
    };
  });
}

/** Site hits in site rank order. @param {string} siteBase @param {string} query */
async function searchSite(siteBase, query) {
  const url = `${siteBase}/api/search/all?q=${encodeURIComponent(query)}&scope=bookmarks`;
  const payload = siteSearchSchema.safeParse(await fetchJson(url));
  if (!payload.success) {
    throw new TypeError(`Site search returned no results array for "${query}"`);
  }
  return payload.data.results.map((hit) => {
    if (hit === null) throw new TypeError("Search returned a null hit.");
    return hitIdentitySchema.safeParse(hit).data?.id;
  });
}

/** @param {unknown} title @returns {title is string | readonly unknown[]} */
function isSliceableTitle(title) {
  return typeof title === "string" || Array.isArray(title);
}

/** @param {(string | number)[]} cells @param {number[]} widths */
function formatRow(cells, widths) {
  return cells.map((cell, index) => String(cell).padEnd(widths[index] ?? 0)).join("  ");
}

async function main() {
  const verbose = process.argv.includes("--verbose");
  const { BOOKMARKS_API_CONFIG } = await import("../src/lib/constants.ts");
  const karakeepBase = BOOKMARKS_API_CONFIG.API_URL;
  const karakeepToken = BOOKMARKS_API_CONFIG.BEARER_TOKEN;
  if (!karakeepBase) throw new Error("BOOKMARKS_API_URL is required.");
  if (!karakeepToken) throw new Error("BOOKMARK_BEARER_TOKEN is required.");
  const siteBase = (process.env.SITE_SEARCH_BASE?.trim() || "http://localhost:3000").replace(
    /\/?$/,
    "",
  );

  const { db } = await import("../src/lib/db/connection.ts");
  const { sql } = await import("drizzle-orm");
  const bookmarkRows = await db.execute(sql`select id from bookmarks`);
  const siteBookmarkIds = new Set(bookmarkRows.map((row) => row.id));

  console.log("=== Bookmark search parity gate ===");
  console.log(`  Site:            ${siteBase}/api/search/all?scope=bookmarks`);
  console.log(`  Site bookmarks:  ${siteBookmarkIds.size}`);
  console.log(
    `  Karakeep limit:  ${KARAKEEP_LIMIT} (reference = top ${KARAKEEP_REFERENCE_DEPTH} in scope)`,
  );
  console.log(`  Site budget:     ${SITE_RESULT_BUDGET} bookmark results per query`);
  console.log(`  Queries:         ${QUERIES.length}`);
  console.log();

  if (verbose) {
    for (const { q, why } of QUERIES) console.log(`  ${q.padEnd(30)} ${why}`);
    console.log();
  }

  const rows = [];
  /** @type {Set<unknown>} */
  const upstreamOnlyIds = new Set();

  for (const [index, { q }] of QUERIES.entries()) {
    const karakeepHits = await searchKarakeep(karakeepBase, karakeepToken, q);
    const inScope = karakeepHits.filter((hit) => siteBookmarkIds.has(hit.id));
    for (const hit of karakeepHits) {
      if (!siteBookmarkIds.has(hit.id)) upstreamOnlyIds.add(hit.id);
    }

    const reference = inScope.slice(0, KARAKEEP_REFERENCE_DEPTH);
    // drizzle's sql template expands an array parameter to a parenthesized list.
    const lexicalRows =
      reference.length === 0
        ? []
        : await db.execute(sql`select id from bookmarks
            where id in ${reference.map((hit) => hit.id)}
              and to_tsvector('english',
                    coalesce(title, '') || ' ' || coalesce(description, '') || ' '
                    || jsonb_path_query_array(tags, '$[*].name')::text)
                  @@ websearch_to_tsquery('english', ${q})`);
    const lexicalIds = new Set(lexicalRows.map((row) => row.id));
    const siteIds = await searchSite(siteBase, q);
    const siteIdSet = new Set(siteIds);
    const missing = reference.filter((hit) => !siteIdSet.has(hit.id));
    const inclusion =
      reference.length === 0 ? 1 : (reference.length - missing.length) / reference.length;
    const lexicalReference = reference.filter((hit) => lexicalIds.has(hit.id));
    const lexicalMissing = missing.filter((hit) => lexicalIds.has(hit.id));
    const lexicalInclusion =
      lexicalReference.length === 0
        ? 1
        : (lexicalReference.length - lexicalMissing.length) / lexicalReference.length;

    rows.push({
      query: q,
      karakeepCount: karakeepHits.length,
      inScopeCount: inScope.length,
      referenceCount: reference.length,
      siteCount: siteIds.length,
      inclusion,
      lexicalInclusion,
      lexicalCount: lexicalReference.length,
      missing: missing.map((hit) => ({ ...hit, lexical: lexicalIds.has(hit.id) })),
    });

    if (index < QUERIES.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, SITE_REQUEST_DELAY_MS));
    }
  }

  const widths = [30, 9, 8, 6, 5, 10, 8];
  console.log(
    formatRow(["query", "karakeep", "inScope", "ref", "site", "inclusion", "strong"], widths),
  );
  console.log("-".repeat(widths.reduce((sum, w) => sum + w + 2, 0)));
  for (const row of rows) {
    console.log(
      formatRow(
        [
          row.query,
          row.karakeepCount,
          row.inScopeCount,
          row.referenceCount,
          row.siteCount,
          row.inclusion.toFixed(3),
          `${row.lexicalInclusion.toFixed(2)}/${row.lexicalCount}`,
        ],
        widths,
      ),
    );
  }
  console.log();

  const withMisses = rows.filter((row) => row.missing.length > 0);
  if (withMisses.length > 0) {
    console.log("Missing from site results (present upstream and in the site DB):");
    for (const row of withMisses) {
      const shown = verbose ? row.missing : row.missing.slice(0, 3);
      console.log(`  ${row.query} (${row.missing.length} missing)`);
      for (const hit of shown) {
        if (!isSliceableTitle(hit.title)) {
          throw new TypeError("Expected a sliceable Karakeep bookmark title.");
        }
        console.log(`    ${String(hit.id)}  ${String(hit.title.slice(0, 80))}`);
      }
      if (shown.length < row.missing.length) {
        console.log(`    ... ${row.missing.length - shown.length} more (--verbose to list)`);
      }
    }
    console.log();
  }

  const meanInclusion = rows.reduce((sum, row) => sum + row.inclusion, 0) / rows.length;
  const firstRow = rows[0];
  if (!firstRow) throw new TypeError("The search comparison produced no rows.");
  const worst = rows.reduce(
    (min, row) => (row.lexicalInclusion < min.lexicalInclusion ? row : min),
    firstRow,
  );
  const shortfalls = rows.filter((row) => row.siteCount < row.referenceCount);

  console.log(
    `Karakeep-only bookmarks seen (not in the site DB, out of scope): ${upstreamOnlyIds.size}`,
  );
  console.log(`Mean inclusion:   ${meanInclusion.toFixed(3)} (floor ${MEAN_INCLUSION_FLOOR})`);
  console.log(
    `Worst strong:     ${worst.query} @ ${worst.lexicalInclusion.toFixed(3)} of ${worst.lexicalCount} title/description/tag hits (floor ${PER_QUERY_LEXICAL_INCLUSION_FLOOR}; raw inclusion ${worst.inclusion.toFixed(3)})`,
  );
  console.log(
    `Count shortfalls: ${shortfalls.length}${shortfalls.length ? ` (${shortfalls.map((r) => r.query).join(", ")})` : ""}`,
  );

  const passed =
    meanInclusion >= MEAN_INCLUSION_FLOOR &&
    worst.lexicalInclusion >= PER_QUERY_LEXICAL_INCLUSION_FLOOR &&
    shortfalls.length === 0;

  console.log();
  console.log(passed ? "VERDICT: PASS" : "VERDICT: FAIL");
  if (!passed) process.exitCode = 1;
}

withDatabase(main).catch(
  /** @param {unknown} error */ (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
