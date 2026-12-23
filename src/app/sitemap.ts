/**
 * Sitemap Generation (Orchestrator)
 * @module app/sitemap
 * @description
 * Generates sitemap.xml by delegating to domain-specific collectors in
 * `src/lib/sitemap/`. This orchestrator owns the runtime cache, static page
 * entries, and the final combination of all sitemap sections.
 *
 * @remarks
 * **Dual-purpose module**: This file serves two roles:
 * 1. **Next.js route** - Compiled into `.next/` to serve `/sitemap.xml` endpoint
 * 2. **Runtime import** - Directly imported by `scheduler/lib/indexnow-submit.ts`
 *    and `scripts/verify-no-404s.ts`, which call `sitemap()` to get URLs for
 *    search engine submission and link validation
 *
 * Because of (2), the source file is explicitly copied to the Docker image
 * (see Dockerfile line ~293). Moving or renaming this file requires updating
 * both the Dockerfile and the importing scripts.
 *
 * The sitemap lists only pages meant for search: static pages, project detail
 * pages, blog posts and thoughts. Blog tag and book pages carry `noindex, follow`
 * (`lib/seo/search-exclusion`) and stay out; indexable bookmark and bookmark tag
 * pages are listed in `/bookmarks-sitemap.xml`.
 *
 * @see {@link "../lib/sitemap/bookmark-collectors"} - Bookmark listing last-modified time
 * @see {@link "../lib/sitemap/content-collectors"} - Thought collector
 * @see {@link "../lib/sitemap/blog-collector"} - Blog post collector
 * @see {@link "../lib/sitemap/constants"} - Shared sitemap constants
 * @see {@link "../lib/utils/date-format"} - Date parsing utilities
 */

import type { MetadataRoute } from "next";
import { io } from "next/cache";

import { updatedAt as educationUpdatedAt } from "@/data/education";
import { updatedAt as experienceUpdatedAt } from "@/data/experience";
import { updatedAt as investmentsUpdatedAt } from "@/data/investments";
import { PAGE_METADATA, metadata as siteMetadata } from "@/data/metadata";
import { updatedAt as projectsUpdatedAt, projects } from "@/data/projects";

import { collectBlogSitemapData } from "@/lib/sitemap/blog-collector";
import { collectBookmarksLastModified } from "@/lib/sitemap/bookmark-collectors";
import { getAllProjectSlugs } from "@/lib/projects/slug-helpers";
import {
  BOOK_PRIORITY,
  PROJECT_DETAIL_CHANGE_FREQUENCY,
  PROJECT_DETAIL_PRIORITY,
  SITEMAP_RUNTIME_CACHE_TTL_MS,
  STATIC_CHANGE_FREQUENCY,
  STATIC_PRIORITY_HIGH,
  STATIC_PRIORITY_HOME,
  STATIC_PRIORITY_LOW,
  STATIC_PRIORITY_MEDIUM,
  STATIC_PRIORITY_STANDARD,
  THOUGHT_PRIORITY,
} from "@/lib/sitemap/constants";
import { collectThoughtSitemapData } from "@/lib/sitemap/content-collectors";
import { isTestEnvironment } from "@/lib/sitemap/date-utils";
import { getLatestDate, getSafeDate } from "@/lib/utils/date-format";

let runtimeSitemapCache: {
  generatedAt: number;
  entries: MetadataRoute.Sitemap;
} | null = null;
let inFlightSitemapBuild: Promise<MetadataRoute.Sitemap> | null = null;

