/**
 * Domain-specific Bookmark Page with user-friendly URLs
 *
 * Displays bookmarks for a specific domain using a clean URL.
 *
 * @module app/bookmarks/[slug]/page
 */

import { Suspense } from "react";
import { BookmarkDetail } from "@/components/features/bookmarks/bookmark-detail";
import { getBookmarkById } from "@/lib/bookmarks/service.server";
import { TIME_CONSTANTS } from "@/lib/constants";
import { getStaticPageMetadata } from "@/lib/seo/metadata";
import { getNotFoundMetadata } from "@/lib/seo/not-found-metadata";
import {
  evaluateBookmarkIndexability,
  buildGraduatedBookmarkTitle,
  buildGraduatedBookmarkDescription,
} from "@/lib/seo/bookmark-seo-policy";
import { JsonLdScript } from "@/components/seo/json-ld";
import { generateSchemaGraph } from "@/lib/seo/schema";
import { PAGE_METADATA } from "@/data/metadata";
import { ensureAbsoluteUrl } from "@/lib/seo/url-utils";
import { formatSeoDate } from "@/lib/seo/utils";
import { generateDynamicTitle } from "@/lib/seo/dynamic-metadata";
import { buildOgImageUrl } from "@/lib/og-image/build-og-url";
import type { Metadata } from "next";
import { notFound, permanentRedirect } from "next/navigation";
import { RelatedContent } from "@/components/features/related-content/related-content.server";
import { RelatedContentFallback } from "@/components/features/related-content/related-content-section";
import { buildBookmarkPath, selectBestImage } from "@/lib/bookmarks/bookmark-helpers";
import { resolveBookmarkIdFromSlug } from "@/lib/bookmarks/slug-helpers";
import { envLogger } from "@/lib/utils/env-logger";
import { cacheContextGuards } from "@/lib/cache";
import { getDisplayHostname, safeExternalHref } from "@/lib/utils/url-utils";
import { getCachedAnalysis } from "@/lib/ai-analysis/reader.server";
import { isBookmarkSourceUnavailable } from "@/lib/bookmarks/analysis/extract-context";
import type { BookmarkPageContext } from "@/types/api";
import type { UnifiedBookmark } from "@/types/schemas/bookmark";
import type { BookmarkAiAnalysisResponse } from "@/types/schemas/bookmark-ai-analysis";
// CRITICAL: generateStaticParams() remains intentionally disabled for bookmarks: slugs live in
// the database and change without a deploy.

// A segment `loading.tsx` would commit a 200 before the slug lookup settles, so a renamed bookmark
// could not answer 308 nor a missing one 404, and the article would arrive as a hidden segment.
export const instant = false;

const BOOKMARK_PAGE_CACHE_SECONDS = Math.max(
  3600,
  Math.round(TIME_CONSTANTS.BOOKMARKS_PRELOAD_INTERVAL_MS / 1000),
);

async function resolveBookmarkBySlug(slug: string): Promise<UnifiedBookmark | null> {
  envLogger.group(
    "Bookmark Lookup Start",
    [
      { message: `Slug requested: "${slug}"` },
      {
        message: "Environment Variables",
        data: {
          NODE_ENV: process.env.NODE_ENV,
          API_BASE_URL: process.env.API_BASE_URL || "not set",
          NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL || "not set",
          S3_BUCKET: process.env.S3_BUCKET ? "✓ set" : "✗ missing",
          S3_ACCESS_KEY_ID: process.env.S3_ACCESS_KEY_ID ? "✓ set" : "✗ missing",
          S3_SECRET_ACCESS_KEY: process.env.S3_SECRET_ACCESS_KEY ? "✓ set" : "✗ missing",
          NEXT_PUBLIC_S3_CDN_URL: process.env.NEXT_PUBLIC_S3_CDN_URL || "not set",
          S3_SERVER_URL: process.env.S3_SERVER_URL || "not set",
        },
      },
    ],
    { category: "BookmarkPage" },
  );

  envLogger.log("Resolving slug via cached mapping", undefined, { category: "BookmarkPage" });
  const bookmarkId = await resolveBookmarkIdFromSlug(slug);

  if (!bookmarkId) {
    envLogger.log(`Slug not found in mappings`, { slug }, { category: "BookmarkPage" });
    return null;
  }

  envLogger.log(`Slug mapped to ID`, { slug, bookmarkId }, { category: "BookmarkPage" });

  const bookmark = await getBookmarkById(bookmarkId, {
    includeImageData: true,
  });

  if (bookmark) {
    envLogger.log(
      `Bookmark lookup result`,
      { bookmarkId, found: true },
      { category: "BookmarkPage" },
    );
    return bookmark;
  }

  envLogger.log(
    "Per-ID bookmark JSON missing; returning null instead of scanning full dataset",
    { bookmarkId },
    { category: "BookmarkPage" },
  );

  return null;
}

