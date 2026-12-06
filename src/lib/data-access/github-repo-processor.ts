/**
 * Single repository stats processor
 * @module data-access/github-repo-processor
 */

import { debug } from "@/lib/utils/debug";
import { unixToDate } from "@/lib/utils/date-format";
import { createCategorizedError } from "@/lib/utils/error-utils";
import { filterContributorStats } from "./github-processing";
import {
  fetchContributorStats,
  GitHubContributorStatsPendingError,
  GitHubContributorStatsRateLimitError,
  GitHubContributorStatsUnavailableError,
} from "./github-api";
import { readRepoWeeklyStatsRecord, writeRepoWeeklyStatsRecord } from "./github-storage";
import type { GitHubRateLimitTracker, GitHubContributorStatsRequestOptions } from "@/types/github";
import type { RepoRawWeeklyStat, RepoWeeklyStatCache } from "@/types/schemas/github-storage";
import {
  isErrorOrPendingStatus,
  type SingleRepoProcessingInput,
  type SingleRepoProcessingResult,
} from "@/types/features/github-processing";

function sortWeeklyStats(stats: RepoRawWeeklyStat[]): RepoRawWeeklyStat[] {
  return stats.toSorted((a, b) => a.w - b.w);
}

function getUsableCachedStats(
  cachedRecord: RepoWeeklyStatCache | null,
): RepoRawWeeklyStat[] | null {
  if (!cachedRecord || !Array.isArray(cachedRecord.stats) || cachedRecord.stats.length === 0) {
    return null;
  }
  return sortWeeklyStats(cachedRecord.stats);
}

function isUsableCachedOutcome(cachedRecord: RepoWeeklyStatCache | null): boolean {
  if (!cachedRecord) return false;
  return (
    (cachedRecord.status === "complete" && cachedRecord.stats.length > 0) ||
    cachedRecord.status === "empty_no_user_contribs"
  );
}

async function fetchRepoStats(
  repoOwner: string,
  repoName: string,
  githubRepoOwner: string,
  signal?: AbortSignal,
  requestConfig?: {
    etag?: string;
    rateLimitTracker?: GitHubRateLimitTracker;
  },
): Promise<{
  stats: RepoRawWeeklyStat[];
  status: RepoWeeklyStatCache["status"];
  notModified: boolean;
  etag?: string | null;
}> {
  let notModified = false;
  let capturedEtag: string | null | undefined;
  const requestOptions: GitHubContributorStatsRequestOptions = {
    ...(requestConfig?.etag ? { etag: requestConfig.etag } : {}),
    ...(requestConfig?.rateLimitTracker
      ? { rateLimitTracker: requestConfig.rateLimitTracker }
      : {}),
    onEtag: (etag) => {
      capturedEtag = etag;
    },
    onNotModified: (etag) => {
      notModified = true;
      capturedEtag = etag;
    },
  };
  const contributors = await fetchContributorStats(
    repoOwner,
    repoName,
    githubRepoOwner,
    signal,
    requestOptions,
  );
  if (notModified) {
    return {
      stats: [],
      status: "complete",
      notModified: true,
      etag: capturedEtag,
    };
  }

  const ownerStats = filterContributorStats(contributors, githubRepoOwner);

  if (!ownerStats?.weeks?.length) {
    return {
      stats: [],
      status: "empty_no_user_contribs",
      notModified: false,
      etag: capturedEtag,
    };
  }

  const userStats = ownerStats.weeks.map((w: RepoRawWeeklyStat) => ({
    w: w.w,
    a: w.a,
    d: w.d,
    c: w.c,
  }));
  return {
    stats: sortWeeklyStats(userStats),
    status: "complete",
    notModified: false,
    etag: capturedEtag,
  };
}

function filterValidStats(stats: RepoRawWeeklyStat[]): Required<RepoRawWeeklyStat>[] {
  return stats.filter(
    (stat): stat is Required<RepoRawWeeklyStat> =>
      typeof stat.w === "number" &&
      typeof stat.a === "number" &&
      typeof stat.d === "number" &&
      typeof stat.c === "number",
  );
}

function accumulateWeeklyStats(
  stats: RepoRawWeeklyStat[],
  trailingYearFromDate: Date,
  now: Date,
): {
  yearAdded: number;
  yearRemoved: number;
  olderCommits: number;
  olderAdded: number;
  olderRemoved: number;
} {
  let yearAdded = 0;
  let yearRemoved = 0;
  let olderCommits = 0;
  let olderAdded = 0;
  let olderRemoved = 0;

  for (const week of stats) {
    const weekDate = unixToDate(week.w);
    if (weekDate >= trailingYearFromDate && weekDate <= now) {
      yearAdded += week.a || 0;
      yearRemoved += week.d || 0;
    } else if (weekDate < trailingYearFromDate) {
      olderCommits += week.c || 0;
      olderAdded += week.a || 0;
      olderRemoved += week.d || 0;
    }
  }

  return { yearAdded, yearRemoved, olderCommits, olderAdded, olderRemoved };
}

