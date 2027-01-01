#!/usr/bin/env node

/**
 * Backfill scraped_content_text for all bookmarks in PostgreSQL.
 *
 * IMPORTANT: This script MUST run under Node.js (not bun). Bun's TLS
 * implementation fails SSL negotiation with PostgreSQL. See CLAUDE.md [RT1].
 *
 * Fetches every bookmark from the Karakeep API with includeContent=true,
 * normalizes the raw HTML to clean plain text, and UPDATEs each row.
 *
 * Usage:
 *   set -a; source .env; set +a
 *   DEPLOYMENT_ENV=production NODE_ENV=production node scripts/backfill-scraped-content.node.mjs
 *
 * Flags:
 *   --dry-run       Print what would be updated without writing
 *   --ids id1,id2   Only backfill specific bookmark IDs
 *   --force         Overwrite existing scraped_content_text (default: skip non-null)
 */

import postgres from "postgres";
import { z } from "zod/v4";

const bookmarkPageSchema = z.object({
  bookmarks: z.unknown().optional(),
  nextCursor: z.unknown().optional(),
});
const bookmarkHtmlSchema = z.object({
  id: z.unknown().optional(),
  content: z.object({ htmlContent: z.unknown().optional() }).nullish(),
});

const PRODUCTION_ENVIRONMENT = "production";

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

/** @param {string} name */
function readRequiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function resolveWriteEnvironment() {
  const deploymentEnv = process.env.DEPLOYMENT_ENV?.trim();
  if (deploymentEnv) {
    const normalized =
      deploymentEnv.toLowerCase() === "prod" ? PRODUCTION_ENVIRONMENT : deploymentEnv.toLowerCase();
    return { environment: normalized, source: "DEPLOYMENT_ENV" };
  }
  const nodeEnv = process.env.NODE_ENV?.trim();
  if (nodeEnv) {
    return { environment: nodeEnv.toLowerCase(), source: "NODE_ENV" };
  }
  return { environment: "unknown", source: "environment-default" };
}

/** @param {string} operation */
function assertDatabaseWriteAllowed(operation) {
  const { environment, source } = resolveWriteEnvironment();
  if (environment === PRODUCTION_ENVIRONMENT) return;
  throw new Error(
    `[db/write-guard] Blocked "${operation}" because ${source} resolved to "${environment}". ` +
      "Only production runtime may write to PostgreSQL.",
  );
}

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

/** @param {string} flag */
function hasFlag(flag) {
  return args.includes(flag);
}

/** @param {string} flag */
function readFlagValue(flag) {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

const DRY_RUN = hasFlag("--dry-run");
const FORCE = hasFlag("--force");
const IDS_RAW = readFlagValue("--ids");
const TARGET_IDS = IDS_RAW
  ? IDS_RAW.split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0)
  : null;

// ---------------------------------------------------------------------------
// HTML → plain text (standalone, no project imports)
// ---------------------------------------------------------------------------

/** @param {string} html */
function stripHtmlToPlainText(html) {
  if (typeof html !== "string" || html.trim().length === 0) return null;
  const text = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, " ")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 0 ? text : null;
}

// ---------------------------------------------------------------------------
// Karakeep API helpers
// ---------------------------------------------------------------------------

