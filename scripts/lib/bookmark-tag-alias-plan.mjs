import { APIConnectionTimeoutError } from "openai";
import { z } from "zod/v4";
import { BOOKMARK_TAG_ALIAS_CTE } from "../../src/lib/db/bookmark-tag-aliases.mjs";

const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR_MIN = 500;
// Loki labels a plain-text line by its earliest level word, and these lines say "error" in their
// prose; the leading [WARN] keeps a retried or deferred upstream stall out of the scheduler's
// error-level alert, while the terminal failure still logs through logger.error.
const WARN_LEVEL_PREFIX = "[WARN]";
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);
export const ALIAS_AI_RETRY_DEFAULTS = {
  maxRetries: 2,
  baseDelayMs: 1_000,
  maxDelayMs: 15_000,
  jitterFactor: 0.2,
};

const aliasEdgesSchema = z.array(
  z.object({ source_tag_slug: z.string(), target_tag_slug: z.string() }),
);
const tagNamesSchema = z.array(z.object({ tag_slug: z.string(), tag_name: z.string() }));
const cycleRepairSchema = z.array(
  z.object({
    source_tag_slug: z.string(),
    target_tag_slug: z.string(),
    cycle_slugs: z.array(z.string()),
    canonical_name: z.string(),
    canonical_status: z.string(),
    canonical_member_count: z.number().int().nonnegative(),
    canonical_created_at: z.string(),
  }),
);

// A shared namespace is not equivalence: repositories and projects are distinct GitHub tags.
function areSiblingLabels(left, right) {
  const separator = left.indexOf("-");
  return left !== right && separator > 0 && right.startsWith(left.slice(0, separator + 1));
}

/** Called after acquiring the taxonomy writer lock, or in a read-only preview transaction. */
export async function normalizeAliasMappings(tx, mappings, allowedTags) {
  if (mappings.length === 0) return [];
  const edges = aliasEdgesSchema.parse(
    await tx`
    SELECT source_tag_slug, target_tag_slug FROM bookmarks_tags_links WHERE link_type = 'alias'
  `,
  );
  const tags = tagNamesSchema.parse(await tx`SELECT tag_slug, tag_name FROM bookmarks_tags`);
  const targets = new Map(edges.map((edge) => [edge.source_tag_slug, edge.target_tag_slug]));
  const reservedTargets = new Set(targets.values());
  const names = new Map(tags.map((tag) => [tag.tag_slug, tag.tag_name]));
  const resolve = (source) => {
    const visited = new Set();
    let terminal = source;
    while (targets.has(terminal)) {
      if (visited.has(terminal))
        throw new Error(`Alias plan rejected: cycle reachable from ${source} at ${terminal}.`);
      visited.add(terminal);
      terminal = targets.get(terminal);
    }
    if (!names.has(terminal)) throw new Error(`Alias target has no tag identity: ${terminal}`);
    return terminal;
  };
  let rejected = 0;
  const accepted = [];
  for (const mapping of mappings) {
    if (targets.has(mapping.aliasSlug) || reservedTargets.has(mapping.aliasSlug)) {
      resolve(mapping.aliasSlug);
      rejected += 1;
      continue;
    }
    const alias = [...(allowedTags.get(mapping.aliasSlug) ?? [])].find(
      (name) => name.toLowerCase() === mapping.alias.trim().toLowerCase(),
    );
    const canonical = [...(allowedTags.get(mapping.canonicalSlug) ?? [])].find(
      (name) => name.toLowerCase() === mapping.canonical.trim().toLowerCase(),
    );
    if (!alias || !canonical || areSiblingLabels(mapping.aliasSlug, mapping.canonicalSlug)) {
      rejected += 1;
      continue;
    }
    if (targets.has(mapping.canonicalSlug)) resolve(mapping.canonicalSlug);
    accepted.push({ ...mapping, alias, canonical });
  }
  const proposalsBySource = new Map();
  for (const mapping of accepted) {
    if (!proposalsBySource.has(mapping.aliasSlug)) proposalsBySource.set(mapping.aliasSlug, []);
    proposalsBySource.get(mapping.aliasSlug).push(mapping);
  }
  const uniqueMappings = [];
  for (const proposals of proposalsBySource.values()) {
    if (new Set(proposals.map((mapping) => mapping.canonicalSlug)).size > 1) {
      rejected += proposals.length;
      continue;
    }
    uniqueMappings.push(proposals[0]);
  }
  for (const mapping of uniqueMappings) {
    if (!names.has(mapping.canonicalSlug)) names.set(mapping.canonicalSlug, mapping.canonical);
  }
  for (const mapping of uniqueMappings) targets.set(mapping.aliasSlug, mapping.canonicalSlug);
  // Evaluate the entire proposal together: two individually safe edges can form a cycle.
  const normalized = uniqueMappings
    .map((mapping) => {
      const terminal = resolve(mapping.aliasSlug);
      const canonical = names.get(terminal);
      const observed = allowedTags.get(terminal);
      if (!observed || areSiblingLabels(mapping.aliasSlug, terminal)) {
        rejected += 1;
        return null;
      }
      const observedCanonical =
        terminal === mapping.canonicalSlug
          ? mapping.canonical
          : ([...observed].find((name) => name === canonical) ?? [...observed][0]);
      return { ...mapping, canonicalSlug: terminal, canonical: observedCanonical };
    })
    .filter(Boolean);
  if (rejected)
    console.warn(
      `[WARN] [BookmarkTagIngestion] Omitted ${rejected} unsafe or established alias mappings.`,
    );
  return normalized;
}