export async function processSingleRepository(
  {
    repo,
    githubRepoOwner,
    trailingYearFromDate,
    now,
    rateLimitTracker,
    onNetworkFetch,
  }: SingleRepoProcessingInput,
  signal?: AbortSignal,
): Promise<SingleRepoProcessingResult> {
  signal?.throwIfAborted();
  const repoOwner = repo.owner.login;
  const repoName = repo.name;
  const cachedRecord = await readRepoWeeklyStatsRecord(repoOwner, repoName);
  const cachedUsable = isUsableCachedOutcome(cachedRecord);

  let stats: RepoRawWeeklyStat[] = [];
  let status: RepoWeeklyStatCache["status"] = "fetch_error";
  let dataComplete = true;

  if (cachedUsable && cachedRecord && repo.pushedAt && cachedRecord.pushedAt === repo.pushedAt) {
    stats = sortWeeklyStats(cachedRecord.stats);
    status = cachedRecord.status;
    debug(`[GitHub-Repo] Skipping unchanged repository ${repoOwner}/${repoName}`);
  } else if (rateLimitTracker?.isRateLimited()) {
    status = "pending_rate_limit";
    dataComplete = false;
    const dbCache = getUsableCachedStats(cachedRecord);
    if (dbCache) {
      debug(`[GitHub-Repo] Using DB cache for ${repoOwner}/${repoName}`);
      stats = dbCache;
    }
  } else {
    try {
      onNetworkFetch?.();
      const result = await fetchRepoStats(repoOwner, repoName, githubRepoOwner, signal, {
        etag: cachedUsable ? (cachedRecord?.etag ?? undefined) : undefined,
        rateLimitTracker,
      });

      if (result.notModified && cachedRecord) {
        stats = sortWeeklyStats(cachedRecord.stats);
        status = cachedRecord.status;
        const resolvedPushedAt = repo.pushedAt ?? cachedRecord.pushedAt ?? undefined;
        const resolvedEtag = result.etag ?? cachedRecord.etag ?? undefined;
        const metadataChanged =
          (repo.pushedAt !== undefined && repo.pushedAt !== cachedRecord.pushedAt) ||
          (result.etag !== undefined && result.etag !== null && result.etag !== cachedRecord.etag);
        if (metadataChanged) {
          signal?.throwIfAborted();
          await writeRepoWeeklyStatsRecord(repoOwner, repoName, {
            repoOwnerLogin: repoOwner,
            repoName,
            lastFetched: now.toISOString(),
            status,
            stats: filterValidStats(stats),
            ...(resolvedPushedAt ? { pushedAt: resolvedPushedAt } : {}),
            ...(resolvedEtag ? { etag: resolvedEtag } : {}),
          });
        }
      } else {
        stats = result.stats;
        status = result.status;

        if (isErrorOrPendingStatus(status)) {
          console.warn(`[GitHub-Repo] No data for ${repoOwner}/${repoName} (status: ${status})`);
          dataComplete = false;
        } else {
          const validStats = filterValidStats(stats);
          signal?.throwIfAborted();
          await writeRepoWeeklyStatsRecord(repoOwner, repoName, {
            repoOwnerLogin: repoOwner,
            repoName,
            lastFetched: now.toISOString(),
            status,
            stats: validStats,
            ...(repo.pushedAt ? { pushedAt: repo.pushedAt } : {}),
            ...(result.etag ? { etag: result.etag } : {}),
          });
        }
      }
    } catch (error: unknown) {
      signal?.throwIfAborted();
      if (error instanceof GitHubContributorStatsPendingError) {
        status = "pending_202_from_api";
        dataComplete = false;
        console.info(`[GitHub-Repo] Stats generating for ${repoOwner}/${repoName}`);
      } else if (error instanceof GitHubContributorStatsRateLimitError) {
        status = "pending_rate_limit";
        dataComplete = false;
        rateLimitTracker?.recordRateLimit("rest", error.resetAtMs);
        console.info(`[GitHub-Repo] Rate limited for ${repoOwner}/${repoName}`);
      } else if (error instanceof GitHubContributorStatsUnavailableError) {
        status = "fetch_error";
        dataComplete = false;
        console.info(
          `[GitHub-Repo] LOC unavailable for ${repoOwner}/${repoName}; retaining cached statistics if present (GitHub 10,000-commit limit)`,
        );
      } else {
        const categorized = createCategorizedError(error, "github");
        console.warn(`[GitHub-Repo] Error for ${repoOwner}/${repoName}:`, categorized.message);
        status = "fetch_error";
        dataComplete = false;
      }
      const dbCache = getUsableCachedStats(cachedRecord);
      if (dbCache) {
        debug(`[GitHub-Repo] Using DB cache for ${repoOwner}/${repoName}`);
        stats = dbCache;
      }
    }
  }
  signal?.throwIfAborted();

  const accumulated = accumulateWeeklyStats(stats, trailingYearFromDate, now);
  const hasAllTimeData = stats.length > 0;

  let allTimeLinesAdded = 0;
  let allTimeLinesRemoved = 0;
  if (hasAllTimeData) {
    for (const week of stats) {
      allTimeLinesAdded += week.a || 0;
      allTimeLinesRemoved += week.d || 0;
    }
  }

  return {
    yearLinesAdded: accumulated.yearAdded,
    yearLinesRemoved: accumulated.yearRemoved,
    allTimeLinesAdded,
    allTimeLinesRemoved,
    olderThanYearCommits: accumulated.olderCommits,
    olderThanYearLinesAdded: accumulated.olderAdded,
    olderThanYearLinesRemoved: accumulated.olderRemoved,
    dataComplete,
    hasAllTimeData,
  };
}
