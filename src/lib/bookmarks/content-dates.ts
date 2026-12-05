import type { BookmarkContentDates } from "@/types/bookmark";
import { getSafeDate, getLatestDate } from "@/lib/utils/date-format";

/** sourceUpdatedAt and index fetch/attempt timestamps are operational, not content dates. */
export const resolveBookmarkLastModified = (bookmark: BookmarkContentDates): Date | undefined =>
  getLatestDate(
    getSafeDate(bookmark.modifiedAt),
    getSafeDate(bookmark.dateCreated),
    getSafeDate(bookmark.dateBookmarked),
  );

export const getLatestBookmarkLastModified = (
  bookmarks: readonly BookmarkContentDates[],
): string | null => {
  let latest: Date | undefined;
  for (const bookmark of bookmarks) {
    latest = getLatestDate(latest, resolveBookmarkLastModified(bookmark));
  }
  return latest?.toISOString() ?? null;
};