async function findBookmarkBySlug(slug: string): Promise<UnifiedBookmark | null> {
  "use cache";
  cacheContextGuards.cacheLife("BookmarkPage", { revalidate: BOOKMARK_PAGE_CACHE_SECONDS });
  cacheContextGuards.cacheTag("BookmarkPage", "bookmarks", `bookmark-slug-${slug}`);

  const bookmark = await resolveBookmarkBySlug(slug);

  if (bookmark?.id) {
    cacheContextGuards.cacheTag("BookmarkPage", `bookmark-${bookmark.id}`);
  }

  return bookmark;
}

/**
 * A failed read must fail the page: rendering with a null analysis would make the client
 * regenerate and overwrite the persisted row, and would drop the page from search.
 */
async function loadBookmarkAnalysis(bookmark: UnifiedBookmark) {
  return isBookmarkSourceUnavailable(bookmark)
    ? null
    : getCachedAnalysis<BookmarkAiAnalysisResponse>("bookmarks", bookmark.id);
}

/**
 * Generate metadata for this bookmark page
 */
export async function generateMetadata({ params }: BookmarkPageContext): Promise<Metadata> {
  const { slug } = await params;
  const bookmark = await findBookmarkBySlug(slug);

  if (!bookmark) {
    return getNotFoundMetadata("Bookmark");
  }

  const canonicalSlug = bookmark.slug?.trim() || slug;
  const canonicalPath = buildBookmarkPath(canonicalSlug);
  const isCanonicalSlug = canonicalSlug === slug;
  const baseMetadata = getStaticPageMetadata(canonicalPath, "bookmarks");
  const domainName = getDisplayHostname(bookmark.url);
  const cachedAnalysis = isCanonicalSlug ? await loadBookmarkAnalysis(bookmark) : null;
  const graduationVerdict = evaluateBookmarkIndexability({
    note: bookmark.note,
    summary: bookmark.summary,
    description: bookmark.description,
    hasAnalysis: cachedAnalysis !== null,
    archived: bookmark.archived,
    isPrivate: bookmark.isPrivate,
    isCanonicalSlug,
    sourceUnavailable:
      isBookmarkSourceUnavailable(bookmark) || safeExternalHref(bookmark.url) === null,
  });
  const titleCore = graduationVerdict.hasFieldNotes
    ? buildGraduatedBookmarkTitle(bookmark.title || "Bookmark", domainName)
    : bookmark.title || "Bookmark";
  const customTitle = generateDynamicTitle(titleCore, "bookmarks");
  const customDescription = graduationVerdict.indexable
    ? buildGraduatedBookmarkDescription({
        note: bookmark.note,
        summary: bookmark.summary || cachedAnalysis?.analysis.summary,
        description: bookmark.description,
        domainName,
      })
    : bookmark.description || `A bookmark from ${domainName} that I've saved for future reference.`;

  let screenshotUrl: string | undefined;
  try {
    const rawImageUrl = selectBestImage(bookmark, {
      includeScreenshots: true,
    });
    if (typeof rawImageUrl === "string" && rawImageUrl.length > 0) {
      screenshotUrl = rawImageUrl;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    envLogger.log(
      "Failed to resolve bookmark metadata image",
      { slug, bookmarkId: bookmark.id, error: message },
      { category: "BookmarkPage" },
    );
  }

  const ogImageUrl = buildOgImageUrl("bookmarks", {
    title: bookmark.title ?? "Bookmark",
    domain: domainName !== "website" ? domainName : undefined,
    screenshotUrl,
  });

  const ogImage = { url: ogImageUrl, width: 1200, height: 630, alt: customTitle };

  return {
    ...baseMetadata,
    title: customTitle,
    description: customDescription,
    // A bookmark points at a third-party resource: "website" carries no article author or dates.
    openGraph: {
      ...baseMetadata.openGraph,
      title: customTitle,
      description: customDescription,
      type: "website",
      url: ensureAbsoluteUrl(canonicalPath),
      images: [ogImage],
    },
    twitter: {
      ...baseMetadata.twitter,
      card: "summary_large_image",
      title: customTitle,
      description: customDescription,
      images: [ogImage],
    },
    alternates: {
      canonical: ensureAbsoluteUrl(canonicalPath),
    },
    robots: graduationVerdict.robots,
  };
}
export default async function BookmarkPage({ params }: BookmarkPageContext) {
  const { slug } = await params;
  envLogger.log(`Page rendering`, { slug }, { category: "BookmarkPage" });
  const foundBookmark = await findBookmarkBySlug(slug);

  if (!foundBookmark) {
    // Check if this might be a blog post slug that was incorrectly routed
    if (slug.startsWith("blog-") || slug.includes("-blog-")) {
      // This looks like a blog post slug, suggest the correct URL
      envLogger.log(
        `Potential blog slug detected in bookmark route: ${slug}. User should be redirected to /blog/${slug.replace(/^blog-/, "")}`,
        undefined,
        { category: "BookmarkPage" },
      );
    }

    // Check if this might be a project slug
    if (slug.startsWith("project-") || slug.includes("-project-")) {
      envLogger.log(
        `Potential project slug detected in bookmark route: ${slug}. User should be redirected to /projects/${slug}`,
        undefined,
        { category: "BookmarkPage" },
      );
    }

    return notFound();
  }

  const canonicalSlug = foundBookmark.slug?.trim() || slug;
  if (canonicalSlug !== slug) {
    return permanentRedirect(buildBookmarkPath(canonicalSlug));
  }

  envLogger.log(
    `Found bookmark`,
    {
      id: foundBookmark.id,
      url: foundBookmark.url,
      title: foundBookmark.title,
    },
    { category: "BookmarkPage" },
  );

  const cachedAnalysis = await loadBookmarkAnalysis(foundBookmark);

  if (cachedAnalysis) {
    envLogger.log(
      `Using cached AI analysis`,
      { bookmarkId: foundBookmark.id, generatedAt: cachedAnalysis.metadata.generatedAt },
      { category: "BookmarkPage" },
    );
  }

  const domainName = getDisplayHostname(foundBookmark.url);
  const graduationVerdict = evaluateBookmarkIndexability({
    note: foundBookmark.note,
    summary: foundBookmark.summary,
    description: foundBookmark.description,
    hasAnalysis: cachedAnalysis !== null,
    archived: foundBookmark.archived,
    isPrivate: foundBookmark.isPrivate,
    isCanonicalSlug: true,
    sourceUnavailable:
      isBookmarkSourceUnavailable(foundBookmark) || safeExternalHref(foundBookmark.url) === null,
  });

  const pageTitle = "Bookmark";
  const pageDescription = domainName
    ? `This is a bookmark from ${domainName} I saved and found useful.`
    : "This is a bookmark I saved and found useful.";

  // Generate schema for this individual bookmark page
  const path = buildBookmarkPath(canonicalSlug);
  const pageMetadata = PAGE_METADATA.bookmarks;
  const schemaParams = {
    path,
    title: foundBookmark.title || pageTitle,
    description: graduationVerdict.indexable
      ? buildGraduatedBookmarkDescription({
          note: foundBookmark.note,
          summary: foundBookmark.summary || cachedAnalysis?.analysis.summary,
          description: foundBookmark.description,
          domainName,
        })
      : foundBookmark.description || pageDescription,
    datePublished: formatSeoDate(foundBookmark.dateBookmarked || pageMetadata.dateCreated),
    dateModified: formatSeoDate(
      foundBookmark.modifiedAt ||
        foundBookmark.sourceUpdatedAt ||
        foundBookmark.dateBookmarked ||
        pageMetadata.dateModified,
    ),
    type: "bookmark-item" as const,
    bookmark: {
      url: foundBookmark.url,
      ...(foundBookmark.content?.author && { author: foundBookmark.content.author }),
    },
    breadcrumbs: [
      { path: "/", name: "Home" },
      { path: "/bookmarks", name: "Bookmarks" },
      { path, name: foundBookmark.title || pageTitle },
    ],
  };
  const jsonLdData = generateSchemaGraph(schemaParams);

  return (
    <>
      <JsonLdScript data={jsonLdData} />

      {/* Stunning Individual Bookmark Page - Add consistent container */}
      <div className="max-w-6xl mx-auto">
        <BookmarkDetail bookmark={foundBookmark} cachedAnalysis={cachedAnalysis} />
      </div>

      {/* Enhanced Related Content Section */}
      <div className="bg-gradient-to-b from-background to-secondary/20">
        <div className="max-w-6xl mx-auto px-8 md:px-12 lg:px-16 py-16">
          <Suspense
            fallback={
              <RelatedContentFallback
                title="Discover Similar Content"
                className="relative"
                cardCount={3}
              />
            }
          >
            <RelatedContent
              sourceType="bookmark"
              sourceId={foundBookmark.id}
              sectionTitle="Discover Similar Content"
              options={{
                maxPerType: 3,
                maxTotal: 12,
                excludeTypes: [], // Include all content types
              }}
              className="relative"
            />
          </Suspense>
        </div>
      </div>
    </>
  );
}
