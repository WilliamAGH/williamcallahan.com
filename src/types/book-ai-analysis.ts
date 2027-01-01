/**
 * Book AI Analysis Types
 * @module types/book-ai-analysis
 * @description
 * Non-schema types for the book AI analysis feature.
 */

import type { BookAiAnalysisResponse } from "./schemas/book-ai-analysis";
import type { CachedAnalysis } from "./ai-analysis";
import type { Book } from "./schemas/book";

// ─────────────────────────────────────────────────────────────────────────────
// Context Extraction Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extracted context from a book for LLM prompt construction.
 * Contains the pertinent fields needed to generate an analysis.
 */
export interface BookAnalysisContext {
  /** Book title */
  title: string;
  /** Book subtitle if available */
  subtitle: string | null;
  /** Author names */
  authors: string[];
  /** Book description */
  description: string | null;
  /** Genre tags */
  genres: string[];
  /** Publisher name */
  publisher: string | null;
  /** Publication year */
  publishedYear: string | null;
  /** Audio narrators if audiobook */
  narrators: string[];
  /** User's personal thoughts */
  thoughts: string | null;
  /** Optional indexed EPUB passage excerpts for deeper LLM context */
  excerpts?: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Component Props Types
// ─────────────────────────────────────────────────────────────────────────────

/** Props for the BookAiAnalysis component */
export interface BookAiAnalysisProps {
  book: Book;
  className?: string;
  /** Auto-trigger analysis on mount (default: true) */
  autoTrigger?: boolean;
  /** Pre-cached analysis from PostgreSQL (if available) */
  initialAnalysis?: CachedAnalysis<BookAiAnalysisResponse> | null | undefined;
}