export async function lockAliasWriters(tx) {
  // Same first lock as the refresh producer, avoiding inverted lock order.
  await tx`LOCK TABLE bookmarks IN SHARE ROW EXCLUSIVE MODE`;
  await tx`LOCK TABLE bookmarks_tags, bookmarks_tags_links IN SHARE ROW EXCLUSIVE MODE`;
}

/**
 * Persist tag identities and alias edges inside an already-locked transaction
 * using 3 set-based UNNEST upserts instead of per-row loops.
 */
export async function persistAliasPlan(tx, { now, tagUniverse, normalizedMappings }) {
  const uniqueTags = new Map(tagUniverse);
  if (uniqueTags.size > 0) {
    const primarySlugs = [...uniqueTags.keys()];
    const primaryNames = [...uniqueTags.values()];
    await tx`
      INSERT INTO bookmarks_tags (tag_slug, tag_name, tag_status, created_at, updated_at)
      SELECT slug, name, 'primary', ${now}, ${now}
      FROM UNNEST(${tx.array(primarySlugs)}::text[], ${tx.array(primaryNames)}::text[]) AS t(slug, name)
      ON CONFLICT (tag_slug) DO NOTHING
    `;
  }

  const uniqueMappings = [
    ...new Map(normalizedMappings.map((mapping) => [mapping.aliasSlug, mapping])).values(),
  ];
  if (uniqueMappings.length === 0) return;

  const aliasSlugs = uniqueMappings.map((mapping) => mapping.aliasSlug);
  const aliasNames = uniqueMappings.map((mapping) => mapping.alias);
  const canonicalSlugs = uniqueMappings.map((mapping) => mapping.canonicalSlug);

  await tx`
    INSERT INTO bookmarks_tags (tag_slug, tag_name, tag_status, created_at, updated_at)
    SELECT slug, name, 'alias', ${now}, ${now}
    FROM UNNEST(${tx.array(aliasSlugs)}::text[], ${tx.array(aliasNames)}::text[]) AS t(slug, name)
    ON CONFLICT (tag_slug) DO UPDATE
    SET tag_name = EXCLUDED.tag_name,
        tag_status = 'alias',
        updated_at = EXCLUDED.updated_at
  `;

  await tx`
    INSERT INTO bookmarks_tags_links (source_tag_slug, target_tag_slug, link_type, created_at, updated_at)
    SELECT source_slug, target_slug, 'alias', ${now}, ${now}
    FROM UNNEST(${tx.array(aliasSlugs)}::text[], ${tx.array(canonicalSlugs)}::text[]) AS t(source_slug, target_slug)
    ON CONFLICT (source_tag_slug) WHERE link_type = 'alias' DO UPDATE
    SET target_tag_slug = EXCLUDED.target_tag_slug,
        updated_at = EXCLUDED.updated_at
  `;
}

export function extractErrorStatus(error) {
  if (!error || typeof error !== "object") return undefined;
  if ("status" in error && typeof error.status === "number" && Number.isInteger(error.status)) {
    return error.status;
  }
  return undefined;
}

function readHeaderValue(headers, name) {
  if (!headers || typeof headers !== "object") return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return null;
}

function hasNoRetryHeader(error) {
  if (!error || typeof error !== "object" || !("headers" in error)) return false;
  const raw = readHeaderValue(error.headers, "x-should-retry");
  return typeof raw === "string" && raw.trim().toLowerCase() === "false";
}

