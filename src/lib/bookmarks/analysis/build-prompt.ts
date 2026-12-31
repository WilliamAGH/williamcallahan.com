/**
 * Bookmark Analysis Prompt Builder
 * @module lib/bookmarks/analysis/build-prompt
 * @description
 * Constructs system and user prompts for LLM bookmark analysis.
 * Domain-agnostic: works for any topic (tech, recipes, art, finance, etc.)
 */

import type { BookmarkAnalysisContext } from "@/types/bookmark-ai-analysis";
import { ANALYSIS_LENGTH_INSTRUCTIONS } from "@/types/schemas/ai-analysis-common";

// ─────────────────────────────────────────────────────────────────────────────
// System Prompt
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds the system prompt for bookmark analysis.
 * Instructs the LLM to act as a bookmark analyst and return JSON.
 */
export function buildBookmarkAnalysisSystemPrompt(): string {
  return "Describe the bookmark from its supplied metadata, description, and excerpt. A URL or title alone does not establish the format, access terms, license, or author. Use null when a contextual detail is not stated. If only the title is available, describe what it suggests and say the content was not supplied. Suggest related topics rather than inventing links or named resources.";
}

// ─────────────────────────────────────────────────────────────────────────────
// User Prompt
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds the user prompt with bookmark context and expected response format.
 *
 * @param context - Extracted bookmark context
 * @returns Formatted user prompt string
 */
export function buildBookmarkAnalysisUserPrompt(context: BookmarkAnalysisContext): string {
  const sections: string[] = [];

  // Invariant instructions & schema prefix first for prompt KV-cache reuse;
  // variable per-bookmark metadata and excerpt come last.
  sections.push("Analyze this bookmark and return a JSON object with the structure shown below.");
  sections.push("");
  sections.push("EXPECTED JSON RESPONSE:");
  sections.push(ANALYSIS_LENGTH_INSTRUCTIONS);
  sections.push(`{
  "summary": "a concise overview of what this content is about within the character budget",
  "category": "a concise category label appropriate to the content (e.g., 'Python Library', 'Recipe', 'Research Paper', 'Design Tool', 'Travel Guide', 'Album Review')",
  "highlights": ["3-5 key points, notable aspects, or main takeaways"],
  "contextualDetails": {
    "primaryDomain": "main subject area (e.g., 'Machine Learning', 'Italian Cuisine', 'Jazz Music') or null if not applicable",
    "format": "format explicitly stated in the supplied description or excerpt, or null",
    "accessMethod": "access terms explicitly stated in the supplied description or excerpt, or null"
  },
  "relatedResources": ["related topics, tools, or references (concise keywords or titles only, no sentences)"],
  "targetAudience": "who would find this valuable (e.g., 'Developers', 'Home Cooks') - use descriptive text, avoid symbols"
}`);
  sections.push("");

  // Bookmark metadata section
  sections.push("BOOKMARK DATA:");
  sections.push(`- Title: ${context.title}`);
  sections.push(`- URL: ${context.url}`);

  if (context.description) {
    sections.push(`- Description: ${context.description}`);
  }

  if (context.tags.length > 0) {
    sections.push(`- Tags: ${context.tags.join(", ")}`);
  }

  if (context.author) {
    sections.push(`- Author: ${context.author}`);
  }

  if (context.publisher) {
    sections.push(`- Publisher: ${context.publisher}`);
  }

  if (context.note) {
    sections.push(`- User Note: ${context.note}`);
  }

  // Content excerpt section
  if (context.contentExcerpt) {
    sections.push("");
    sections.push("CONTENT EXCERPT:");
    sections.push(context.contentExcerpt);
  }

  return sections.join("\n");
}
