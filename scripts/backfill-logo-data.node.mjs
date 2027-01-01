#!/usr/bin/env node

/**
 * Backfill logo_data for bookmarks in PostgreSQL.
 *
 * IMPORTANT: This script MUST run under Node.js (not bun). Bun's TLS
 * implementation fails SSL negotiation with PostgreSQL. See AGENTS.md [RT1].
 *
 * Reads the logo manifest from PostgreSQL and maps each bookmark's domain
 * to its logo CDN URL, writing {url, alt} to the logo_data JSONB column.
 *
 * Usage:
 *   set -a; source .env; set +a
 *   DEPLOYMENT_ENV=production NODE_ENV=production node scripts/backfill-logo-data.node.mjs
 *
 * Flags:
 *   --dry-run       Print what would be updated without writing
 *   --force         Overwrite existing logo_data (default: skip non-null)
 *   --ids id1,id2   Only backfill specific bookmark IDs
 */

import postgres from "postgres";
import { z } from "zod/v4";

// Postgres.js already decoded the JSONB value; keep its keys and identity intact.
/** @type {z.ZodType<{ cdnUrl: import("postgres").JSONValue }>} */
const logoEntrySchema = z.custom(
  (entry) => entry !== null && typeof entry === "object" && "cdnUrl" in entry,
);
/** @type {z.ZodType<Record<string, import("postgres").JSONValue>>} */
const logoManifestPayloadSchema = z.custom(
  (manifest) => manifest !== null && typeof manifest === "object" && !Array.isArray(manifest),
);

const PRODUCTION_ENVIRONMENT = "production";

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

/** @param {string} flag */
function hasFlag(flag) {
  return process.argv.slice(2).includes(flag);
}
/** @param {string} flag */
function readFlagValue(flag) {
  const args = process.argv.slice(2);
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
}

/** @param {import("postgres").Sql} sql */
async function fetchLogoManifest(sql) {
  /** @type {{ payload: import("postgres").JSONValue }[]} */
  const rows = await sql`
    SELECT payload
    FROM image_manifests
    WHERE manifest_type = 'logos'
    LIMIT 1
  `;

  const manifest = logoManifestPayloadSchema.safeParse(rows[0]?.payload).data;
  if (!manifest) {
    throw new Error("image_manifests.logos payload is missing or invalid");
  }

  const domainCount = Object.keys(manifest).length;
  console.log(`[db] Logo manifest loaded from PostgreSQL: ${domainCount} domains`);
  return manifest;
}

async function main() {
  const DRY_RUN = hasFlag("--dry-run");
  const FORCE = hasFlag("--force");
  const idsRaw = readFlagValue("--ids");
  const TARGET_IDS = idsRaw
    ? idsRaw
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    : null;

  if (!DRY_RUN) {
    assertDatabaseWriteAllowed("backfill-logo-data");
  }

  const databaseUrl = readRequiredEnv("DATABASE_URL");
  const sql = postgres(databaseUrl, { ssl: "require", max: 1, connect_timeout: 10 });

  console.log("=== Backfill logo_data ===");
  console.log(`  Mode:    ${DRY_RUN ? "DRY RUN" : "LIVE WRITE"}`);
  console.log(`  Force:   ${FORCE ? "yes (overwrite existing)" : "no (skip non-null)"}`);
  console.log(`  Targets: ${TARGET_IDS ? TARGET_IDS.join(", ") : "all bookmarks"}`);
  console.log();

  try {
    const manifest = await fetchLogoManifest(sql);

    // The legacy array binder sent comma-separated text, not a PostgreSQL array literal.
    /** @type {{ id: string, domain: string | null, logo_data: import("postgres").JSONValue }[]} */
    let rows;
    if (TARGET_IDS) {
      rows = await sql`
        SELECT id, domain, logo_data
        FROM bookmarks
        WHERE id = ANY(${TARGET_IDS.join(",")})
        ORDER BY id ASC
      `;
    } else if (FORCE) {
      rows = await sql`
        SELECT id, domain, logo_data
        FROM bookmarks
        ORDER BY id ASC
      `;
    } else {
      rows = await sql`
        SELECT id, domain, logo_data
        FROM bookmarks
        WHERE logo_data IS NULL
        ORDER BY id ASC
      `;
    }

    console.log(`[db] ${rows.length} rows to process`);

    let updated = 0;
    let skippedNoDomain = 0;
    let skippedNoLogo = 0;
    let skippedUnchanged = 0;

    for (const row of rows) {
      if (!row.domain) {
        skippedNoDomain++;
        continue;
      }

      const logoEntry = logoEntrySchema.safeParse(manifest[row.domain]).data;
      if (!logoEntry?.cdnUrl) {
        skippedNoLogo++;
        continue;
      }

      const logoData = {
        url: logoEntry.cdnUrl,
        alt: `${row.domain} logo`,
      };

      // Skip if unchanged
      const savedLogo = row.logo_data;
      if (
        !FORCE &&
        savedLogo &&
        typeof savedLogo === "object" &&
        "url" in savedLogo &&
        savedLogo.url === logoData.url
      ) {
        skippedUnchanged++;
        continue;
      }

      if (DRY_RUN) {
        console.log(`[dry-run] ${row.id} (${row.domain}): ${logoData.url}`);
        updated++;
        continue;
      }

      await sql`
        UPDATE bookmarks
        SET logo_data = ${sql.json(logoData)}
        WHERE id = ${row.id}
      `;
      updated++;
    }

    console.log();
    console.log("=== Results ===");
    console.log(`  ${DRY_RUN ? "Would update" : "Updated"}:       ${updated}`);
    console.log(`  Skipped (no domain):     ${skippedNoDomain}`);
    console.log(`  Skipped (no logo):       ${skippedNoLogo}`);
    console.log(`  Skipped (unchanged):     ${skippedUnchanged}`);
    console.log(`  Total processed:         ${rows.length}`);

    if (!DRY_RUN && updated > 0) {
      /** @type {[{ with_logo: string, total: string }]} */
      const stats = await sql`
        SELECT
          count(*) FILTER (WHERE logo_data IS NOT NULL) as with_logo,
          count(*) as total
        FROM bookmarks
      `;
      const s = stats[0];
      const percentPopulated =
        Number(s.total) > 0 ? ((Number(s.with_logo) / Number(s.total)) * 100).toFixed(1) : "0.0";
      console.log();
      console.log("=== Post-backfill state ===");
      console.log(`  logo_data: ${s.with_logo}/${s.total} populated (${percentPopulated}%)`);
    }
  } finally {
    await sql.end();
  }
}

main().catch((/** @type {unknown} */ error) => {
  console.error("[FATAL]", error);
  process.exit(1);
});
