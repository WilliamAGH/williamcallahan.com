import "server-only";

import { jsonrepair } from "jsonrepair";
import {
  ANALYSIS_LENGTH_INSTRUCTIONS,
  ANALYSIS_LENGTH_LIMITS,
} from "@/types/schemas/ai-analysis-common";
import type { AnalysisFeatureId } from "@/types/features/ai-chat";
import {
  ANALYSIS_FIELD_CONFIG,
  ANALYSIS_SCHEMA_BY_FEATURE,
  PROMPT_LEAKAGE_PATTERNS,
} from "./analysis-output-config";

/** Maximum number of items to keep in normalized list fields */
const MAX_NORMALIZED_LIST_ITEMS = 6;
/** Maximum validation issues to include in error preview */
const MAX_VALIDATION_ISSUE_PREVIEW = 3;
/** Maximum characters to include in JSON parse error preview */
const JSON_PARSE_ERROR_PREVIEW_LENGTH = 120;

export function isAnalysisFeature(feature: string): feature is AnalysisFeatureId {
  return Object.hasOwn(ANALYSIS_SCHEMA_BY_FEATURE, feature);
}

function containsLettersOrNumbers(value: string): boolean {
  return /[\p{L}\p{N}]/u.test(value);
}

function stripLlmControlTokens(rawText: string): string {
  return rawText.replaceAll(/<\|[^|]+\|>/g, "").trim();
}

function stripOuterMarkdownFence(rawText: string): string {
  let text = stripLlmControlTokens(rawText);
  if (text.startsWith("```")) {
    text = text.replace(/^```(?:json(?:c|5)?)?\s*\n?/i, "").replace(/\n?```\s*$/, "");
  }
  return text.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findJsonStartIndex(text: string): number {
  const firstObject = text.indexOf("{");
  const firstArray = text.indexOf("[");
  const hasObject = firstObject !== -1;
  const hasArray = firstArray !== -1;
  if (!hasObject && !hasArray) return -1;
  if (hasObject && hasArray) return Math.min(firstObject, firstArray);
  return hasObject ? firstObject : firstArray;
}

function scanBalancedBrackets(text: string, start: number): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let idx = start; idx < text.length; idx += 1) {
    const char = text[idx];
    if (!char) continue;

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") {
      stack.push("}");
      continue;
    }
    if (char === "[") {
      stack.push("]");
      continue;
    }
    if (char === "}" || char === "]") {
      const expected = stack.pop();
      if (!expected || expected !== char) return null;
      if (stack.length === 0) return text.slice(start, idx + 1).trim();
    }
  }

  return null;
}

function extractBalancedJsonPayload(text: string): string | null {
  const start = findJsonStartIndex(text);
  if (start < 0) return null;
  return scanBalancedBrackets(text, start);
}

