/**
 * Robots.txt Generation
 * @module app/robots
 * @description
 * Generates a robots.txt file for the website using Next.js 14's Metadata API.
 * This file automatically generates a robots.txt file at build time,
 * configuring search engine crawling rules and sitemap location.
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/metadata/robots
 */

import type { MetadataRoute } from "next";
import { getEnvironment } from "@/lib/config/environment";

/**
 * Generate robots.txt for the application
 * Handles different rules for production and non-production environments:
 * - Production: Allow everything except private API endpoints, include sitemaps
 * - Non-production: All instances other than https://williamcallahan.com, prevent all crawling
 *
 * @returns {MetadataRoute.Robots} Robots.txt configuration
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/metadata/robots
 */
export default function robots(): MetadataRoute.Robots {
  const isProd = getEnvironment() === "production";

  // Only live API endpoints that serve no page. A path that answers 404 or redirects stays
  // crawlable, because a crawler that may not fetch a URL never learns that it is gone.
  const disallowedProdPaths = ["/api/admin/", "/api/debug/", "/api/tunnel", "/api/upload"];

  return {
    rules: {
      userAgent: "*",
      ...(isProd
        ? {
            allow: "/",
            disallow: disallowedProdPaths,
          }
        : {
            disallow: "/",
          }),
    },
    ...(isProd && {
      sitemap: [
        "https://williamcallahan.com/sitemap.xml",
        "https://williamcallahan.com/bookmarks-sitemap.xml",
      ],
    }),
  };
}
