#!/usr/bin/env node
import "dotenv/config";
import OpenAiClient from "openai";
import postgres from "postgres";
import { z } from "zod/v4";
import {
  lockAliasWriters,
  normalizeAliasMappings,
  persistAliasPlan,
  repairAliasCycles,
  runAliasPlanWithDeferral,
  withTransientAiRetry,
} from "./lib/bookmark-tag-alias-plan.mjs";
import { BOOKMARK_TAG_ALIAS_CTE } from "../src/lib/db/bookmark-tag-aliases.mjs";
import { gatewayClientHostHeaders } from "../src/lib/ai/openai-compatible/gateway-client-host.mjs";

const DEFAULT_LIMIT = 1;
const DEFAULT_RELATED_LIMIT = 8;
const DEFAULT_TIMEOUT_MS = 60_000;
const BOOKMARK_SITE_ORIGIN = "https://williamcallahan.com";
const DEFAULT_MODEL = "muse-glimmer-1.5";
const AI_OUTPUT_SCHEMA = z.object({
  aliasMappings: z
    .array(z.object({ alias: z.string().min(1), canonical: z.string().min(1) }))
    .max(80),
});

function parseArgs(args) {
  let bookmarkId = null;
  let limit = DEFAULT_LIMIT;
  let relatedLimit = DEFAULT_RELATED_LIMIT;
  let repairCycleSlugs = null;
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (!value) continue;
    if (value.startsWith("--repair-cycles=")) {
      repairCycleSlugs = value
        .slice("--repair-cycles=".length)
        .split(",")
        .map(slugifyTag)
        .filter(Boolean);
      if (repairCycleSlugs.length === 0)
        throw new Error("--repair-cycles requires one canonical tag slug per selected cycle.");
      continue;
    }
    if (value === "--repair-cycles")
      throw new Error(
        "Use --repair-cycles=canonical-slug[,canonical-slug...] to bound the repair.",
      );
    if (value === "--bookmark-id" && args[i + 1]) {
      bookmarkId = args[i + 1];
      i += 1;
      continue;
    }
    if (value.startsWith("--bookmark-id=")) {
      bookmarkId = value.slice(14);
      continue;
    }
    if (value === "--limit" && args[i + 1]) {
      limit = Number.parseInt(args[i + 1], 10) || DEFAULT_LIMIT;
      i += 1;
      continue;
    }
    if (value.startsWith("--limit=")) {
      limit = Number.parseInt(value.slice(8), 10) || DEFAULT_LIMIT;
      continue;
    }
    if (value === "--related-limit" && args[i + 1]) {
      relatedLimit = Number.parseInt(args[i + 1], 10) || DEFAULT_RELATED_LIMIT;
      i += 1;
      continue;
    }
    if (value.startsWith("--related-limit="))
      relatedLimit = Number.parseInt(value.slice(16), 10) || DEFAULT_RELATED_LIMIT;
  }
  return {
    bookmarkId,
    limit,
    relatedLimit,
    retrofit: args.includes("--retrofit"),
    repairCycleSlugs,
    dryRun: args.includes("--dry-run") || (repairCycleSlugs !== null && !args.includes("--apply")),
  };
}

function assertWriteAllowed(dryRun) {
  if (dryRun) return;
  const env = (process.env.DEPLOYMENT_ENV ?? process.env.NODE_ENV ?? "unknown")
    .trim()
    .toLowerCase();
  if (env !== "production")
    throw new Error(`Writes blocked: DEPLOYMENT_ENV/NODE_ENV resolved to "${env}".`);
}

function buildOpenAiBaseUrl(raw) {
  const parsed = new URL(raw);
  parsed.hash = "";
  parsed.search = "";
  const path = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = path.endsWith("/v1") ? path : `${path}/v1`;
  return parsed.toString();
}

function resolveModelConfig() {
  const apiKey =
    process.env.AI_BOOKMARK_ANALYSIS_OPENAI_API_KEY?.trim() ||
    process.env.AI_DEFAULT_OPENAI_API_KEY?.trim();
  if (!apiKey)
    throw new Error(
      "Missing AI API key (AI_BOOKMARK_ANALYSIS_OPENAI_API_KEY or AI_DEFAULT_OPENAI_API_KEY).",
    );
  const baseUrl =
    process.env.AI_BOOKMARK_ANALYSIS_OPENAI_BASE_URL?.trim() ||
    process.env.AI_DEFAULT_OPENAI_BASE_URL?.trim();
  if (!baseUrl)
    throw new Error(
      "Set AI_BOOKMARK_ANALYSIS_OPENAI_BASE_URL or AI_DEFAULT_OPENAI_BASE_URL to ingest aliases.",
    );
  return { apiKey, baseUrl: buildOpenAiBaseUrl(baseUrl), model: DEFAULT_MODEL };
}

