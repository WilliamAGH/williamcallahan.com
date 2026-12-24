/**
 * Bookmark Tool Helpers
 *
 * Bookmark-specific helpers for link formatting, URL sanitization,
 * and query extraction. Tool schemas and execution logic live in
 * tool-registry.ts and tool-dispatch.ts.
 *
 * @module api/ai/chat/bookmark-tool
 */

import "server-only";

import { navigationLinks } from "@/components/ui/navigation/navigation-links";

/** Cap per-query results to keep tool responses concise for the LLM context window */
export const TOOL_MAX_RESULTS_DEFAULT = 5;

const MARKDOWN_LINK_PATTERN = /\[([^\]\n]+)\]\(([^)\n]+)\)/g;

/** Lines the terminal also makes clickable: `- Label: /path`, `URL: /path`, `- https://…` */
const PLAIN_LINK_LINE_PATTERN =
  /^(?:-(?! *\[)(?:[^\n]*?:(?!\/\/))?|URL:)[ \t]*((?:\/|https:\/\/)\S+)[ \t]*$/gm;

/** Addresses written out in the instructions, such as contact links and project pages */
const SHOWN_LINK_PATTERN = /(?<=\s)(?:https:\/\/|\/(?!\/))[^\s)\]"'<>]*[^\s)\]"'<>.,;:!?]/g;

/** The site's own section pages, which an answer may link to without a search returning them */
const SECTION_PATHS = navigationLinks.flatMap((link) => [
  link.path,
  ...(link.children ?? []).map((child) => child.path),
]);

function escapeMarkdownLinkLabel(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll(/\s+/g, " ")
    .trim();
}

/**
 * Reject protocol-relative and external URLs; accept only internal paths.
 *
 * @param url - Raw URL string from a search result or model-authored link
 * @returns The trimmed path if it starts with a single `/`, or `null` for
 *          external URLs, protocol-relative URLs (`//`), and empty strings
 */
export function normalizeInternalPath(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  return trimmed;
}

/**
 * Format pre-normalized tool results as clickable markdown links.
 * Deduplicates by URL. Works for any tool's results, not just bookmarks.
 */
export function formatBookmarkResultsAsLinks(
  results: Array<{ title: string; url: string }>,
): string {
  const seen = new Set<string>();
  const uniqueResults: Array<{ title: string; url: string }> = [];
  for (const result of results) {
    if (seen.has(result.url)) continue;
    seen.add(result.url);
    uniqueResults.push(result);
  }

  if (uniqueResults.length === 0) {
    return "I could not find a matching result in the current search index. Try adding more specific keywords.";
  }

  const topResults = uniqueResults.slice(0, TOOL_MAX_RESULTS_DEFAULT);
  const lines = ["Here are the best matches I found:"];
  for (const result of topResults) {
    lines.push(`- [${escapeMarkdownLinkLabel(result.title)}](${result.url})`);
  }
  return lines.join("\n");
}

/**
 * Check assistant-authored links against every address the model was given: search results, its
 * instructions, and the site's sections.
 * Any other markdown link is replaced with plain text; it, or a plain link line, is flagged for
 * caller fallback.
 */
export function sanitizeBookmarkLinksAgainstAllowlist(params: {
  text: string;
  observedResults: Array<{ title: string; url: string }>;
  instructions: string;
}): { sanitizedText: string; hadDisallowedLink: boolean } {
  const allowedUrls = new Set<string>([
    ...SECTION_PATHS,
    ...(params.instructions.match(SHOWN_LINK_PATTERN) ?? []),
  ]);
  for (const result of params.observedResults) {
    allowedUrls.add(result.url);
  }

  let hadDisallowedLink = false;
  const sanitizedText = params.text.replaceAll(
    MARKDOWN_LINK_PATTERN,
    (_match: string, title: string, rawUrl: string) => {
      const url = rawUrl.trim();
      if (allowedUrls.has(url)) {
        return `[${escapeMarkdownLinkLabel(title)}](${url})`;
      }
      hadDisallowedLink = true;
      return `${title} (link removed)`;
    },
  );

  for (const [, url] of sanitizedText.matchAll(PLAIN_LINK_LINE_PATTERN)) {
    if (url && !allowedUrls.has(url)) hadDisallowedLink = true;
  }

  return { sanitizedText, hadDisallowedLink };
}

/** Scope nouns across all content types, stripped during query extraction */
const SCOPE_NOUN_PATTERN_STR =
  "bookmarks?|links?|resources?|blog|articles?|posts?|tags?|topics?|investments?|portfolio|projects?|experience|jobs?|education|degrees?|books?|reading|analysis|summaries|thoughts?";

/** Strip common question phrasing and content-scope nouns to isolate the search topic. */
export function extractSearchQueryFromMessage(message: string): string {
  const scopeNounGlobal = new RegExp(`\\b(?:${SCOPE_NOUN_PATTERN_STR})\\b\\s*`, "gi");
  const text = message
    .replace(/^(?:hello|hi|hey|greetings)[!,.]?\s*/i, "")
    .replaceAll(/\b(?:do\s+you\s+have|that)\b\s*/gi, "")
    .replace(/\b(?:search|find|show)\s*/i, "")
    .replace(/\b(?:for|about|on|contain(?:ing)?|with|matching|regarding)\s*/i, "")
    .replaceAll(scopeNounGlobal, "")
    .replaceAll(/\b(?:any|some|the|my|your|all|me|what)\s+/gi, "")
    .replace(/\?+$/, "")
    .replaceAll(/\s{2,}/g, " ")
    .trim();
  return text.length > 0 ? text : message;
}
