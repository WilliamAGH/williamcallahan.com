#!/usr/bin/env node
/**
 * Deploy Cloudflare Cache Rules from declarative config
 *
 * Reads infra/cloudflare/cache-rules.json and deploys via the Cloudflare
 * Rulesets API (PUT to the http_request_cache_settings phase entrypoint).
 *
 * Usage:
 *   node scripts/deploy-cf-cache-rules.node.mjs           # deploy
 *   node scripts/deploy-cf-cache-rules.node.mjs --dry-run  # preview only
 *
 * Required env vars:
 *   CF_ZONE_ID     — Cloudflare Zone ID (from CF dashboard > Overview)
 *   CF_API_TOKEN   — Scoped API Token with Cache Rules edit permission (recommended)
 *   — OR —
 *   CLOUDFLARE_API_KEY   — Global API Key (requires CLOUDFLARE_EMAIL too)
 *
 * @see https://developers.cloudflare.com/cache/how-to/cache-rules/create-api/
 * @see https://developers.cloudflare.com/ruleset-engine/rulesets-api/update/
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv from "ajv";
import { z } from "zod/v4";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";
const CF_API_TIMEOUT_MS = 30_000; // 30s timeout for CF API calls
const PHASE = "http_request_cache_settings";
const CONFIG_PATH = resolve(import.meta.dirname, "../infra/cloudflare/cache-rules.json");
const SCHEMA_PATH = resolve(import.meta.dirname, "../infra/cloudflare/cache-rules.schema.json");
/** @typedef {{ description?: unknown; expression?: unknown; enabled?: unknown; action_parameters?: unknown; [key: string]: unknown }} RuleForDisplay */
/** @type {z.ZodType<RuleForDisplay>} */
const ruleForDisplaySchema = z.custom((rule) => rule !== null && typeof rule === "object");
const responseSchema = z.object({
  success: z.unknown().optional(),
  errors: z.unknown().optional(),
  result: z.unknown().optional(),
});
const apiErrorSchema = z.object({ message: z.unknown().optional() });
const edgeTtlSchema = z.object({ mode: z.unknown().optional(), default: z.unknown().optional() });
const actionParametersSchema = z.object({ edge_ttl: z.unknown().optional() });
const currentRuleSchema = ruleForDisplaySchema.nullable();
const rulesetSchema = z.object({
  rules: z.unknown().optional(),
  id: z.unknown().optional(),
  version: z.unknown().optional(),
});

/** @typedef {RuleForDisplay & {
 *   description: string;
 *   action_parameters: { edge_ttl?: { status_code_ttl?: { status_code_range?: { from?: number | undefined; to?: number | undefined } | undefined }[] | undefined } | undefined };
 * }} DesiredRule */
/** @typedef {{ rules: DesiredRule[] }} CacheRulesConfig */

/** @type {unknown} */
const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf-8"));
const ajv = new Ajv({ allErrors: true });
// Ajv checks the untrusted schema during compilation; its declaration accepts only schema types.
/** @type {import("ajv").ValidateFunction<CacheRulesConfig>} */
const validateCacheRulesSchema = ajv.compile(/** @type {import("ajv").Schema} */ (schema));

// ---------------------------------------------------------------------------
// Config & env
// ---------------------------------------------------------------------------

/** @param {unknown} config */
export function validateCacheRulesConfig(config) {
  if (!validateCacheRulesSchema(config)) {
    throw new Error(
      `Invalid Cloudflare cache rules config: ${ajv.errorsText(validateCacheRulesSchema.errors, {
        separator: "; ",
      })}`,
    );
  }
  const descriptions = config.rules.map((rule) => rule.description);
  if (new Set(descriptions).size !== descriptions.length) {
    throw new Error("Invalid Cloudflare cache rules config: rule descriptions must be unique");
  }
  for (const rule of config.rules) {
    const statusTtls = rule.action_parameters.edge_ttl?.status_code_ttl;
    if (!statusTtls) continue;
    for (const { status_code_range: range } of statusTtls) {
      if (range?.from !== undefined && range.to !== undefined && range.from > range.to) {
        throw new Error(
          "Invalid Cloudflare cache rules config: status range from must not exceed to",
        );
      }
    }
  }
  return config;
}

function loadConfig() {
  return validateCacheRulesConfig(JSON.parse(readFileSync(CONFIG_PATH, "utf-8")));
}