function slugifyTag(value) {
  if (!value) return "";

  let cleanTag = value
    .trim()
    .split("")
    .filter((char) => {
      const code = char.charCodeAt(0);
      return !(code <= 31 || (code >= 127 && code <= 159));
    })
    .join("")
    .replace(/\+\+/g, "-plus-plus")
    .replace(/\+/g, "-plus")
    .replace(/&/g, "-and-")
    .replace(/#/g, "-sharp")
    .replace(/@/g, "-at-");

  if (cleanTag.startsWith(".")) cleanTag = `dot${cleanTag.substring(1)}`;
  cleanTag = cleanTag.replace(/\.(?=[a-zA-Z])/g, "dot");

  return cleanTag
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/_/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function extractTagNames(rawTags) {
  if (!Array.isArray(rawTags)) return [];
  const tags = [];
  for (const rawTag of rawTags) {
    if (typeof rawTag === "string") {
      const trimmed = rawTag.trim();
      if (trimmed) tags.push(trimmed);
      continue;
    }
    if (typeof rawTag !== "object" || rawTag === null) continue;
    const maybeName = Reflect.get(rawTag, "name");
    if (typeof maybeName !== "string") continue;
    const trimmed = maybeName.trim();
    if (trimmed) tags.push(trimmed);
  }
  return [...new Set(tags)];
}

function parseStructuredJson(text) {
  const tryParse = (value) => {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };
  const direct = tryParse(text);
  if (direct) return direct;
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  return first < 0 || last <= first ? null : tryParse(text.slice(first, last + 1));
}

function formatBookmarkMetadataBlock(bookmark) {
  const name = bookmark.title?.trim() || "(untitled bookmark)";
  const sourceUrl = bookmark.url?.trim() || "(missing source URL)";
  const slugPart = bookmark.slug?.trim() || bookmark.id;
  return `    name: ${name}\n    url: ${sourceUrl}\n    slug: ${BOOKMARK_SITE_ORIGIN}/bookmarks/${slugPart}`;
}

async function readAliasMap(sqlClient, tagSlugs) {
  if (tagSlugs.length === 0) return new Map();
  const rows = await sqlClient`
    ${sqlClient.unsafe(BOOKMARK_TAG_ALIAS_CTE)}
    SELECT alias_link.source_tag_slug, alias_link.target_tag_slug, canonical.tag_name AS canonical_name
    FROM canonical_tag_aliases AS alias_link
    INNER JOIN bookmarks_tags AS canonical ON canonical.tag_slug = alias_link.target_tag_slug
    WHERE alias_link.source_tag_slug = ANY(${sqlClient.array(tagSlugs)})
  `;
  const aliasBySlug = new Map();
  for (const row of rows)
    aliasBySlug.set(row.source_tag_slug, {
      canonicalSlug: row.target_tag_slug,
      canonicalName: row.canonical_name,
    });
  return aliasBySlug;
}

async function selectCandidateIds(sqlClient, options) {
  if (options.bookmarkId) return [options.bookmarkId];
  if (options.retrofit) {
    const rows = await sqlClient`
      SELECT b.id
      FROM bookmarks AS b
      INNER JOIN bookmark_tag_links AS l ON l.bookmark_id = b.id
      LEFT JOIN bookmarks_tags AS t ON t.tag_slug = l.tag_slug
      WHERE t.tag_slug IS NULL
      GROUP BY b.id
      ORDER BY MAX(b.source_updated_at) DESC NULLS LAST, MAX(b.date_bookmarked) DESC
      LIMIT ${options.limit}
    `;
    return rows.map((row) => row.id);
  }
  const rows = await sqlClient`
    SELECT id FROM bookmarks
    ORDER BY source_updated_at DESC NULLS LAST, date_bookmarked DESC
    LIMIT ${options.limit}
  `;
  return rows.map((row) => row.id);
}

async function selectRelatedIds(sqlClient, bookmarkId, limit) {
  const rows = await sqlClient`
    SELECT e2.entity_id
    FROM embeddings e1, embeddings e2
    WHERE e1.domain = 'bookmark' AND e1.entity_id = ${bookmarkId}
      AND e1.qwen_4b_fp16_embedding IS NOT NULL
      AND e2.domain = 'bookmark' AND e2.entity_id <> e1.entity_id
      AND e2.qwen_4b_fp16_embedding IS NOT NULL
    ORDER BY e2.qwen_4b_fp16_embedding <=> e1.qwen_4b_fp16_embedding
    LIMIT ${limit}
  `;
  return rows.map((row) => row.entity_id);
}

async function selectBookmarksByIds(sqlClient, bookmarkIds) {
  if (bookmarkIds.length === 0) return [];
  const rows = await sqlClient`
    SELECT id, slug, title, url, description, summary, note, tags, domain
    FROM bookmarks
    WHERE id = ANY(${sqlClient.array(bookmarkIds)})
  `;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return bookmarkIds.map((id) => byId.get(id)).filter(Boolean);
}

async function requestAliasPlan(client, modelConfig, seedBookmarkId, bookmarks, aliasBySlug) {
  const context = bookmarks.map((bookmark) => {
    const tags = extractTagNames(bookmark.tags);
    const existingAliases = tags
      .map((tag) => {
        const existing = aliasBySlug.get(slugifyTag(tag));
        return existing
          ? { alias: tag, canonical: existing.canonicalName, canonicalSlug: existing.canonicalSlug }
          : null;
      })
      .filter(Boolean);
    return {
      bookmarkId: bookmark.id,
      title: bookmark.title,
      url: bookmark.url,
      tags,
      ...(existingAliases.length > 0 ? { existingAliases } : {}),
    };
  });

  const completion = await withTransientAiRetry(
    () =>
      client.chat.completions.create({
        model: modelConfig.model,
        temperature: 0.1,
        reasoning_effort: "low",
        response_format: { type: "text" },
        messages: [
          {
            role: "system",
            content:
              'You standardize bookmark tags. Return compact JSON only: {"aliasMappings":[{"alias":"string","canonical":"string"}]}.\n1) Propose alias -> canonical tag mappings only between exact tags or existing canonical targets shown in the context. Do not invent tags.\n2) Output alias mappings only when alias and canonical are truly equivalent. Related tags are not aliases. Keep distinct resources within the same product or ecosystem separate. Neither broaden nor narrow an existing term, and do not change an existing alias mapping.',
          },
          {
            role: "user",
            content: `Seed bookmark ID: ${seedBookmarkId}\nContext JSON:\n${JSON.stringify(context)}`,
          },
        ],
      }),
    { label: seedBookmarkId },
  );

  const choice = completion.choices[0];
  if (choice?.finish_reason === "length") {
    throw new Error("LLM tag alias response truncated at token limit (finish_reason=length).");
  }
  const content = choice?.message?.content?.trim();
  if (!content) throw new Error("LLM returned empty tag alias response.");
  const rawJson = parseStructuredJson(content);
  if (!rawJson) throw new Error("LLM response did not contain parseable JSON.");
  const parsedPlan = AI_OUTPUT_SCHEMA.parse(rawJson);

  const mappings = [];
  for (const mapping of parsedPlan.aliasMappings) {
    const alias = mapping.alias.trim();
    const canonical = mapping.canonical.trim();
    const aliasSlug = slugifyTag(alias);
    const canonicalSlug = slugifyTag(canonical);
    if (!aliasSlug || !canonicalSlug || aliasSlug === canonicalSlug) continue;
    mappings.push({ alias, canonical, aliasSlug, canonicalSlug });
  }
  return mappings;
}

function buildCanonicalizedTags(tags, aliasMappingsBySlug) {
  return extractTagNames(tags).map((tagName) => {
    const mapping = aliasMappingsBySlug.get(slugifyTag(tagName));
    return mapping ? mapping.canonical : tagName;
  });
}

async function applyPlan(
  sqlClient,
  seedBookmarkId,
  bookmarks,
  contextIds,
  aliasMappings,
  aliasBySlug,
  options,
) {
  return sqlClient.begin(
    options.dryRun ? "isolation level repeatable read read only" : "",
    async (tx) => {
      if (!options.dryRun) await lockAliasWriters(tx);
      const currentBookmarks = await selectBookmarksByIds(tx, contextIds);
      const tagMembership = (rows) =>
        JSON.stringify(
          rows.map((bookmark) => [
            bookmark.id,
            extractTagNames(bookmark.tags).toSorted((a, b) => a.localeCompare(b)),
          ]),
        );
      if (tagMembership(bookmarks) !== tagMembership(currentBookmarks)) {
        console.warn(
          `[WARN] [BookmarkTagIngestion] Deferred ${seedBookmarkId}: bookmark tags changed during planning.`,
        );
        return false;
      }
      const tagUniverse = new Map();
      const allowedTags = new Map();
      for (const bookmark of bookmarks) {
        for (const tagName of extractTagNames(bookmark.tags)) {
          const slug = slugifyTag(tagName);
          if (!slug) continue;
          if (!tagUniverse.has(slug)) tagUniverse.set(slug, tagName);
          if (!allowedTags.has(slug)) allowedTags.set(slug, new Set());
          allowedTags.get(slug).add(tagName);
        }
      }
      for (const existing of aliasBySlug.values()) {
        if (!allowedTags.has(existing.canonicalSlug))
          allowedTags.set(existing.canonicalSlug, new Set());
        allowedTags.get(existing.canonicalSlug).add(existing.canonicalSlug);
        if (slugifyTag(existing.canonicalName) === existing.canonicalSlug)
          allowedTags.get(existing.canonicalSlug).add(existing.canonicalName);
      }
      const normalizedMappings = await normalizeAliasMappings(tx, aliasMappings, allowedTags);
      for (const mapping of normalizedMappings) {
        if (!tagUniverse.has(mapping.canonicalSlug))
          tagUniverse.set(mapping.canonicalSlug, mapping.canonical);
        if (!tagUniverse.has(mapping.aliasSlug)) tagUniverse.set(mapping.aliasSlug, mapping.alias);
      }

      if (options.dryRun) {
        const proposedAliases = new Map(
          normalizedMappings.map((mapping) => [mapping.aliasSlug, mapping]),
        );
        console.log(`[BookmarkTagIngestion] ${seedBookmarkId} dry-run preview:`);
        for (const bookmark of bookmarks) {
          const beforeTags = extractTagNames(bookmark.tags);
          const afterTags = buildCanonicalizedTags(bookmark.tags, proposedAliases);
          console.log(
            `  - ${bookmark.id}\n${formatBookmarkMetadataBlock(bookmark)}\n    before tags: ${beforeTags.join(", ") || "none"}\n    after tags:  ${afterTags.join(", ") || "none"}`,
          );
        }
        console.log(`  alias mappings: ${normalizedMappings.length}`);
        return true;
      }

      await persistAliasPlan(tx, {
        now: Date.now(),
        tagUniverse,
        normalizedMappings,
      });
      return true;
    },
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  assertWriteAllowed(options.dryRun);
  if (!process.env.DATABASE_URL?.trim())
    throw new Error("DATABASE_URL is required for bookmark tag ingestion/repair.");
  const sqlClient = postgres(process.env.DATABASE_URL, {
    ssl: "require",
    max: 1,
    idle_timeout: 5,
    connect_timeout: 10,
  });
  try {
    if (options.repairCycleSlugs) {
      await repairAliasCycles(sqlClient, options);
      return;
    }
    const modelConfig = resolveModelConfig();
    const aiClient = new OpenAiClient({
      apiKey: modelConfig.apiKey,
      baseURL: modelConfig.baseUrl,
      defaultHeaders: {
        "X-Tier": "batch",
        "X-User-ID": "williamcallahan.com:bookmarkTagAliases:batch",
        "X-LGW-Caller-Budget-Ms": String(DEFAULT_TIMEOUT_MS),
        ...gatewayClientHostHeaders(),
      },
      timeout: DEFAULT_TIMEOUT_MS,
      maxRetries: 0,
    });

    const candidateIds = await selectCandidateIds(sqlClient, options);
    if (candidateIds.length === 0) {
      console.log("[BookmarkTagIngestion] No candidate bookmarks found.");
      return;
    }

    for (const seedBookmarkId of candidateIds) {
      const relatedIds = await selectRelatedIds(sqlClient, seedBookmarkId, options.relatedLimit);
      const contextIds = [...new Set([seedBookmarkId, ...relatedIds])].slice(
        0,
        1 + options.relatedLimit,
      );
      const bookmarks = await selectBookmarksByIds(sqlClient, contextIds);
      if (bookmarks.length === 0) {
        console.log(`[BookmarkTagIngestion] Skipping ${seedBookmarkId}; no bookmark rows found.`);
        continue;
      }

      console.log(
        `[BookmarkTagIngestion] Processing ${seedBookmarkId} with ${contextIds.length - 1} related bookmarks.`,
      );
      console.log(`  - ${seedBookmarkId}\n${formatBookmarkMetadataBlock(bookmarks[0])}`);

      const tagSlugs = [
        ...new Set(bookmarks.flatMap((bookmark) => extractTagNames(bookmark.tags).map(slugifyTag))),
      ].filter(Boolean);
      const aliasBySlug = await readAliasMap(sqlClient, tagSlugs);
      const planResult = await runAliasPlanWithDeferral({
        dryRun: options.dryRun,
        seedBookmarkId,
        requestPlan: () =>
          requestAliasPlan(aiClient, modelConfig, seedBookmarkId, bookmarks, aliasBySlug),
      });
      if (planResult.deferred) continue;
      const aliasMappings = planResult.aliasMappings;
      const applied = await applyPlan(
        sqlClient,
        seedBookmarkId,
        bookmarks,
        contextIds,
        aliasMappings,
        aliasBySlug,
        options,
      );
      if (!applied) continue;

      console.log(
        `[BookmarkTagIngestion] ${seedBookmarkId} completed (dryRun=${options.dryRun}) proposedAliases=${aliasMappings.length}`,
      );
    }
  } finally {
    await sqlClient.end({ timeout: 5 });
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[BookmarkTagIngestion] Failed: ${message}`);
  if (error instanceof Error && error.stack) console.error(error.stack);
  process.exit(1);
});