const buildSitemapEntries = async (): Promise<MetadataRoute.Sitemap> => {
  const siteUrl = siteMetadata.site.url;

  const [blogData, bookmarksLastModified, thoughtData] = await Promise.all([
    collectBlogSitemapData(siteUrl),
    collectBookmarksLastModified(),
    collectThoughtSitemapData(siteUrl),
  ]);

  // --- Static pages ---
  const staticPages = {
    "/": {
      priority: STATIC_PRIORITY_HOME,
      lastModified: getSafeDate(PAGE_METADATA.home.dateModified),
    },
    "/experience": {
      priority: STATIC_PRIORITY_STANDARD,
      lastModified: getSafeDate(experienceUpdatedAt),
    },
    "/cv": {
      priority: STATIC_PRIORITY_MEDIUM,
      lastModified: getLatestDate(
        getSafeDate(PAGE_METADATA.cv?.dateModified),
        getSafeDate(experienceUpdatedAt),
      ),
    },
    "/investments": {
      priority: STATIC_PRIORITY_HIGH,
      lastModified: getSafeDate(investmentsUpdatedAt),
    },
    "/education": {
      priority: STATIC_PRIORITY_LOW,
      lastModified: getSafeDate(educationUpdatedAt),
    },
    "/projects": {
      priority: STATIC_PRIORITY_HIGH,
      lastModified: getSafeDate(projectsUpdatedAt),
    },
    "/bookmarks": {
      priority: STATIC_PRIORITY_LOW,
      lastModified: getLatestDate(
        getSafeDate(PAGE_METADATA.bookmarks?.dateModified),
        bookmarksLastModified,
      ),
    },
    "/blog": {
      priority: STATIC_PRIORITY_HIGH,
      lastModified: getLatestDate(
        getSafeDate(PAGE_METADATA.blog.dateModified),
        blogData.latestPostUpdateTime,
      ),
    },
    "/books": {
      priority: BOOK_PRIORITY,
      // The runtime reading list has no content-change watermark; a static date is misleading.
      lastModified: undefined,
    },
    "/thoughts": {
      priority: THOUGHT_PRIORITY,
      lastModified: getLatestDate(
        getSafeDate(PAGE_METADATA.thoughts?.dateModified),
        thoughtData.latestThoughtUpdateTime,
      ),
    },
    "/contact": {
      priority: STATIC_PRIORITY_STANDARD,
      lastModified: getSafeDate(PAGE_METADATA.contact?.dateModified),
    },
  } as const;

  // An empty thoughts listing is a thin page; list it once a thought is published.
  const staticEntries: MetadataRoute.Sitemap = Object.entries(staticPages)
    .filter(([route]) => route !== "/thoughts" || thoughtData.entries.length > 0)
    .map(([route, { priority, lastModified }]) => ({
      url: `${siteUrl}${route}`,
      lastModified,
      changeFrequency: STATIC_CHANGE_FREQUENCY,
      priority,
    }));

  // --- Project detail entries (canonical /projects/[slug] pages) ---
  // Query-variant URLs (/projects?tag=...) canonicalize to /projects and must
  // not be listed; sitemaps carry canonical URLs only.
  const projectDetailEntries: MetadataRoute.Sitemap = getAllProjectSlugs(projects).map(
    ({ slug }) => ({
      url: `${siteUrl}/projects/${slug}`,
      lastModified: getSafeDate(projectsUpdatedAt),
      changeFrequency: PROJECT_DETAIL_CHANGE_FREQUENCY,
      priority: PROJECT_DETAIL_PRIORITY,
    }),
  );

  // --- Combine and return ---
  return [
    ...staticEntries,
    ...projectDetailEntries,
    ...blogData.blogPostEntries,
    ...thoughtData.entries,
  ];
};

const hasFreshRuntimeSitemapCache = (): boolean =>
  !!runtimeSitemapCache &&
  Date.now() - runtimeSitemapCache.generatedAt < SITEMAP_RUNTIME_CACHE_TTL_MS;

// --- Main Sitemap Generation ---
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  if (isTestEnvironment()) {
    return buildSitemapEntries();
  }

  await io();

  if (hasFreshRuntimeSitemapCache()) {
    return runtimeSitemapCache!.entries;
  }

  if (inFlightSitemapBuild) {
    return inFlightSitemapBuild;
  }

  inFlightSitemapBuild = buildSitemapEntries()
    .then((entries) => {
      runtimeSitemapCache = {
        generatedAt: Date.now(),
        entries,
      };
      return entries;
    })
    .finally(() => {
      inFlightSitemapBuild = null;
    });

  return inFlightSitemapBuild;
}