function getEnv() {
  const zoneId = process.env.CF_ZONE_ID;
  // Prefer scoped API Token; fall back to Global API Key + email
  const apiToken = process.env.CF_API_TOKEN;
  const globalKey = process.env.CLOUDFLARE_API_KEY;
  const email = process.env.CLOUDFLARE_EMAIL;

  if (!zoneId) {
    console.error("ERROR: CF_ZONE_ID environment variable is required.");
    console.error("  Find it in Cloudflare dashboard > Overview > Zone ID (right sidebar).");
    process.exit(1);
  }
  if (apiToken) return { zoneId, apiToken };
  if (!globalKey) {
    console.error("ERROR: CF_API_TOKEN or CLOUDFLARE_API_KEY environment variable is required.");
    console.error("  Option 1: CF_API_TOKEN — scoped API Token (recommended)");
    console.error("    Create at https://dash.cloudflare.com/profile/api-tokens");
    console.error("    Required permissions: Zone > Cache Rules > Edit");
    console.error("  Option 2: CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL — Global API Key");
    process.exit(1);
  }
  if (!email) {
    console.error(
      "ERROR: CLOUDFLARE_EMAIL is required when using CLOUDFLARE_API_KEY (Global API Key).",
    );
    console.error("  Set CLOUDFLARE_EMAIL to your Cloudflare account email.");
    console.error("  Or use CF_API_TOKEN instead (scoped API Token, no email needed).");
    process.exit(1);
  }

  return { zoneId, globalKey, email };
}

// ---------------------------------------------------------------------------
// Cloudflare API helpers
// ---------------------------------------------------------------------------

/** @param {string} path @param {{method?: string; body?: CacheRulesConfig}} [options] */
async function cfFetch(path, { method = "GET", body } = {}) {
  const { zoneId, apiToken, globalKey, email } = getEnv();
  const url = `${CF_API_BASE}/zones/${zoneId}${path}`;

  /** @type {HeadersInit} */
  const headers = { "Content-Type": "application/json" };
  if (apiToken !== undefined) {
    headers.Authorization = `Bearer ${apiToken}`;
  } else {
    headers["X-Auth-Key"] = globalKey;
    headers["X-Auth-Email"] = email;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CF_API_TIMEOUT_MS);

  /** @type {RequestInit} */
  const opts = { method, headers, signal: controller.signal };
  if (body) opts.body = JSON.stringify(body);

  let res;
  try {
    res = await fetch(url, opts);
  } catch (fetchErr) {
    clearTimeout(timeoutId);
    if (fetchErr instanceof Error && fetchErr.name === "AbortError") {
      throw new Error(`CF API timeout after ${CF_API_TIMEOUT_MS}ms: ${method} ${path}`, {
        cause: fetchErr,
      });
    }
    throw new Error(`CF API network error (${method} ${path})`, { cause: fetchErr });
  }
  clearTimeout(timeoutId);

  /** @type {unknown} */
  let json;
  try {
    json = await res.json();
  } catch (parseErr) {
    throw new Error(
      `CF API returned non-JSON response (HTTP ${res.status}) for ${method} ${path}`,
      { cause: parseErr },
    );
  }

  if (json === null) throw new Error(`CF API returned a null response for ${method} ${path}`);
  const envelope = responseSchema.safeParse(json).data;
  if (!envelope?.success) {
    const errors = envelope?.errors;
    if (errors != null && !Array.isArray(errors))
      throw new TypeError("Cloudflare API errors must be an array");
    const msg =
      errors
        ?.map((/** @type {unknown} */ entry) => {
          if (entry === null) throw new TypeError("Cloudflare API error entry is null");
          return apiErrorSchema.safeParse(entry).data?.message;
        })
        .join("; ") ?? "Unknown CF API error";
    throw new Error(`CF API error (${method} ${path}): ${msg}`);
  }

  return envelope.result;
}

async function getCurrentRules() {
  try {
    return await cfFetch(`/rulesets/phases/${PHASE}/entrypoint`);
  } catch (error) {
    // Only treat "not found" as empty — re-throw auth/rate-limit/network errors
    if (error instanceof Error && /not.found|could not find/i.test(error.message)) {
      return null;
    }
    throw error;
  }
}

