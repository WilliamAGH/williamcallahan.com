/**
 * OpenGraph Single-Source Fetch
 *
 * Fetches and parses OpenGraph metadata from one external URL (cached Jina HTML first, then a
 * direct request with a Googlebot retry on 403), persisting images to S3.
 * Retry, circuit breaking and request deduplication live in ./fetch.
 *
 * @module opengraph/fetch-single
 */

import { debug, debugWarn } from "@/lib/utils/debug";
import { envLogger } from "@/lib/utils/env-logger";
import { getMonotonicTime } from "@/lib/utils";
import { stripWwwPrefix } from "@/lib/utils/url-utils";
import { getUnifiedImageService } from "@/lib/services/unified-image-service";
import { getCachedJinaHtml, persistJinaHtmlInBackground } from "@/lib/persistence/jina-cache";
import {
  scheduleImagePersistence,
  persistImageAndGetS3Url,
} from "@/lib/persistence/image-persistence";
import { fetchWithTimeout, getBrowserHeaders } from "@/lib/utils/http-client";
import { incrementAndPersist, waitForPermit } from "@/lib/rate-limiter";
import {
  JINA_FETCH_CONFIG,
  JINA_FETCH_STORE_NAME,
  JINA_FETCH_CONTEXT_ID,
  JINA_FETCH_RATE_LIMIT_STORE_KEY,
  OPENGRAPH_FETCH_CONFIG,
  OPENGRAPH_FETCH_CONTEXT_ID,
  OPENGRAPH_FETCH_STORE_NAME,
  DEFAULT_OPENGRAPH_FETCH_LIMIT_CONFIG,
  OPENGRAPH_IMAGES_S3_DIR,
} from "@/lib/constants";
import { getDomainType, sanitizeOgMetadata } from "@/lib/utils/opengraph-utils";
import {
  ogMetadataSchema,
  type ValidatedKarakeepImageFallback,
  type ValidatedOgMetadata,
} from "@/types/seo/opengraph";
import { extractOpenGraphTags } from "./parser";
import type { OgResult } from "@/types/opengraph";

/** HTTP status codes for fetch result classification */
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_GONE = 410;
const GOOGLEBOT_USER_AGENT =
  "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

/**
 * Persist an image to S3 with explicit error logging on failure.
 * Returns the S3 URL on success, undefined on failure or read-only mode.
 * Per RC1: errors are logged explicitly before fallback, not silently swallowed.
 */
async function tryPersistImageToS3(
  imageUrl: string,
  directory: string,
  context: string,
  idempotencyKey: string,
  pageUrl: string,
): Promise<string | undefined> {
  try {
    const s3Url = await persistImageAndGetS3Url(
      imageUrl,
      directory,
      context,
      idempotencyKey,
      pageUrl,
    );
    if (s3Url) {
      envLogger.log(`${context} persisted to S3`, { s3Url }, { category: "OpenGraph" });
      return s3Url;
    }
    // null means read-only mode - not an error, just skipped
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(
      `[OpenGraph] S3 ${context} persistence failed for ${imageUrl}, keeping original: ${errorMsg}`,
    );
  }
  return undefined;
}

/**
 * Fetches OpenGraph data from a single external source
 *
 * @param url - URL to fetch
 * @param fallbackImageData - Optional Karakeep fallback data
 * @param attempt - Current attempt number for retry logic
 * @param headers - HTTP headers to use for the request
 * @returns Promise resolving to OpenGraph result or special status object
 */
export async function fetchExternalOpenGraph(
  url: string,
  fallbackImageData?: ValidatedKarakeepImageFallback,
): Promise<
  OgResult | { permanentFailure: true; status: number } | { blocked: true; status: number } | null
