/**
 * Search Helper Utilities
 *
 * Utility functions for search functionality including deduplication,
 * data normalization, and result transformation
 *
 * @module utils/search-helpers
 */

import type { SearchResult } from "@/types/schemas/search";
import type { SelectionEntry } from "@/types/terminal";

/**
 * Transforms a SearchResult (API format) to SelectionEntry (terminal display format).
 * Centralizes the mapping between API response format and terminal UI format.
 *
 * @param result - The SearchResult from the search API
 * @returns SelectionEntry suitable for terminal display
 *
 * @example
 * const searchResults = await fetch('/api/search/all?q=react').then(r => r.json());
 * const terminalResults = searchResults.map(transformSearchResultToTerminalResult);
 */
export function transformSearchResultToTerminalResult(
  result: Omit<SearchResult, "title" | "url"> & {
    title?: SearchResult["title"] | undefined;
    url?: SearchResult["url"] | undefined;
  },
): SelectionEntry {
  const fallbackPath = result.url || "#";
  const fallbackLabel = result.title || "Untitled";

  // Ensure we have a valid ID - SearchResult.id is required by the interface
  const id = result.id;
  if (!id) {
    console.warn(
      "[Search] Search result is missing a stable ID. This may cause rendering issues.",
      result,
    );
    const fallbackId = `${result.type}:${fallbackPath}:${fallbackLabel}`
      .toLowerCase()
      .replace(/[^a-z0-9:/_-]+/g, "-")
      .replace(/-+/g, "-");

    return {
      id: fallbackId,
      label: fallbackLabel,
      description: result.description || "",
      path: fallbackPath,
    };
  }

  return {
    id: `${result.type}-${id}`,
    label: fallbackLabel,
    description: result.description || "",
    path: fallbackPath,
  };
}

/**
 * Deduplicates an array of documents by a unique identifier field
 *
 * @template T - Document type that must have an id property
 * @param documents - Array of documents to deduplicate
 * @param getIdField - Function to extract the ID field from a document (defaults to doc.id)
 * @returns Array of deduplicated documents (first occurrence kept)
 *
 * @example
 * const docs = [
 *   { id: '1', title: 'First' },
 *   { id: '2', title: 'Second' },
 *   { id: '1', title: 'Duplicate' }
 * ];
 * const deduped = dedupeDocuments(docs); // Returns first two items
 *
 * @example
 * // Custom ID field extraction
 * const posts = [
 *   { slug: 'post-1', title: 'First Post' },
 *   { slug: 'post-2', title: 'Second Post' },
 *   { slug: 'post-1', title: 'Duplicate Post' }
 * ];
 * const deduped = dedupeDocuments(posts, (post) => post.slug);
 */
function getDefaultDocumentId(document: object): string {
  if (!("id" in document)) return "";
  const id = document.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : "";
}

export function dedupeDocuments<T extends object>(
  documents: T[],
  getIdField: (doc: T) => string = getDefaultDocumentId,
): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  const duplicates: string[] = [];

  for (const doc of documents) {
    const id = getIdField(doc);

    if (!id) {
      console.warn("[Search] Document with missing ID detected and skipped");
      continue;
    }

    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(doc);
    } else {
      duplicates.push(id);
    }
  }

  if (duplicates.length > 0) {
    const MAX_DISPLAYED_DUPLICATES = 10;
    console.warn(
      `[Search] ${duplicates.length} duplicate ID(s) detected and skipped:`,
      duplicates.slice(0, MAX_DISPLAYED_DUPLICATES).join(", "),
      duplicates.length > MAX_DISPLAYED_DUPLICATES
        ? `... and ${duplicates.length - MAX_DISPLAYED_DUPLICATES} more`
        : "",
    );
  }

  return deduped;
}

/**
 * Validates and deduplicates documents before indexing
 * Logs statistics about the deduplication process
 *
 * @template T - Document type
 * @param documents - Array of documents to process
 * @param sourceName - Name of the data source for logging
 * @param getIdField - Function to extract the ID field
 * @returns Deduplicated array of documents
 */
export function prepareDocumentsForIndexing<T extends object>(
  documents: T[],
  sourceName: string,
  getIdField?: (doc: T) => string,
): T[] {
  const originalCount = documents.length;
  const deduped = dedupeDocuments(documents, getIdField);
  const dedupedCount = deduped.length;

  if (originalCount !== dedupedCount) {
    console.log(
      `[Search] ${sourceName}: Deduplicated ${originalCount} documents to ${dedupedCount} (removed ${originalCount - dedupedCount} duplicates)`,
    );
  }

  return deduped;
}
