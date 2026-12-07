/**
 * GitHub Activity Storage Module
 *
 * Delegates all persistence to PostgreSQL via Drizzle ORM.
 *
 * @module data-access/github-storage
 */

import { debugLog } from "@/lib/utils/debug";
import {
  readGitHubActivityFromDb,
  readGitHubSummaryFromDb,
  readRepoWeeklyStatsFromDb,
  readAggregatedWeeklyActivityFromDb,
  readGitHubActivityUpdatedAt,
  readPriorYearContributionCacheFromDb,
  readHistoricalRepoInventoryCacheFromDb,
  readGitHubRateLimitCooldownFromDb,
} from "@/lib/db/queries/github-activity";
import {
  writeGitHubActivityRefreshToDb,
  writeRepoWeeklyStatsToDb,
  writePriorYearContributionCacheToDb,
  writeHistoricalRepoInventoryCacheToDb,
  writeGitHubRateLimitCooldownToDb,
} from "@/lib/db/mutations/github-activity";
import {
  GITHUB_ACTIVITY_WRITE_INTENTS,
  aggregatedWeeklyActivityArraySchema,
  gitHubActivityApiResponseSchema,
  gitHubActivitySummarySchema,
  githubRateLimitCooldownSchema,
  priorYearContributionCacheSchema,
} from "@/types/schemas/github-storage";
import type {
  AggregatedWeeklyActivity,
  GitHubActivityApiResponse,
  GitHubActivitySummary,
  GitHubActivityWriteIntent,
  GitHubRateLimitCooldown,
  PriorYearContributionCache,
  RepoWeeklyStatCache,
} from "@/types/schemas/github-storage";
import {
  historicalRepoInventoryCacheSchema,
  type HistoricalRepoInventoryCache,
} from "@/types/github";

/**
 * Read GitHub activity data from the database.
 * All activity data lives in a single DB row keyed by ("activity", "global").
 */
export async function readGitHubActivityRecord(): Promise<GitHubActivityApiResponse | null> {
  const activityRecord = await readGitHubActivityFromDb();
  if (!activityRecord) {
    debugLog("No GitHub activity data found in database", "warn");
  }
  return activityRecord;
}

/** Validate and atomically persist every public record produced by one GitHub refresh. */
export async function writeGitHubActivityRefreshRecord(
  activity: GitHubActivityApiResponse,
  summary: GitHubActivitySummary,
  aggregatedActivity: AggregatedWeeklyActivity[],
  intent: GitHubActivityWriteIntent = GITHUB_ACTIVITY_WRITE_INTENTS.PRESERVE_HEALTHY_ACTIVITY,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  return writeGitHubActivityRefreshToDb(
    gitHubActivityApiResponseSchema.parse(activity),
    gitHubActivitySummarySchema.parse(summary),
    aggregatedWeeklyActivityArraySchema.parse(aggregatedActivity),
    intent,
    signal,
  );
}

/**
 * Read GitHub activity summary from the database.
 */
export async function readGitHubSummaryRecord(): Promise<GitHubActivitySummary | null> {
  return readGitHubSummaryFromDb();
}

/**
 * Read repository weekly stats cache from the database.
 */
export async function readRepoWeeklyStatsRecord(
  repoOwner: string,
  repoName: string,
): Promise<RepoWeeklyStatCache | null> {
  return readRepoWeeklyStatsFromDb(repoOwner, repoName);
}

/**
 * Write repository weekly stats cache to the database.
 */
export async function writeRepoWeeklyStatsRecord(
  repoOwner: string,
  repoName: string,
  cache: RepoWeeklyStatCache,
): Promise<boolean> {
  return writeRepoWeeklyStatsToDb(repoOwner, repoName, cache);
}

/**
 * Read aggregated weekly activity from the database.
 */
export async function readAggregatedWeeklyActivityRecord(): Promise<
  AggregatedWeeklyActivity[] | null
> {
  return readAggregatedWeeklyActivityFromDb();
}

/**
 * Get metadata for GitHub activity data.
 * Returns the updatedAt timestamp from the database row.
 */
export async function getGitHubActivityMetadata(): Promise<{ lastModified?: Date } | null> {
  const updatedAt = await readGitHubActivityUpdatedAt("activity");
  if (updatedAt === null) {
    return null;
  }

  return { lastModified: new Date(updatedAt) };
}

/**
 * Read immutable completed prior-year contribution calendar cache.
 */
export async function readPriorYearContributionCache(
  username: string,
): Promise<PriorYearContributionCache | null> {
  return readPriorYearContributionCacheFromDb(username);
}

/**
 * Write immutable completed prior-year contribution calendar cache.
 */
export async function writePriorYearContributionCache(
  username: string,
  cache: PriorYearContributionCache,
): Promise<void> {
  const parsed = priorYearContributionCacheSchema.safeParse(cache);
  if (!parsed.success) {
    throw new Error(`Invalid prior-year contribution cache: ${parsed.error.message}`);
  }
  await writePriorYearContributionCacheToDb(username, parsed.data);
}

/**
 * Read cached historical repository discovery inventory.
 */
export async function readHistoricalRepoInventoryCache(
  username: string,
): Promise<HistoricalRepoInventoryCache | null> {
  return readHistoricalRepoInventoryCacheFromDb(username);
}

/**
 * Write cached historical repository discovery inventory.
 */
export async function writeHistoricalRepoInventoryCache(
  username: string,
  cache: HistoricalRepoInventoryCache,
): Promise<void> {
  const parsed = historicalRepoInventoryCacheSchema.safeParse(cache);
  if (!parsed.success) {
    throw new Error(`Invalid historical repository inventory cache: ${parsed.error.message}`);
  }
  await writeHistoricalRepoInventoryCacheToDb(username, parsed.data);
}

/**
 * Read active persisted GitHub API rate-limit cooldown.
 */
export async function readGitHubRateLimitCooldown(): Promise<GitHubRateLimitCooldown | null> {
  return readGitHubRateLimitCooldownFromDb();
}

/**
 * Persist GitHub API rate-limit cooldown across processes and restarts.
 */
export async function writeGitHubRateLimitCooldown(
  cooldown: GitHubRateLimitCooldown,
): Promise<void> {
  const parsed = githubRateLimitCooldownSchema.safeParse(cooldown);
  if (!parsed.success) {
    throw new Error(`Invalid GitHub rate-limit cooldown: ${parsed.error.message}`);
  }
  await writeGitHubRateLimitCooldownToDb(parsed.data);
}
