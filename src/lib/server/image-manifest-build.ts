/**
 * Image manifest build: lists the logo, OpenGraph and blog image directories in S3
 * and persists the resulting CDN manifests to PostgreSQL.
 */

import * as Sentry from "@sentry/nextjs";
import logger from "@/lib/utils/logger";
import { getMonotonicTime } from "@/lib/utils";
import { IMAGE_S3_PATHS } from "@/lib/constants";
import { writeAllImageManifests } from "@/lib/db/mutations/image-manifests";
import { listS3Objects } from "@/lib/s3/objects";
import { getS3CdnUrl } from "@/lib/utils/cdn-utils";
import type { DataFetchConfig, DataFetchOperationSummary } from "@/types/lib";
import type { LogoManifest } from "@/types/schemas/image-manifest";

/**
 * Build image manifests by listing available images in S3
 * @param _config - Configuration (acknowledged but unused)
 * @returns Promise resolving to operation summary
 */
export async function buildImageManifests(
  config: DataFetchConfig,
): Promise<DataFetchOperationSummary> {
  const startTime = getMonotonicTime();
  void config; // Explicitly mark as unused per project convention
  logger.info("[DataFetchManager] Starting image manifest build...");

  try {
    // List all images in each directory
    const [logos, opengraph, blog] = await Promise.all([
      listS3Objects(IMAGE_S3_PATHS.LOGOS_DIR),
      listS3Objects(IMAGE_S3_PATHS.OPENGRAPH_DIR),
      listS3Objects(IMAGE_S3_PATHS.BLOG_DIR),
    ]);

    // Create manifests with extracted domain/identifier from filenames
    const manifests = {
      logos: createLogoManifest(logos),
      opengraph: createImageManifest(opengraph),
      blog: createImageManifest(blog),
    };

    // Persist manifests to PostgreSQL
    await writeAllImageManifests(manifests);

    const totalImages = logos.length + opengraph.length + blog.length;
    logger.info(
      `[DataFetchManager] Image manifests built successfully. Total images: ${totalImages}`,
    );

    const duration = (getMonotonicTime() - startTime) / 1000;
    return {
      success: true,
      operation: "imageManifests",
      itemsProcessed: totalImages,
      duration,
    };
  } catch (e: unknown) {
    const error = e instanceof Error ? e : new Error(String(e));
    Sentry.captureException?.(error);
    logger.error("[DataFetchManager] Image manifest build failed:", error);
    return {
      success: false,
      operation: "imageManifests",
      error: error.message,
      duration: (getMonotonicTime() - startTime) / 1000,
    };
  }
}

/**
 * Create logo manifest from S3 keys
 * @param s3Keys - Array of S3 keys for logos
 * @returns Manifest object mapping domains to logo info
 */
function createLogoManifest(s3Keys: string[]): LogoManifest {
  const manifest: LogoManifest = {};
  const cdnBase = getS3CdnUrl();

  for (const key of s3Keys) {
    // Detect inverted logos
    const isInverted = key.includes("/inverted/");

    const filename = key.split("/").pop();
    if (!filename) continue;

    if (isInverted) {
      // Expected format: images/logos/inverted/domain.tld.ext
      const domainMatch = filename.match(/^(.+?)\.[^.]+$/);
      if (!domainMatch?.[1]) continue;
      const domain = domainMatch[1];

      if (!manifest[domain]) {
        manifest[domain] = {
          cdnUrl: "", // will be filled when normal variant processed
          originalSource: "unknown",
          invertedCdnUrl: `${cdnBase}/${key}`,
        };
      } else {
        manifest[domain].invertedCdnUrl = `${cdnBase}/${key}`;
      }
      continue;
    }

    // Normal logo path format: images/logos/domain_source_hash.ext
    const match = filename.match(/^(.+?)_([a-f0-9]{8})\.[^.]+$/);
    if (!match?.[1]) continue;

    const beforeHash = match[1];
    const parts = beforeHash.split("_");
    const source = parts.pop() || "unknown";
    const domainParts = parts;
    const MIN_DOMAIN_PARTS = 2;
    if (domainParts.length < MIN_DOMAIN_PARTS) continue;

    const tld = domainParts[domainParts.length - 1];
    const name = domainParts.slice(0, -1).join(".");
    const domain = `${name}.${tld}`;

    const existing = manifest[domain];
    manifest[domain] = {
      cdnUrl: `${cdnBase}/${key}`,
      originalSource: source === "ddg" ? "duckduckgo" : source,
      invertedCdnUrl: existing?.invertedCdnUrl,
    };
  }

  return manifest;
}

/**
 * Create generic image manifest from S3 keys
 * @param s3Keys - Array of S3 keys
 * @returns Array of CDN URLs
 */
function createImageManifest(s3Keys: string[]): string[] {
  const cdnBase = getS3CdnUrl();
  return s3Keys.map((key) => `${cdnBase}/${key}`);
}