/** @param {DesiredRule[]} rules */
async function deployRules(rules) {
  return cfFetch(`/rulesets/phases/${PHASE}/entrypoint`, {
    method: "PUT",
    body: { rules },
  });
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

/** @param {unknown} seconds */
function formatTtl(seconds) {
  const numericSeconds = Number(seconds);
  if (numericSeconds >= 86400) return `${numericSeconds / 86400}d`;
  if (numericSeconds >= 3600) return `${numericSeconds / 3600}h`;
  return `${seconds}s`;
}

/** @param {RuleForDisplay | null} rule @param {number} index */
function printRule(rule, index) {
  if (rule === null) throw new TypeError("Cloudflare cache rule is null");
  const edge = actionParametersSchema.safeParse(rule.action_parameters).data?.edge_ttl;
  let edgeStr = "default";
  if (edge) {
    const { mode, default: ttl } = edgeTtlSchema.safeParse(edge).data ?? {};
    edgeStr = `${mode}${ttl ? ` (${formatTtl(ttl)})` : ""}`;
  }

  const status = rule.enabled ? "ON" : "OFF";
  console.log(`  ${index + 1}. [${status}] ${rule.description}`);
  console.log(`     Expression: ${rule.expression}`);
  console.log(`     Edge TTL: ${edgeStr}`);
}

/** @param {string} label @param {(RuleForDisplay | null)[]} rules */
function printRuleset(label, rules) {
  console.log(`\n${label} (${rules.length} rule${rules.length !== 1 ? "s" : ""}):`);
  rules.forEach(printRule);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const isDryRun = process.argv.includes("--dry-run");
  const config = loadConfig();
  const desiredRules = config.rules;

  console.log("=== Cloudflare Cache Rules Deployment ===");
  if (isDryRun) console.log("  (DRY RUN — no changes will be made)\n");

  // Fetch current state
  console.log("Fetching current cache rules...");
  const current = rulesetSchema.safeParse(await getCurrentRules()).data;
  const receivedRules = current?.rules ?? [];
  if (!Array.isArray(receivedRules)) {
    const count =
      typeof receivedRules === "string" ||
      (typeof receivedRules === "object" && "length" in receivedRules)
        ? receivedRules.length
        : undefined;
    if (Number(count) > 0) {
      console.log(`\nCurrent rules (${count} rule${count !== 1 ? "s" : ""}):`);
    } else {
      console.log("\nNo existing cache rules found.");
      printRuleset("Desired rules", desiredRules);
    }
    throw new TypeError("Cloudflare cache rules must be an array");
  }
  const currentRules = receivedRules.map(
    (/** @type {unknown} */ rule) =>
      currentRuleSchema.safeParse(rule).data ?? (rule === null ? null : {}),
  );
  if (currentRules.length > 0) {
    printRuleset("Current rules", currentRules);
  } else {
    console.log("\nNo existing cache rules found.");
  }

  printRuleset("Desired rules", desiredRules);

  // Compare desired vs current by description (identity) and content (equality)
  const currentByDesc = new Map(currentRules.map((rule) => [rule?.description, rule]));
  /** @type {Set<unknown>} */
  const desiredDescriptions = new Set(desiredRules.map((r) => r.description));

  const toAdd = desiredRules.filter((r) => !currentByDesc.has(r.description));
  const toRemove = currentRules.filter((rule) => !desiredDescriptions.has(rule?.description));
  const toUpdate = desiredRules.filter((desired) => {
    const existingRule = currentByDesc.get(desired.description);
    if (!existingRule) return false;
    // Compare only the fields present in the desired config
    return Object.entries(desired).some(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(existingRule[key]),
    );
  });

  console.log(`\nChanges:`);
  if (toAdd.length) console.log(`  + Add: ${toAdd.map((r) => r.description).join(", ")}`);
  if (toRemove.length) console.log(`  - Remove: ${toRemove.map((r) => r?.description).join(", ")}`);
  if (toUpdate.length) console.log(`  ~ Update: ${toUpdate.map((r) => r.description).join(", ")}`);
  const hasChanges = toAdd.length > 0 || toRemove.length > 0 || toUpdate.length > 0;
  if (!hasChanges) {
    console.log("  (no changes detected)");
  }

  if (isDryRun) {
    console.log("\nDry run complete. Use without --dry-run to deploy.");
    return;
  }

  if (!hasChanges) {
    console.log("\nNo changes to deploy. Skipping CF API call.");
    return;
  }

  // Deploy
  console.log("\nDeploying cache rules...");
  const deployed = await deployRules(desiredRules);
  if (deployed == null) throw new Error("CF API did not return the deployed ruleset");
  const result = rulesetSchema.safeParse(deployed).data;
  const rules = result?.rules;
  const count =
    typeof rules === "string"
      ? rules.length
      : rules && typeof rules === "object" && "length" in rules
        ? rules.length
        : undefined;
  console.log(`Deployed ${count ?? 0} cache rules successfully.`);
  console.log(`Ruleset ID: ${result?.id}`);
  console.log(`Version: ${result?.version}`);
}

const isEntrypoint =
  process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename;

if (isEntrypoint) {
  main().catch((/** @type {unknown} */ err) => {
    console.error("Fatal error:", err instanceof Error ? err.message : err);
    if (err instanceof Error && err.stack) console.error(err.stack);
    process.exit(1);
  });
}