function parseAnalysisJson(rawText: string): unknown {
  const cleaned = stripOuterMarkdownFence(rawText);
  const jsonStart = findJsonStartIndex(cleaned);
  const firstFenceStart = cleaned.indexOf("```");
  const fenced = /```(?:json(?:c|5)?)?(?=[ \t]*(?:[\r\n]|[{[]))[ \t]*\r?\n?([\s\S]*?)\s*```/i
    .exec(cleaned)?.[1]
    ?.trim();
  const extractedFromFenced = fenced ? extractBalancedJsonPayload(fenced) : null;
  const extractedFromCleaned = extractBalancedJsonPayload(cleaned);
  // Only prioritize fenced blocks when a fence opens before any top-level `{` or `[`.
  const fenceBeforeJson =
    firstFenceStart !== -1 && (jsonStart === -1 || firstFenceStart < jsonStart);
  const rawCandidates = fenceBeforeJson
    ? [extractedFromFenced, extractedFromCleaned, fenced, cleaned]
    : [extractedFromCleaned, cleaned, extractedFromFenced];
  const candidates: string[] = [];
  for (const candidate of rawCandidates) {
    const trimmed = candidate?.trim();
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
  }
  const errors: string[] = [];
  let nonObjectFallback: { value: unknown } | null = null;

  for (const candidate of candidates) {
    for (const [label, parseInput] of [
      ["direct", candidate],
      ["repair", null],
    ] as const) {
      try {
        const parsed: unknown =
          parseInput !== null ? JSON.parse(parseInput) : JSON.parse(jsonrepair(candidate));
        if (isPlainObject(parsed)) return parsed;
        nonObjectFallback ??= { value: parsed };
      } catch (error) {
        errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (nonObjectFallback) return nonObjectFallback.value;

  throw new Error(
    `All JSON parse strategies exhausted (${rawText.length} chars). ` +
      `Errors: [${errors.join("; ")}]. Preview: ${rawText.slice(0, JSON_PARSE_ERROR_PREVIEW_LENGTH)}`,
  );
}

function normalizeStringFields(root: Record<string, unknown>, fields: readonly string[]): void {
  for (const field of fields) {
    const fieldValue = root[field];
    if (typeof fieldValue === "string") {
      root[field] = stripLlmControlTokens(fieldValue);
      continue;
    }
    if (!Array.isArray(fieldValue)) continue;

    const candidate = fieldValue
      .map((item: unknown) => (typeof item === "string" ? stripLlmControlTokens(item) : ""))
      .find((item) => item.length > 0 && containsLettersOrNumbers(item));
    if (candidate) root[field] = candidate;
  }
}

function normalizeAudienceField(
  root: Record<string, unknown>,
  feature: string,
  audienceField: string,
): void {
  const audienceValue = root[audienceField];
  if (typeof audienceValue === "string" && containsLettersOrNumbers(audienceValue)) return;

  const category = root.category;
  const categoryLabel =
    typeof category === "string" && containsLettersOrNumbers(category)
      ? category.trim()
      : "this content";
  root[audienceField] = `People interested in ${categoryLabel}.`;
  console.warn("[upstream-pipeline] Derived audience fallback from normalized category", {
    feature,
    audienceField,
    originalType: typeof audienceValue,
  });
}

function normalizeListFields(root: Record<string, unknown>, fields: readonly string[]): void {
  for (const field of fields) {
    const fieldValue = root[field];
    const rawItems: unknown[] = Array.isArray(fieldValue)
      ? fieldValue
      : typeof fieldValue === "string"
        ? [fieldValue]
        : [];
    if (rawItems.length === 0) continue;

    const normalizedItems = rawItems
      .map((item) => (typeof item === "string" ? stripLlmControlTokens(item).trim() : item))
      .filter((item): item is string => typeof item === "string" && containsLettersOrNumbers(item));
    if (normalizedItems.length > 0) {
      root[field] = normalizedItems.slice(0, MAX_NORMALIZED_LIST_ITEMS);
      continue;
    }

    const fallbackItems = rawItems
      .map((item) => (typeof item === "string" ? stripLlmControlTokens(item).trim() : ""))
      .filter((item) => item.length > 0)
      .slice(0, MAX_NORMALIZED_LIST_ITEMS);
    if (fallbackItems.length > 0) root[field] = fallbackItems;
  }
}

function normalizeDetailFields(
  root: Record<string, unknown>,
  detailKey: string,
  fields: readonly string[],
): void {
  const detailValue = root[detailKey];
  const normalizedDetails =
    typeof detailValue === "object" && detailValue !== null && !Array.isArray(detailValue)
      ? { ...(detailValue as { [k: string]: unknown }) }
      : {};
  for (const field of fields) {
    const entryValue = normalizedDetails[field];
    if (entryValue === null || entryValue === undefined) {
      normalizedDetails[field] = null;
      continue;
    }
    if (typeof entryValue !== "string") {
      normalizedDetails[field] = null;
      continue;
    }
    const cleaned = stripLlmControlTokens(entryValue);
    normalizedDetails[field] =
      cleaned.length > 0 && containsLettersOrNumbers(cleaned) ? cleaned : null;
  }
  root[detailKey] = normalizedDetails;
}

function normalizeAnalysisPayload(
  feature: AnalysisFeatureId,
  value: unknown,
  bookCategory: string | undefined,
): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const config = ANALYSIS_FIELD_CONFIG[feature];
  const root = { ...(value as { [k: string]: unknown }) };
  if (feature === "book-analysis") root.category = bookCategory ?? "Unclassified";

  normalizeStringFields(root, config.requiredStringFields);
  normalizeAudienceField(root, feature, config.audienceField);
  normalizeListFields(root, config.requiredListFields);
  normalizeDetailFields(root, config.detailKey, config.nullableDetailFields);

  return root;
}

function hasPromptLeakage(value: string): boolean {
  return PROMPT_LEAKAGE_PATTERNS.some((pattern) => pattern.test(value));
}

function findSuspiciousAnalysisContent(feature: AnalysisFeatureId, value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "Response is not a JSON object.";
  const config = ANALYSIS_FIELD_CONFIG[feature];
  const root = value as { [k: string]: unknown };

  for (const field of config.requiredStringFields) {
    const fieldValue = root[field];
    if (typeof fieldValue !== "string") continue;
    if (fieldValue.length > ANALYSIS_LENGTH_LIMITS.stringField) {
      return `${field} exceeds maximum length ${ANALYSIS_LENGTH_LIMITS.stringField}.`;
    }
    if (hasPromptLeakage(fieldValue)) return `${field} appears to contain prompt leakage text.`;
  }

  for (const field of config.requiredListFields) {
    const listValue = root[field];
    if (!Array.isArray(listValue)) continue;
    const listItems: readonly unknown[] = listValue;
    for (const [index, item] of listItems.entries()) {
      if (typeof item !== "string") continue;
      if (item.length > ANALYSIS_LENGTH_LIMITS.listItem) {
        return `${field}[${index}] exceeds maximum length ${ANALYSIS_LENGTH_LIMITS.listItem}.`;
      }
      if (hasPromptLeakage(item))
        return `${field}[${index}] appears to contain prompt leakage text.`;
    }
  }

  const detailValue = root[config.detailKey];
  if (typeof detailValue !== "object" || detailValue === null) return null;
  const detailRecord = detailValue as { [k: string]: unknown };
  for (const field of config.nullableDetailFields) {
    const item = detailRecord[field];
    if (typeof item !== "string") continue;
    if (item.length > ANALYSIS_LENGTH_LIMITS.detailField) {
      return `${config.detailKey}.${field} exceeds maximum length ${ANALYSIS_LENGTH_LIMITS.detailField}.`;
    }
    if (hasPromptLeakage(item))
      return `${config.detailKey}.${field} appears to contain prompt leakage text.`;
  }

  return null;
}

export function buildAnalysisRepairPrompt(
  feature: AnalysisFeatureId,
  validationReason: string,
): string {
  const requiredFields = ANALYSIS_FIELD_CONFIG[feature].requiredFields.join(", ");
  return `Rewrite your previous answer as valid JSON only.
Required top-level fields: ${requiredFields}.
${ANALYSIS_LENGTH_INSTRUCTIONS}
Validation error: ${validationReason}
Do not include markdown fences, commentary, placeholders, or trailing text.
Do not use ellipses like "..." or empty strings for required fields.
Do not add facts in the repair. If the original source does not support a detail, use null for nullable fields and state uncertainty in the required prose.
Return a single JSON object and nothing else.`;
}

export function validateAnalysisOutput(
  feature: AnalysisFeatureId,
  text: string,
  bookCategory?: string,
): { ok: true; normalizedText: string } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = parseAnalysisJson(text);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }

  const normalized = normalizeAnalysisPayload(feature, parsed, bookCategory);
  const suspiciousContentReason = findSuspiciousAnalysisContent(feature, normalized);
  if (suspiciousContentReason) {
    return { ok: false, reason: suspiciousContentReason };
  }

  const validation = ANALYSIS_SCHEMA_BY_FEATURE[feature].safeParse(normalized);
  if (validation.success) {
    return { ok: true, normalizedText: JSON.stringify(validation.data) };
  }

  const issuePreview = validation.error.issues
    .slice(0, MAX_VALIDATION_ISSUE_PREVIEW)
    .map((issue) => {
      const joinedPath = issue.path.join(".");
      const pathLabel = joinedPath.length > 0 ? joinedPath : "(root)";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");
  console.warn("[upstream-pipeline] Schema validation failed after normalization", {
    feature,
    issuePreview,
    failingFields: validation.error.issues.slice(0, MAX_VALIDATION_ISSUE_PREVIEW).map((issue) => ({
      path: issue.path.join("."),
      value: issue.path.reduce<unknown>((obj, key) => {
        if (typeof obj !== "object" || obj === null || typeof key === "symbol") return undefined;
        return (obj as { [k: string]: unknown })[String(key)];
      }, normalized),
    })),
  });
  const reason =
    issuePreview.length > 0 ? issuePreview : "Schema validation failed for analysis output.";
  return { ok: false, reason };
}