> {
  const domain = getDomainType(url);
  const imageService = getUnifiedImageService();
  if (imageService.hasDomainFailedTooManyTimes(domain)) {
    debugWarn(
      `[DataAccess/OpenGraph] Skipping ${url} - domain ${domain} has failed too many times`,
    );
    return null;
  }

  let html = "";
  let finalUrl = url;

  // 1. Check for cached Jina HTML in S3 first
  try {
    const cachedHtml = await getCachedJinaHtml(url);
    if (cachedHtml) {
      html = cachedHtml;
    }
  } catch (err) {
    // Log S3 error explicitly, then fall through to live fetch (RC1: no silent degradation)
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error(
      `[OpenGraph] S3 cache read failed for ${url}, falling back to live fetch: ${errorMsg}`,
    );
  }

  if (!html) {
    // 2. If not cached, attempt to use Jina AI Reader if allowed
    if (
      incrementAndPersist(
        JINA_FETCH_STORE_NAME,
        JINA_FETCH_CONTEXT_ID,
        JINA_FETCH_CONFIG,
        JINA_FETCH_RATE_LIMIT_STORE_KEY,
      )
    ) {
      try {
        debug(`[DataAccess/OpenGraph] Attempting to fetch with Jina AI Reader: ${url}`);
        const jinaResponse = await global.fetch(`https://r.jina.ai/${url}`, {
          headers: { "X-Return-Format": "html" },
        });

        if (jinaResponse.ok) {
          html = await jinaResponse.text();
          finalUrl = jinaResponse.url;
          envLogger.log(
            `Fetched HTML via Jina AI Reader`,
            { url, bytes: html.length, finalUrl },
            { category: "OpenGraph" },
          );
          // Persist the successful Jina response to S3 in the background
          persistJinaHtmlInBackground(url, html);
        } else {
          throw new Error(`Jina AI Reader failed with status: ${jinaResponse.status}`);
        }
      } catch (jinaError) {
        debugWarn(`[DataAccess/OpenGraph] Jina AI Reader failed for ${url}:`, jinaError);
        // Fall through to direct fetch
      }
    } else {
      debugWarn(`[DataAccess/OpenGraph] Jina AI fetch skipped due to global rate limit for ${url}`);
    }
  }

  // If Jina fetch was skipped or failed, use direct fetch
  if (!html) {
    debug(`[DataAccess/OpenGraph] Falling back to direct fetch for ${url}`);

    try {
      await waitForPermit(
        OPENGRAPH_FETCH_STORE_NAME,
        OPENGRAPH_FETCH_CONTEXT_ID,
        DEFAULT_OPENGRAPH_FETCH_LIMIT_CONFIG,
      );

      // Use shared fetch utility with timeout and browser headers
      const headers = getBrowserHeaders();
      let response = await fetchWithTimeout(url, {
        timeout: OPENGRAPH_FETCH_CONFIG.TIMEOUT,
        headers,
      });

      if (response.status === HTTP_FORBIDDEN) {
        envLogger.log(
          `Retrying OpenGraph fetch with Googlebot user agent after 403`,
          { url },
          { category: "OpenGraph" },
        );
        response = await fetchWithTimeout(url, {
          timeout: OPENGRAPH_FETCH_CONFIG.TIMEOUT,
          headers: { ...headers, "User-Agent": GOOGLEBOT_USER_AGENT },
        });
      }

      if (response.status === HTTP_NOT_FOUND || response.status === HTTP_GONE) {
        return { permanentFailure: true, status: response.status };
      }
      if (response.status === HTTP_FORBIDDEN) {
        return { blocked: true, status: HTTP_FORBIDDEN };
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      html = await response.text();
      finalUrl = response.url;
      debug(
        `[DataAccess/OpenGraph] Successfully fetched HTML via direct fetch (${html.length} bytes) from: ${url}`,
      );
    } catch (fetchError) {
      imageService.markDomainAsFailed(domain);
      throw fetchError;
    }
  }

  // Common processing logic for HTML from either source
  const ogMetadata = extractOpenGraphTags(html, url, fallbackImageData);
  const sanitizedMetadata = sanitizeOgMetadata(ogMetadata);
  const validationResult = ogMetadataSchema.safeParse(sanitizedMetadata);
  const validatedMetadata: ValidatedOgMetadata = validationResult.success
    ? validationResult.data
    : {
        title: null,
        description: null,
        image: null,
        twitterImage: null,
        site: null,
        type: null,
        profileImage: null,
        bannerImage: null,
        url: null,
        siteName: null,
      };

  // Select the best image from OpenGraph metadata
  // Note: selectBestImage is for bookmark objects with Karakeep content, not raw OpenGraph fetch
  const ogImageValue =
    validatedMetadata.image || validatedMetadata.profileImage || validatedMetadata.twitterImage;
  const bestImageUrl: string | undefined = ogImageValue || undefined;

  // Log what we found
  envLogger.log(
    `Image selection summary`,
    {
      url,
      bestImageUrl: bestImageUrl || null,
      hasFallback: !!fallbackImageData,
      idempotencyKey: fallbackImageData?.idempotencyKey || null,
    },
    { category: "OpenGraph" },
  );

  // Handle image persistence
  let finalImageUrl = bestImageUrl;
  let finalProfileImageUrl = validatedMetadata.profileImage || undefined;
  let finalBannerImageUrl = validatedMetadata.bannerImage || undefined;

  // Check if we're in batch mode (data updater)
  const isBatchMode = process.env.IS_DATA_UPDATER === "true";

  // Persist main OpenGraph image
  if (bestImageUrl && fallbackImageData?.idempotencyKey) {
    if (isBatchMode) {
      // In batch mode, persist synchronously and get S3 URL
      envLogger.log(
        `Batch mode: Persisting image synchronously`,
        { bestImageUrl },
        { category: "OpenGraph" },
      );
      const s3Url = await tryPersistImageToS3(
        bestImageUrl,
        OPENGRAPH_IMAGES_S3_DIR,
        "OpenGraph",
        fallbackImageData.idempotencyKey,
        url,
      );
      if (s3Url) {
        finalImageUrl = s3Url;
      }
    } else {
      // In runtime mode, schedule background persistence
      envLogger.log(
        `Scheduling background image persistence`,
        { bestImageUrl },
        { category: "OpenGraph" },
      );
      scheduleImagePersistence(
        bestImageUrl,
        OPENGRAPH_IMAGES_S3_DIR,
        "OpenGraph",
        fallbackImageData.idempotencyKey,
        url,
      );
    }
  } else {
    if (!bestImageUrl) {
      envLogger.log(
        `No image found to persist`,
        { url, idempotencyKey: fallbackImageData?.idempotencyKey },
        { category: "OpenGraph" },
      );
    } else if (!fallbackImageData?.idempotencyKey) {
      envLogger.log(
        `No idempotencyKey provided, cannot persist image`,
        { url, bestImageUrl },
        { category: "OpenGraph" },
      );
    }
  }

  // Persist profile image if available
  if (validatedMetadata.profileImage && fallbackImageData?.idempotencyKey) {
    const profileImageUrl = validatedMetadata.profileImage;
    envLogger.log(`Found profile image`, { profileImageUrl }, { category: "OpenGraph" });

    // Determine platform-specific directory for better organization
    const hostname = stripWwwPrefix(new URL(url).hostname);
    let profileImageDirectory = "social-avatars";
    if (hostname === "github.com") {
      profileImageDirectory = "social-avatars/github";
    } else if (hostname === "twitter.com" || hostname === "x.com") {
      profileImageDirectory = "social-avatars/twitter";
    } else if (hostname === "linkedin.com") {
      profileImageDirectory = "social-avatars/linkedin";
    } else if (hostname === "bsky.app") {
      profileImageDirectory = "social-avatars/bluesky";
    } else if (hostname === "discord.com") {
      profileImageDirectory = "social-avatars/discord";
    }

    if (isBatchMode) {
      envLogger.log(
        `Batch mode: Persisting profile image`,
        { dir: profileImageDirectory },
        { category: "OpenGraph" },
      );
      const s3ProfileUrl = await tryPersistImageToS3(
        profileImageUrl,
        profileImageDirectory,
        "ProfileImage",
        `profile-${fallbackImageData.idempotencyKey}`,
        url,
      );
      if (s3ProfileUrl) {
        finalProfileImageUrl = s3ProfileUrl;
      }
    } else {
      envLogger.log(
        `Scheduling profile image persistence`,
        { dir: profileImageDirectory },
        { category: "OpenGraph" },
      );
      scheduleImagePersistence(
        profileImageUrl,
        profileImageDirectory,
        "ProfileImage",
        `profile-${fallbackImageData.idempotencyKey}`,
        url,
      );
    }
  }

  // Persist banner image if available
  if (validatedMetadata.bannerImage && fallbackImageData?.idempotencyKey) {
    const bannerImageUrl = validatedMetadata.bannerImage;
    envLogger.log(`Found banner image`, { bannerImageUrl }, { category: "OpenGraph" });

    if (isBatchMode) {
      envLogger.log(`Batch mode: Persisting banner image`, undefined, { category: "OpenGraph" });
      const s3BannerUrl = await tryPersistImageToS3(
        bannerImageUrl,
        "social-banners",
        "BannerImage",
        `banner-${fallbackImageData.idempotencyKey}`,
        url,
      );
      if (s3BannerUrl) {
        finalBannerImageUrl = s3BannerUrl;
      }
    } else {
      envLogger.log(`Scheduling banner image persistence`, undefined, { category: "OpenGraph" });
      scheduleImagePersistence(
        bannerImageUrl,
        "social-banners",
        "BannerImage",
        `banner-${fallbackImageData.idempotencyKey}`,
        url,
      );
    }
  }

  const result: OgResult = {
    url: finalUrl,
    finalUrl: finalUrl !== url ? finalUrl : undefined,
    title: validatedMetadata.title || undefined,
    description: validatedMetadata.description || undefined,
    imageUrl: finalImageUrl || null,
    bannerImageUrl: finalBannerImageUrl || null,
    profileImageUrl: finalProfileImageUrl || null,
    siteName: validatedMetadata.siteName || undefined,
    timestamp: getMonotonicTime(),
    source: "external",
  };

  debug(`[DataAccess/OpenGraph] Extracted metadata for ${url}:`, {
    title: validatedMetadata.title,
    imageUrl: result.imageUrl,
    bannerImageUrl: result.bannerImageUrl,
    profileImageUrl: result.profileImageUrl,
  });

  return result;
}
