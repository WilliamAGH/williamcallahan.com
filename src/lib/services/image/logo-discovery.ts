/**
 * Logo Discovery Utilities
 * @module lib/services/image/logo-discovery
 * @description
 * Functions for discovering existing logos in S3 (hashed and legacy formats).
 * Extracted from unified-image-service for SRP compliance per [CC0k].
 */

import { IMAGE_S3_PATHS } from "@/lib/constants";
import { checkIfS3ObjectExists, listS3Objects, deleteFromS3 } from "@/lib/s3/objects";
import { readBinaryS3, writeBinaryS3 } from "@/lib/s3/binary";
import {
  generateS3Key,
  parseS3Key,
  findUnhashedLogoKey,
  hashAndArchiveManualLogo,
} from "@/lib/utils/hash-utils";
import { getContentTypeFromExtension, IMAGE_EXTENSIONS } from "@/lib/utils/content-type";
import { extractTld } from "@/lib/utils/url-utils";
import logger from "@/lib/utils/logger";
import type { LogoSource } from "@/types/logo";
import type { LogoFetchResult, LogoResultBuilder } from "@/types/cache";

/** Standard logo sources to check when discovering existing logos */
const LOGO_SOURCES: LogoSource[] = ["direct", "google", "duckduckgo", "clearbit"];

/**
 * Search for an existing hashed logo in S3.
 * Checks all combinations of logo sources and image extensions.
 *
 * @param domain - The domain to search logos for
 * @param buildResult - Callback to build the LogoFetchResult
 * @returns LogoFetchResult if found, null otherwise
 */
export async function findExistingHashedLogo(
  domain: string,
  buildResult: LogoResultBuilder,
): Promise<LogoFetchResult | null> {
  const { name, tld } = extractTld(domain);
  if (!tld) return null;
  const domainPrefix = `${IMAGE_S3_PATHS.LOGOS_DIR}/${name.replace(/\./g, "_")}_${tld.replace(/\./g, "_")}_`;
  const existingKeys = new Set(await listS3Objects(domainPrefix));
  if (existingKeys.size === 0) return null;

  for (const source of LOGO_SOURCES) {
    for (const extension of IMAGE_EXTENSIONS) {
      const hashedKey = generateS3Key({
        type: "logo",
        domain,
        source,
        extension,
      });

      if (existingKeys.has(hashedKey)) {
        logger.info(`[LogoDiscovery] Found existing hashed logo: ${hashedKey}`);
        return buildResult(domain, {
          s3Key: hashedKey,
          source,
          contentType: getContentTypeFromExtension(extension),
          isValid: true,
        });
      }
    }
  }
  return null;
}

/**
 * Search for a legacy (non-hashed) logo and optionally migrate it.
 * Legacy logos use old naming conventions without content hashes.
 *
 * @param domain - The domain to search logos for
 * @param isReadOnly - Whether the service is in read-only mode (skip migration)
 * @param buildResult - Callback to build the LogoFetchResult
 * @returns LogoFetchResult if found, null otherwise
 */
export async function findAndMigrateUnhashedLogo(
  domain: string,
  isReadOnly: boolean,
  buildResult: LogoResultBuilder,
): Promise<LogoFetchResult | null> {
  const unhashedKey = await findUnhashedLogoKey(
    domain,
    listS3Objects,
    checkIfS3ObjectExists,
    false,
  );

  if (!unhashedKey) {
    return null;
  }

  logger.info(`[LogoDiscovery] Found existing legacy logo: ${unhashedKey}`);

  // Extract metadata from key
  const parsed = parseS3Key(unhashedKey);
  const source = parsed.source as LogoSource;
  const ext = parsed.extension || "png";
  const contentType = getContentTypeFromExtension(ext);

  let finalKey = unhashedKey;

  // Migrate legacy logo to hashed format if not read-only
  if (!parsed.hash && !isReadOnly) {
    const migrated = await hashAndArchiveManualLogo(domain, {
      listS3Objects,
      readBinaryS3,
      writeBinaryS3,
      deleteFromS3,
      checkIfS3ObjectExists,
      unhashedKey,
      allowListFallback: false,
    });
    if (migrated) {
      finalKey = migrated;
      logger.info(`[LogoDiscovery] Manual logo migrated → ${migrated}`);
    }
  }

  return buildResult(domain, {
    s3Key: finalKey,
    source,
    contentType,
    isValid: true,
  });
}
