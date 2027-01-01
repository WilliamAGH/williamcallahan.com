/**
 * Universal OpenGraph Image API
 *
 * Single source of truth for ALL OpenGraph images in the application.
 * Handles S3 keys, Karakeep asset IDs, and external URLs with comprehensive
 * fallback logic and security measures.
 *
 * Hierarchy: Next.js cache-backed data access → S3 storage → External fetch → Karakeep fallback
 */

import { preventCaching } from "@/lib/utils/api-utils";
import { type NextRequest, NextResponse } from "next/server";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import { getS3Client } from "@/lib/s3/client";
import { getS3Config } from "@/lib/s3/config";
import logger from "@/lib/utils/logger";
import { getDomainType } from "@/lib/utils/opengraph-utils";
import { getDomainFallbackImage, getContextualFallbackImage } from "@/lib/opengraph/fallback";
import { OPENGRAPH_IMAGES_S3_DIR } from "@/lib/constants";
import { getBaseUrl } from "@/lib/utils/get-base-url";
import { openGraphUrlSchema } from "@/types/schemas/url";
import { IMAGE_SECURITY_HEADERS, IMAGE_CDN_CACHE_HEADERS } from "@/lib/validators/url";
import { buildCdnUrl, getCdnConfigFromEnv } from "@/lib/utils/cdn-utils";
import { isS3Error } from "@/lib/utils/s3-error-guards";
import type { VerifiedImageRedirect } from "@/types/opengraph";

const getS3Context = () => {
  const { bucket } = getS3Config();
  return { bucket, s3Client: getS3Client() };
};

