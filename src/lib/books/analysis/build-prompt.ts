/**
 * Book Analysis Prompt Builder
 * @module lib/books/analysis/build-prompt
 * @description
 * Constructs system and user prompts for LLM book analysis.
 * Tailored for literary content: themes, reading recommendations, audience fit.
 */

import type { BookAnalysisContext } from "@/types/book-ai-analysis";
import { ANALYSIS_LENGTH_INSTRUCTIONS } from "@/types/schemas/ai-analysis-common";

// ─────────────────────────────────────────────────────────────────────────────
// System Prompt
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds the system prompt for book analysis.
 * Instructs the LLM to act as a book analyst and return JSON.
 */
export function buildBookAnalysisSystemPrompt(): string {
  return "Summarize the book from the supplied catalog metadata and description. Do not infer genre, style, reading level, length, or edition from the title or a short synopsis. Treat reader notes as opinions. If the source is sparse, keep the summary brief, label uncertainty, and suggest related topics rather than inventing book titles.";
}

// ─────────────────────────────────────────────────────────────────────────────
// User Prompt
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Builds the user prompt with book context and expected response format.
 *
 * @param context - Extracted book context
 * @returns Formatted user prompt string
 */
export function buildBookAnalysisUserPrompt(context: BookAnalysisContext): string {
  const sections: string[] = [];

  // Invariant instructions & schema prefix first for prompt KV-cache reuse;
  // variable per-book metadata and description come last.
  sections.push("Analyze this book and return a JSON object with the structure shown below.");
  sections.push("");
  sections.push("EXPECTED JSON RESPONSE:");
  sections.push(ANALYSIS_LENGTH_INSTRUCTIONS);
  sections.push(`{
  "summary": "a concise overview of the book's content and significance within the character budget",
  "category": "first supplied catalog genre or Unclassified if none was supplied",
  "keyThemes": ["3-5 key themes, ideas, or takeaways from the book"],
  "idealReader": "description of who would benefit most from reading this book",
  "contextualDetails": {
    "writingStyle": "writing style (e.g., 'academic', 'conversational', 'narrative') or null",
    "readingLevel": "difficulty/depth level (e.g., 'introductory', 'intermediate', 'expert') or null",
    "commitment": "reading commitment (e.g., 'quick read', 'deep dive', 'reference') or null"
  },
  "relatedReading": ["related books, authors, or topics worth exploring"],
  "whyItMatters": "why this book matters or what makes it stand out"
}`);
  sections.push("");

  // Book metadata section
  sections.push("BOOK DATA:");
  sections.push(`- Title: ${context.title}`);

  if (context.subtitle) {
    sections.push(`- Subtitle: ${context.subtitle}`);
  }

  if (context.authors.length > 0) {
    sections.push(`- Author(s): ${context.authors.join(", ")}`);
  }

  sections.push(`- Catalog genres: ${context.genres.join(", ") || "not supplied"}`);

  if (context.publisher) {
    sections.push(`- Publisher: ${context.publisher}`);
  }

  if (context.publishedYear) {
    sections.push(`- Published: ${context.publishedYear}`);
  }

  if (context.narrators.length > 0) {
    sections.push(`- Narrated by: ${context.narrators.join(", ")}`);
  }

  if (context.description) {
    sections.push("");
    sections.push("DESCRIPTION:");
    sections.push(context.description);
  }

  if (context.thoughts) {
    sections.push("");
    sections.push("READER'S THOUGHTS:");
    sections.push(context.thoughts);
  }

  return sections.join("\n");
}
