import type { Metadata } from "next";
import type { BookmarkTopicHubEvidence } from "@/types/schemas/bookmark-seo";

export interface BookmarkIndexabilityInput {
  note?: string | null | undefined;
  summary?: string | null | undefined;
  description?: string | null;
  /** A stored analysis renders on the page, so the page says more than its source's metadata. */
  hasAnalysis?: boolean;
  sourceUnavailable?: boolean;
  archived?: boolean | undefined;
  isPrivate?: boolean | undefined;
  isCanonicalSlug?: boolean;
}

export interface BookmarkIndexabilityVerdict {
  indexable: boolean;
  /** The practitioner note alone carries the page; titles call these Field Notes. */
  hasFieldNotes: boolean;
  noteChars: number;
  noteWords: number;
  combinedChars: number;
  robots: NonNullable<Metadata["robots"]>;
}

export interface TagHubIndexabilityInput {
  totalCount: number;
  pageNumber: number;
  isAlias?: boolean;
}

export interface TagHubIndexabilityVerdict {
  indexable: boolean;
  robots: NonNullable<Metadata["robots"]>;
}

export interface GraduatedBookmarkDescriptionInput {
  note?: string | null | undefined;
  summary?: string | null | undefined;
  description?: string | null;
  domainName: string;
}

export interface GraduatedTagHubDescriptionInput {
  displayTag: string;
  totalCount: number;
  annotatedCount?: number | undefined;
  topDomains?: string[] | undefined;
}

export interface BookmarkTopicHubOverviewProps {
  displayTag: string;
  evidence: BookmarkTopicHubEvidence;
}

export interface BookmarksSitemapXmlCacheEntry {
  generatedAt: number;
  xml: string;
}