async function getVerifiedImageRedirectUrl(
  imageUrl: string,
  source: string,
): Promise<VerifiedImageRedirect> {
  const urlValidation = openGraphUrlSchema.safeParse(imageUrl);
  if (!urlValidation.success) {
    logger.warn(`[OG-Image] Ignoring unsafe ${source} image URL`, urlValidation.error);
    return { status: "blocked", reason: "unsafe-url" };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(urlValidation.data, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; OpenGraph-Image-Bot/1.0)",
      },
    });
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const contentType = response.headers.get("content-type");
    if (!contentType?.startsWith("image/")) {
      throw new Error(`Invalid content type: ${contentType}`);
    }

    return { status: "verified", url: urlValidation.data };
  } catch (error) {
    logger.warn(`[OG-Image] Ignoring unverifiable ${source} image URL`, error);
    return { status: "blocked", reason: "unverifiable-url" };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Main handler for OpenGraph image requests
 *
 * Supported parameters:
 * - url: S3 key, external URL, or domain URL for OpenGraph fetching
 * - assetId: Karakeep asset ID (optional, provides context for better fallbacks)
 * - bookmarkId: Bookmark ID (optional, enables domain fallback for Karakeep assets)
 */
export async function GET(request: NextRequest) {
  preventCaching();
  const requestUrl = new URL(request.url);
  const { searchParams } = requestUrl;
  const url = searchParams.get("url");
  const assetId = searchParams.get("assetId");
  const bookmarkId = searchParams.get("bookmarkId");

  // Get the correct base URL for redirects (not request.url which contains 0.0.0.0 in Docker)
  const baseUrl = getBaseUrl();

  if (!url) {
    logger.warn("[OG-Image] No URL parameter provided");
    const fallbackImage = getDomainFallbackImage("unknown");
    return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), {
      status: 302,
      headers: {
        "Cache-Control": "public, max-age=86400",
      },
    });
  }

  try {
    // Check for invalid URLs early
    if (url.startsWith("undefined") || url === "null" || url === "") {
      logger.warn("[OG-Image] Invalid URL parameter:", url);
      const fallbackImage = getDomainFallbackImage("unknown");
      return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), { status: 302 });
    }

    // Check if it's a relative asset URL like /api/assets/{id}
    if (url.startsWith("/api/assets/")) {
      const relativeAssetId = url.replace("/api/assets/", "");
      logger.info(`[OG-Image] Detected relative asset URL, extracting ID: ${relativeAssetId}`);

      // Validate it's a proper asset ID (UUID format with or without hyphens)
      if (/^[a-f0-9-]{36}$/.test(relativeAssetId) || /^[a-f0-9]{32}$/.test(relativeAssetId)) {
        // Always use API proxy to ensure correct content-type
        return NextResponse.redirect(new URL(url, baseUrl).toString(), { status: 302 });
      } else {
        logger.warn(`[OG-Image] Invalid asset ID format in URL: ${relativeAssetId}`);
        const fallbackImage = getDomainFallbackImage("unknown");
        return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), { status: 302 });
      }
    }

    // Check if it's a Karakeep asset ID (UUID format with or without hyphens)
    if (/^[a-f0-9-]{36}$/.test(url) || /^[a-f0-9]{32}$/.test(url)) {
      logger.info(`[OG-Image] Detected Karakeep asset ID: ${url}`);
      // Always use API proxy to ensure correct content-type
      const assetUrl = `/api/assets/${url}`;
      return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), { status: 302 });
    }

    // More sophisticated URL validation (skip for relative URLs we handle)
    if (!url.startsWith("/")) {
      try {
        if (!URL.canParse(url)) throw new Error("invalid");
      } catch (urlError) {
        logger.warn("[OG-Image] Invalid URL format:", url, urlError);
        const fallbackImage = getDomainFallbackImage("unknown");
        return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), {
          status: 302,
          headers: {
            "Cache-Control": "public, max-age=86400",
          },
        });
      }
    }

    // Check if it's an S3 key (starts with s3:// or is a simple path)
    if (url.startsWith("s3://") || (!url.startsWith("http") && !url.includes("."))) {
      logger.info(`[OG-Image] Detected S3 key: ${url}`);
      const s3Key = url.startsWith("s3://") ? url.slice(5) : url;

      // Check if S3 object exists
      try {
        const { bucket, s3Client } = getS3Context();
        await s3Client.send(
          new HeadObjectCommand({
            Bucket: bucket,
            Key: `${OPENGRAPH_IMAGES_S3_DIR}/${s3Key}`,
          }),
        );

        // Object exists, redirect to S3 URL
        const s3Url = buildCdnUrl(`${OPENGRAPH_IMAGES_S3_DIR}/${s3Key}`, getCdnConfigFromEnv());
        return NextResponse.redirect(s3Url, {
          status: 302,
          headers: {
            "Cache-Control": "public, max-age=604800, stale-while-revalidate=86400",
            ...IMAGE_CDN_CACHE_HEADERS,
          },
        });
      } catch (s3Error) {
        if (!isS3Error(s3Error)) {
          throw s3Error;
        }
        console.warn(`[OG-Image] S3 object unavailable: ${s3Key}`, s3Error);
        const fallbackImage = getDomainFallbackImage("unknown");
        return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), {
          status: 302,
          headers: {
            "Cache-Control": "no-store",
            "CDN-Cache-Control": "no-store",
            "Cloudflare-CDN-Cache-Control": "no-store",
          },
        });
      }
    }

    let fallbackImageData:
      | {
          imageUrl: string | undefined;
          imageAssetId: string | undefined;
          screenshotAssetId: string | undefined;
        }
      | undefined;

    // NEW: Check if we have assetId or bookmarkId parameters for Karakeep priority
    if (assetId || bookmarkId) {
      // If we have an assetId directly, use it
      if (assetId) {
        logger.info(`[OG-Image] Checking Karakeep assetId BEFORE OpenGraph: ${assetId}`);
        // Always use API proxy to ensure correct content-type
        const assetUrl = `/api/assets/${assetId}`;
        return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), { status: 302 });
      } else if (bookmarkId) {
        // If we only have bookmarkId, try to get bookmark data and check Karakeep assets first
        try {
          const { getBookmarkById } = await import("@/lib/db/queries/bookmarks");
          const bookmark = await getBookmarkById(bookmarkId);

          if (bookmark) {
            // PRIORITY: Karakeep bannerImage (imageAssetId) takes precedence over OpenGraph
            if (bookmark.content?.imageAssetId) {
              logger.info(
                `[OG-Priority-KARAKEEP] 🎯 Found Karakeep bannerImage (imageAssetId), using INSTEAD of OpenGraph: ${bookmark.content.imageAssetId}`,
              );
              // Always use API proxy to ensure correct content-type
              const assetUrl = `/api/assets/${bookmark.content.imageAssetId}`;
              return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), {
                status: 302,
              });
            }

            fallbackImageData = {
              imageUrl: bookmark.content?.imageUrl || undefined,
              imageAssetId: bookmark.content?.imageAssetId || undefined,
              screenshotAssetId: bookmark.content?.screenshotAssetId || undefined,
            };
            logger.info(
              `[OG-Image] No Karakeep bannerImage found, proceeding to OpenGraph with fallback data:`,
              fallbackImageData,
            );
          }
        } catch (bookmarkError) {
          logger.error(
            "[OG-Image] Failed to read bookmark for Karakeep priority check:",
            bookmarkError,
          );
        }
      }
    }

    // Check if this is a static image from our own domain
    let ownDomainImageUrl: URL | null = null;

    try {
      const parsedUrl = new URL(url, baseUrl);
      if (
        parsedUrl.hostname === new URL(baseUrl).hostname &&
        parsedUrl.pathname.startsWith(`/images/`)
      ) {
        ownDomainImageUrl = parsedUrl;
      }
    } catch (error) {
      // Invalid URL, treat as not own domain
      logger.warn(`[OG-Image] Invalid URL for own domain check: ${url}`, error);
    }

    if (ownDomainImageUrl) {
      logger.info(`[OG-Image] Detected static image from own domain: ${url}`);
      // For static images from our own domain, redirect directly without processing
      // This prevents self-referencing fetches that cause timeouts
      return NextResponse.redirect(ownDomainImageUrl, {
        status: 302,
        headers: {
          "Cache-Control": "public, max-age=604800, stale-while-revalidate=86400",
          ...IMAGE_CDN_CACHE_HEADERS,
        },
      });
    }

    // If we've reached here, proceed with OpenGraph image fetching
    const domain = getDomainType(url);

    // Cache behavior relies on HTTP cache headers and S3/CDN persistence.

    // Check if S3 image exists
    let s3ImageUrl: string | null = null;
    try {
      const s3Key = `${OPENGRAPH_IMAGES_S3_DIR}/${domain}/${url.replaceAll(/[^a-zA-Z0-9.-]/g, "_")}.webp`;
      const { bucket, s3Client } = getS3Context();
      await s3Client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: s3Key,
        }),
      );

      s3ImageUrl = buildCdnUrl(s3Key, getCdnConfigFromEnv());
      console.log(`[OG-Image] S3 image found: ${s3ImageUrl}`);

      // S3 image found, return immediately.

      return NextResponse.redirect(s3ImageUrl, {
        status: 302,
        headers: {
          "Cache-Control": "public, max-age=604800, stale-while-revalidate=86400",
          ...IMAGE_CDN_CACHE_HEADERS,
        },
      });
    } catch (s3Error) {
      if (!isS3Error(s3Error)) {
        throw s3Error;
      }
      logger.info(
        `[OG-Image] S3 image not found, checking Karakeep fallback before external fetch`,
      );

      // Check for Karakeep fallback BEFORE trying external fetch
      if (fallbackImageData) {
        // Try imageUrl first (this is the Karakeep API response image URL)
        if (fallbackImageData.imageUrl) {
          logger.info(
            `[OG-Image] Using Karakeep imageUrl instead of fetching: ${fallbackImageData.imageUrl}`,
          );
          const verifiedImageUrl = await getVerifiedImageRedirectUrl(
            fallbackImageData.imageUrl,
            "Karakeep fallback",
          );
          if (verifiedImageUrl.status === "verified") {
            return NextResponse.redirect(verifiedImageUrl.url, { status: 302 });
          }
        }

        // Try screenshotAssetId as second option
        if (fallbackImageData.screenshotAssetId) {
          logger.info(
            `[OG-Image] Using Karakeep screenshot instead of fetching: ${fallbackImageData.screenshotAssetId}`,
          );
          // Always use API proxy to ensure correct content-type
          const assetUrl = `/api/assets/${fallbackImageData.screenshotAssetId}`;
          return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), { status: 302 });
        }
      }
    }

    // Validate URL before fetching to prevent SSRF
    const urlValidation = openGraphUrlSchema.safeParse(url);
    if (!urlValidation.success) {
      logger.error(`[OG-Image] Invalid or unsafe URL: ${url}`, urlValidation.error);
      const fallbackImage = getContextualFallbackImage("company", url);
      return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), {
        status: 302,
        headers: {
          "Cache-Control": "public, max-age=86400",
          ...IMAGE_SECURITY_HEADERS,
        },
      });
    }

    // Fetch external image
    logger.info(`[OG-Image] Fetching external image: ${url}`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const response = await fetch(urlValidation.data, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; OpenGraph-Image-Bot/1.0)",
        },
      });

      clearTimeout(timeout);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const contentType = response.headers.get("content-type");
      if (!contentType?.startsWith("image/")) {
        throw new Error(`Invalid content type: ${contentType}`);
      }

      // Schedule background persistence for the image
      const { scheduleImagePersistence } = await import("@/lib/persistence/image-persistence");

      // Generate idempotency key from URL
      const urlHash = url.replaceAll(/[^a-zA-Z0-9.-]/g, "_");
      const idempotencyKey = `og-image-${urlHash}`;

      logger.info(`[OG-Image] 📋 Scheduling background image persistence for: ${url}`);
      scheduleImagePersistence(url, OPENGRAPH_IMAGES_S3_DIR, "OG-Image-API", idempotencyKey, url);

      // For immediate response, return the original URL
      // This avoids blocking the user while image is being processed
      return NextResponse.redirect(url, {
        status: 302,
        headers: {
          "Cache-Control": "public, max-age=3600",
        },
      });
    } catch (fetchError) {
      clearTimeout(timeout);
      logger.error(`[OG-Image] Failed to fetch ${url}:`, fetchError);

      // Check for Karakeep fallback images
      if (fallbackImageData) {
        logger.info("[OG-Image] Checking Karakeep fallback images...");

        // Try imageUrl first
        if (fallbackImageData.imageUrl) {
          logger.info(`[OG-Image] Using Karakeep imageUrl fallback: ${fallbackImageData.imageUrl}`);
          const verifiedImageUrl = await getVerifiedImageRedirectUrl(
            fallbackImageData.imageUrl,
            "Karakeep fallback",
          );
          if (verifiedImageUrl.status === "verified") {
            return NextResponse.redirect(verifiedImageUrl.url, { status: 302 });
          }
        }

        // Try imageAssetId
        if (fallbackImageData.imageAssetId) {
          logger.info(
            `[OG-Image] Using Karakeep imageAssetId fallback: ${fallbackImageData.imageAssetId}`,
          );
          // Always use API proxy to ensure correct content-type
          const assetUrl = `/api/assets/${fallbackImageData.imageAssetId}`;
          return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), { status: 302 });
        }

        // Try screenshotAssetId
        if (fallbackImageData.screenshotAssetId) {
          logger.info(
            `[OG-Image] Using Karakeep screenshotAssetId fallback: ${fallbackImageData.screenshotAssetId}`,
          );
          // Always use API proxy to ensure correct content-type
          const assetUrl = `/api/assets/${fallbackImageData.screenshotAssetId}`;
          return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), { status: 302 });
        }
      }

      // A failure placeholder must not outlive the upstream outage in any cache.
      const fallbackImage = getContextualFallbackImage(domain, url);
      const fallbackUrl = new URL(fallbackImage, baseUrl);
      return NextResponse.redirect(fallbackUrl.toString(), {
        status: 302,
        headers: {
          "Cache-Control": "no-store",
          "CDN-Cache-Control": "no-store",
          "Cloudflare-CDN-Cache-Control": "no-store",
        },
      });
    }
  } catch (error) {
    logger.error("[OG-Image] Unexpected error:", error);
    const fallbackImage = getDomainFallbackImage("unknown");
    return NextResponse.redirect(new URL(fallbackImage, baseUrl).toString(), {
      status: 302,
      headers: {
        "Cache-Control": "no-store",
        "CDN-Cache-Control": "no-store",
        "Cloudflare-CDN-Cache-Control": "no-store",
      },
    });
  }
}

// Domain fallback functions are now imported from lib/opengraph/fallback.ts

// Persistence function is now imported from lib/opengraph/persistence.ts
