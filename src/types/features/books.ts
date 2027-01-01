/**
 * Books Feature Component Props
 * @module types/features/books
 * @description
 * Type definitions for books feature components.
 * Following the established pattern from bookmarks feature types.
 */

import type { Book, BookBrief } from "@/types/schemas/book";
import type { WindowStateValue } from "@/types/ui/window";
import type { CachedAnalysis } from "@/types/ai-analysis";
import type { BookAiAnalysisResponse } from "@/types/schemas/book-ai-analysis";

// =============================================================================
// UTILITY TYPES
// =============================================================================

/**
 * Minimal book fields required for slug generation
 * Used by lib/books/slug-helpers.ts for type-safe slug operations
 */
export type BookSlugInput = Pick<Book, "id" | "title" | "authors" | "isbn13" | "isbn10">;

// =============================================================================
// PAGE PROPS (Next.js App Router)
// =============================================================================

/**
 * Props for the book detail page route
 * Used in app/books/[book-slug]/page.tsx
 */
export interface BookPageProps {
  params: Promise<{ "book-slug": string }>;
}

// =============================================================================
// CLIENT COMPONENT PROPS
// =============================================================================

/**
 * Props for the BookCard client component
 * Used in components/features/books/book-card.client.tsx
 */
export interface BookCardProps {
  book: BookBrief | Book;
  priority?: boolean;
}

/**
 * Props for the BookDetail client component
 * Used in components/features/books/book-detail.tsx
 */
export interface BookDetailProps {
  book: Book;
  /** Pre-cached AI analysis from PostgreSQL (if available) */
  cachedAnalysis?: CachedAnalysis<BookAiAnalysisResponse> | null;
}

/**
 * Props for the BooksWindow client component
 * Used in components/features/books/books-window.client.tsx
 */
export interface BooksWindowProps {
  children: React.ReactNode;
  windowTitle?: string;
  windowId?: string;
}

/**
 * Props for the BooksWindowContent internal component
 * Used internally by BooksWindow for the window content
 */
export interface BooksWindowContentProps {
  children: React.ReactNode;
  windowState: WindowStateValue;
  onClose: () => void;
  onMinimize: () => void;
  onMaximize: () => void;
  windowTitle?: string | undefined;
}

/**
 * Props for the BooksClientGrid component
 * Used in components/features/books/books-grid.client.tsx
 */
export interface BooksClientGridProps {
  books: BookBrief[];
  title: string;
  description: string;
  disclaimer?: string | undefined;
  error?: string | null;
  isStale?: boolean;
  /** Render the title, description, and disclaimer block (default true) */
  showHeader?: boolean | undefined;
  /** Wrap the grid in the `~/books` window chrome (default true) */
  withWindow?: boolean | undefined;
}

// =============================================================================
// SERVER COMPONENT PROPS
// =============================================================================

/**
 * Props for the BooksServer component
 * Used in components/features/books/books.server.tsx
 */
export interface BooksServerProps {
  title: string;
  description: string;
  disclaimer?: string | undefined;
  showHeader?: boolean;
  withWindow?: boolean;
}