/** @param {string} apiUrl @param {string} listId @param {string} bearerToken */
async function fetchAllBookmarksFromApi(apiUrl, listId, bearerToken) {
  const baseUrl = `${apiUrl}/api/v1/lists/${listId}/bookmarks`;
  /** @type {unknown[]} */
  const allBookmarks = [];
  /** @type {unknown} */
  let cursor = null;
  let page = 0;

  do {
    page++;
    const url = cursor
      ? `${baseUrl}?cursor=${encodeURIComponent(String(cursor))}&includeContent=true`
      : `${baseUrl}?includeContent=true`;

    console.log(`[fetch] Page ${page}: ${url}`);
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${bearerToken}`,
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`API ${response.status}: ${body.slice(0, 200)}`);
    }

    /** @type {unknown} */
    const payload = await response.json();
    if (payload === null) throw new Error("Bookmark response is null");
    const data = bookmarkPageSchema.safeParse(payload).data;
    const bookmarks = data?.bookmarks ?? [];
    const length =
      typeof bookmarks === "string"
        ? bookmarks.length
        : typeof bookmarks === "object" && "length" in bookmarks
          ? bookmarks.length
          : undefined;
    console.log(`[fetch] Page ${page}: received ${length} bookmarks`);
    if (typeof bookmarks === "string") {
      allBookmarks.push(...Array.from(bookmarks));
    } else if (Array.isArray(bookmarks)) {
      /** @type {readonly unknown[]} */
      const pageBookmarks = bookmarks;
      allBookmarks.push(...pageBookmarks);
    } else {
      throw new TypeError("Bookmark response has no iterable bookmark list");
    }
    cursor = data?.nextCursor ?? null;
  } while (cursor);

  console.log(`[fetch] Total: ${allBookmarks.length} bookmarks across ${page} pages`);
  return allBookmarks;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!DRY_RUN) {
    assertDatabaseWriteAllowed("backfill-scraped-content");
  }

  const databaseUrl = readRequiredEnv("DATABASE_URL");
  const apiUrl = readRequiredEnv("BOOKMARKS_API_URL");
  const listId = readRequiredEnv("BOOKMARKS_LIST_ID");
  const bearerToken = readRequiredEnv("BOOKMARK_BEARER_TOKEN");

  console.log("=== Backfill scraped_content_text ===");
  console.log(`  Mode:    ${DRY_RUN ? "DRY RUN" : "LIVE WRITE"}`);
  console.log(`  Force:   ${FORCE ? "yes (overwrite existing)" : "no (skip non-null)"}`);
  console.log(`  Targets: ${TARGET_IDS ? TARGET_IDS.join(", ") : "all bookmarks"}`);
  console.log();

  // 1. Fetch all bookmarks from Karakeep API
  const apiBookmarks = await fetchAllBookmarksFromApi(apiUrl, listId, bearerToken);

  // 2. Build id → htmlContent map
  /** @type {Map<unknown, string>} */
  const htmlMap = new Map();
  for (const bookmark of apiBookmarks) {
    if (bookmark === null) throw new Error("Bookmark page contains a null bookmark");
    const parsed = bookmarkHtmlSchema.safeParse(bookmark);
    if (!parsed.success) continue;
    const { id, content } = parsed.data;
    const htmlContent = content?.htmlContent;
    if (typeof htmlContent === "string" && htmlContent.trim().length > 0) {
      htmlMap.set(id, htmlContent);
    }
  }
  console.log(
    `[normalize] ${htmlMap.size}/${apiBookmarks.length} bookmarks have htmlContent from API`,
  );

  // 3. Connect to PostgreSQL and read current state
  const sql = postgres(databaseUrl);
  try {
    // Preserve the legacy text sent for --ids; using a typed array would change it.
    const whereClause = TARGET_IDS
      ? sql`WHERE id = ANY(${TARGET_IDS.join(",")})`
      : FORCE
        ? sql``
        : sql`WHERE scraped_content_text IS NULL`;

    /** @type {{ id: string, scrapedContentText: string | null }[]} */
    const rows = await sql`
      SELECT id, scraped_content_text as "scrapedContentText"
      FROM bookmarks
      ${whereClause}
      ORDER BY id ASC
    `;

    console.log(`[db] ${rows.length} rows to process${FORCE ? " (force mode)" : " (null only)"}`);
    console.log();

    // 4. Process each row
    let updated = 0;
    let noHtml = 0;
    let unchanged = 0;

    for (const row of rows) {
      const rawHtml = htmlMap.get(row.id);
      if (!rawHtml) {
        noHtml++;
        continue;
      }

      const plainText = stripHtmlToPlainText(rawHtml);
      if (!plainText) {
        noHtml++;
        continue;
      }

      // Skip if already has the same content
      if (!FORCE && row.scrapedContentText === plainText) {
        unchanged++;
        continue;
      }

      if (DRY_RUN) {
        console.log(`[dry-run] Would update ${row.id}: ${plainText.length} chars`);
        updated++;
        continue;
      }

      await sql`
        UPDATE bookmarks
        SET scraped_content_text = ${plainText}
        WHERE id = ${row.id}
      `;
      updated++;
      console.log(`[update] ${row.id}: ${plainText.length} chars`);
    }

    // 5. Report
    console.log();
    console.log("=== Results ===");
    console.log(`  ${DRY_RUN ? "Would update" : "Updated"}:  ${updated}`);
    console.log(`  Skipped (no HTML):      ${noHtml}`);
    console.log(`  Skipped (unchanged):    ${unchanged}`);
    console.log(`  Total processed:        ${rows.length}`);
  } finally {
    await sql.end();
  }
}

main().catch((/** @type {unknown} */ error) => {
  console.error("[FATAL]", error);
  process.exit(1);
});