function parseRetryAfterMilliseconds(error) {
  if (!error || typeof error !== "object" || !("headers" in error)) return undefined;
  const raw = readHeaderValue(error.headers, "retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  }
  const retryAt = Date.parse(trimmed);
  return Number.isNaN(retryAt) ? undefined : Math.max(retryAt - Date.now(), 0);
}

export function isTransientAliasAiError(error) {
  const status = extractErrorStatus(error);
  if (status !== undefined) {
    return status === HTTP_RATE_LIMITED || status >= HTTP_SERVER_ERROR_MIN;
  }
  const visited = new Set();
  let current = error;
  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof APIConnectionTimeoutError) {
      return true;
    }
    if (
      "code" in current &&
      typeof current.code === "string" &&
      TRANSIENT_NETWORK_CODES.has(current.code)
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function computeJitteredBackoffMs(attempt, baseDelayMs, maxDelayMs, jitterFactor, random) {
  const exponential = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
  const offset = (random() * 2 - 1) * jitterFactor;
  return Math.max(0, Math.min(maxDelayMs, Math.round(exponential * (1 + offset))));
}

export async function withTransientAiRetry(operation, options = {}) {
  const {
    maxRetries = ALIAS_AI_RETRY_DEFAULTS.maxRetries,
    baseDelayMs = ALIAS_AI_RETRY_DEFAULTS.baseDelayMs,
    maxDelayMs = ALIAS_AI_RETRY_DEFAULTS.maxDelayMs,
    jitterFactor = ALIAS_AI_RETRY_DEFAULTS.jitterFactor,
    label = "request",
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
  } = options;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (hasNoRetryHeader(error) || !isTransientAliasAiError(error) || attempt >= maxRetries) {
        throw error;
      }
      const retryAfterMs = parseRetryAfterMilliseconds(error);
      if (retryAfterMs !== undefined && retryAfterMs > maxDelayMs) {
        throw error;
      }
      attempt += 1;
      const fallbackDelayMs = computeJitteredBackoffMs(
        attempt,
        baseDelayMs,
        maxDelayMs,
        jitterFactor,
        random,
      );
      const delayMs = Math.min(retryAfterMs ?? fallbackDelayMs, maxDelayMs);
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `${WARN_LEVEL_PREFIX} [BookmarkTagIngestion] Transient AI error on ${label} (attempt ${attempt}/${maxRetries + 1}), retrying in ${delayMs}ms: ${message}`,
      );
      await sleep(delayMs);
    }
  }
}

export async function runAliasPlanWithDeferral({ dryRun, seedBookmarkId, requestPlan }) {
  try {
    return { deferred: false, aliasMappings: await requestPlan() };
  } catch (error) {
    if (!dryRun && isTransientAliasAiError(error)) {
      const message = error instanceof Error ? error.message : String(error);
      const status = extractErrorStatus(error);
      console.warn(
        `${WARN_LEVEL_PREFIX} [BookmarkTagIngestion] Deferred ${seedBookmarkId} due to transient upstream error${status !== undefined ? ` (status=${status})` : ""}: ${message}`,
      );
      return { deferred: true, aliasMappings: [] };
    }
    throw error;
  }
}

/** Choose one explicit canonical member per cycle; default is a read-only preview. */
export async function repairAliasCycles(sqlClient, options) {
  await sqlClient.begin(
    options.dryRun ? "isolation level repeatable read read only" : "",
    async (tx) => {
      if (!options.dryRun) await lockAliasWriters(tx);
      const plan = cycleRepairSchema.parse(
        await tx`
      ${tx.unsafe(BOOKMARK_TAG_ALIAS_CTE)}
       SELECT mapping.source_tag_slug, tag.tag_slug AS target_tag_slug, mapping.cycle_slugs,
             tag.tag_name AS canonical_name, tag.tag_status AS canonical_status,
             usage.member_count::int AS canonical_member_count,
             tag.created_at::text AS canonical_created_at
      FROM canonical_tag_aliases AS mapping
       JOIN bookmarks_tags AS tag ON tag.tag_slug = ANY(mapping.cycle_slugs)
         AND tag.tag_slug = ANY(${tx.array(options.repairCycleSlugs)}::text[])
       JOIN cycle_usage AS usage ON usage.tag_slug = tag.tag_slug
       WHERE mapping.source_tag_slug = ANY(mapping.cycle_slugs)
       ORDER BY tag.tag_slug, mapping.source_tag_slug
    `,
      );
      if (
        plan.some(
          (row) =>
            row.cycle_slugs.filter((slug) => options.repairCycleSlugs.includes(slug)).length !== 1,
        )
      ) {
        throw new Error("Choose exactly one canonical tag slug per cycle; no repair applied.");
      }
      console.log(
        `[BookmarkTagRepair] ${options.dryRun ? "dry-run" : "apply"}: ${JSON.stringify(plan, null, 2)}`,
      );
      if (options.dryRun) return;
      const now = Date.now();
      for (const row of plan) {
        if (row.source_tag_slug === row.target_tag_slug) {
          // Only the representative's outgoing cycle edge is removed. Every tag,
          // incoming alias, native bookmark tag, and bookmark member link survives.
          await tx`DELETE FROM bookmarks_tags_links
          WHERE source_tag_slug = ${row.source_tag_slug} AND link_type = 'alias'`;
        } else {
          await tx`UPDATE bookmarks_tags_links
          SET target_tag_slug = ${row.target_tag_slug}, updated_at = ${now}
          WHERE source_tag_slug = ${row.source_tag_slug} AND link_type = 'alias'`;
        }
        await tx`UPDATE bookmarks_tags
        SET tag_status = ${row.source_tag_slug === row.target_tag_slug ? "primary" : "alias"}, updated_at = ${now}
        WHERE tag_slug = ${row.source_tag_slug}`;
      }
      const remaining = await tx`
      ${tx.unsafe(BOOKMARK_TAG_ALIAS_CTE)}
      SELECT source_tag_slug FROM canonical_tag_aliases
      WHERE cycle_slugs && ${tx.array(options.repairCycleSlugs)}::text[]
      LIMIT 1
    `;
      if (remaining.length > 0)
        throw new Error("Scoped alias repair left a cycle; transaction rolled back.");
    },
  );
}
