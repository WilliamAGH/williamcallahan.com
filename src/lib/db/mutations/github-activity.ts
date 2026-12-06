import { and, eq, sql } from "drizzle-orm";
import { assertDatabaseWriteAllowed, db } from "@/lib/db/connection";
import {
  githubActivityStore,
  GITHUB_ACTIVITY_DATA_TYPES,
  GITHUB_ACTIVITY_GLOBAL_QUALIFIER,
} from "@/lib/db/schema/github-activity";
import {
  readGitHubActivityRefreshPreconditionFromDb,
  readGitHubSummaryFromDb,
  readAggregatedWeeklyActivityFromDb,
} from "@/lib/db/queries/github-activity";
import { debugLog } from "@/lib/utils/debug";
import {
  GITHUB_ACTIVITY_WRITE_INTENTS,
  type AggregatedWeeklyActivity,
  type GitHubActivityApiResponse,
  type GitHubActivitySegment,
  type GitHubActivitySummary,
  type GitHubActivityWriteIntent,
  type GitHubRateLimitCooldown,
  type PriorYearContributionCache,
  type RepoWeeklyStatCache,
} from "@/types/schemas/github-storage";
import type { HistoricalRepoInventoryCache } from "@/types/github";

const GITHUB_ACTIVITY_REFRESH_LOCK = "github-activity-refresh-global";

/**
 * Upsert a document into the github_activity_store table.
 */
async function upsertDocument(
  dataType: (typeof GITHUB_ACTIVITY_DATA_TYPES)[number],
  qualifier: string,
  payload: unknown,
): Promise<void> {
  const updatedAt = Date.now();

  await db
    .insert(githubActivityStore)
    .values({ dataType, qualifier, payload, updatedAt })
    .onConflictDoUpdate({
      target: [githubActivityStore.dataType, githubActivityStore.qualifier],
      set: { payload, updatedAt },
    });
}

// ---------------------------------------------------------------------------
// Non-degrading write logic (moved from github-storage.ts)
// ---------------------------------------------------------------------------

/** Classify dataset quality to protect against overwriting healthy data with empty/incomplete results. */
const classifyDataset = (d: GitHubActivityApiResponse | null | undefined) => {
  if (!d) {
    return {
      hasData: false,
      hasCount: false,
      contributions: -1,
      isEmpty: true,
      isIncomplete: true,
    };
  }

  const ty = d.trailingYearData;
  const hasData = Array.isArray(ty?.data) && (ty?.data?.length ?? 0) > 0;
  const hasCount = typeof ty?.totalContributions === "number" && ty.totalContributions >= 0;
  const contributions = ty?.totalContributions ?? -1;
  const isDataComplete = ty?.dataComplete;

  const isEmpty = !hasData && contributions <= 0;
  // Calendar counts are complete even while independent repository LOC stats are pending.
  const isIncomplete =
    !hasData || !hasCount || !(isDataComplete || ty.contributionCountSource === "github-calendar");

  return { hasData, hasCount, contributions, isEmpty, isIncomplete, isComplete: !isIncomplete };
};

/** Apply non-degrading protection to an activity row read under the refresh transaction lock. */
function canPublishGitHubActivity(
  data: GitHubActivityApiResponse,
  intent: GitHubActivityWriteIntent,
  existing: GitHubActivityApiResponse | null,
): boolean {
  const newQ = classifyDataset(data);
  const replacesEmptyCurrentRepositorySet =
    intent === GITHUB_ACTIVITY_WRITE_INTENTS.REPLACE_EMPTY_CURRENT_REPOSITORY_SET;
  const isCompleteZeroSegment = (segment: GitHubActivitySegment): boolean =>
    segment.data.length === 0 &&
    segment.totalContributions === 0 &&
    segment.linesAdded === 0 &&
    segment.linesRemoved === 0 &&
    segment.dataComplete &&
    segment.allPriorYearCommits === undefined;
  const isExplicitEmptyCurrentRepositorySet =
    isCompleteZeroSegment(data.trailingYearData) &&
    isCompleteZeroSegment(data.cumulativeAllTimeData);

  if (replacesEmptyCurrentRepositorySet && !isExplicitEmptyCurrentRepositorySet) {
    throw new Error(
      "An empty-current-repository-set write must contain complete, zero-contribution activity data.",
    );
  }

  if (!replacesEmptyCurrentRepositorySet && newQ.isIncomplete) {
    const existingQ = classifyDataset(existing);
    const existingIsHealthy = !!existing && !existingQ.isEmpty;

    if (existingIsHealthy) {
      if (existingQ.isComplete) {
        debugLog("Non-degrading write: Preserving complete GitHub activity dataset", "warn", {
          newCount: Math.max(0, newQ.contributions),
        });
        return false;
      }

      const existingContributions = Math.max(0, existingQ.contributions);
      const newContributions = Math.max(0, newQ.contributions);
      if (newContributions <= existingContributions) {
        debugLog("Non-degrading write: Preserving existing dataset with more data", "warn", {
          existingCount: existingContributions,
          newCount: newContributions,
        });
        return false;
      }

      debugLog("Writing new data despite incomplete flag - has more contributions", "info", {
        oldCount: existingContributions,
        newCount: newContributions,
      });
    }
  }

  return true;
}

/** Persist the refresh's public activity, summary, and aggregate as one database commit. */
export async function writeGitHubActivityRefreshToDb(
  activity: GitHubActivityApiResponse,
  summary: GitHubActivitySummary,
  aggregatedActivity: AggregatedWeeklyActivity[],
  intent: GitHubActivityWriteIntent,
  signal?: AbortSignal,
): Promise<boolean> {
  assertDatabaseWriteAllowed("writeGitHubActivityRefreshToDb");
  signal?.throwIfAborted();
  const published = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${GITHUB_ACTIVITY_REFRESH_LOCK}))`);
    signal?.throwIfAborted();
    const existingActivity = await readGitHubActivityRefreshPreconditionFromDb(tx);
    signal?.throwIfAborted();
    if (!canPublishGitHubActivity(activity, intent, existingActivity)) {
      return false;
    }

    if (!activity.cumulativeAllTimeData.dataComplete && existingActivity) {
      const [previousSummary, previousAggregate] = await Promise.all([
        readGitHubSummaryFromDb(tx),
        readAggregatedWeeklyActivityFromDb(tx),
      ]);
      if (previousSummary && previousAggregate) {
        // Publish fresh calendars without replacing a coherent LOC snapshot with missing repos.
        for (const segment of ["trailingYearData", "cumulativeAllTimeData"] as const) {
          activity[segment] = {
            ...activity[segment],
            linesAdded: existingActivity[segment].linesAdded,
            linesRemoved: existingActivity[segment].linesRemoved,
          };
        }
        activity.cumulativeAllTimeData.allPriorYearCommits =
          existingActivity.cumulativeAllTimeData.allPriorYearCommits;
        summary = {
          ...previousSummary,
          totalContributions: summary.totalContributions,
          lastUpdatedAtPacific: summary.lastUpdatedAtPacific,
          dataComplete: false,
        };
        aggregatedActivity = previousAggregate;
      }
    }

    const updatedAt = Date.now();
    signal?.throwIfAborted();
    await tx
      .insert(githubActivityStore)
      .values([
        {
          dataType: "activity",
          qualifier: GITHUB_ACTIVITY_GLOBAL_QUALIFIER,
          payload: activity,
          updatedAt,
        },
        {
          dataType: "summary",
          qualifier: GITHUB_ACTIVITY_GLOBAL_QUALIFIER,
          payload: summary,
          updatedAt,
        },
        {
          dataType: "aggregated-weekly",
          qualifier: GITHUB_ACTIVITY_GLOBAL_QUALIFIER,
          payload: aggregatedActivity,
          updatedAt,
        },
      ])
      .onConflictDoUpdate({
        target: [githubActivityStore.dataType, githubActivityStore.qualifier],
        set: { payload: sql`excluded.payload`, updatedAt },
      });
    signal?.throwIfAborted();
    return true;
  });
  if (published) {
    debugLog("Successfully wrote the GitHub activity refresh to DB", "info");
  }
  return published;
}

/**
 * Write per-repo weekly stats cache to PostgreSQL.
 */
export async function writeRepoWeeklyStatsToDb(
  owner: string,
  repo: string,
  cache: RepoWeeklyStatCache,
): Promise<boolean> {
  assertDatabaseWriteAllowed("writeRepoWeeklyStatsToDb");

  const qualifier = `${owner}/${repo}`;
  await upsertDocument("repo-weekly-stats", qualifier, cache);
  debugLog("Successfully wrote repo weekly stats to DB", "info", { qualifier });
  return true;
}

/**
 * Write the CSV checksum for a repo to the csv-checksum row.
 * Uses upsert so the row is created on first write.
 */
export async function writeRepoCsvChecksumToDb(
  owner: string,
  repo: string,
  checksum: string,
): Promise<void> {
  assertDatabaseWriteAllowed("writeRepoCsvChecksumToDb");

  const qualifier = `${owner}/${repo}`;
  const updatedAt = Date.now();

  await db
    .insert(githubActivityStore)
    .values({
      dataType: "csv-checksum",
      qualifier,
      payload: { checksum },
      checksum,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [githubActivityStore.dataType, githubActivityStore.qualifier],
      set: { payload: { checksum }, checksum, updatedAt },
    });
}

/**
 * Delete a per-repo weekly stats entry.
 */
export async function deleteRepoWeeklyStatsFromDb(owner: string, repo: string): Promise<void> {
  assertDatabaseWriteAllowed("deleteRepoWeeklyStatsFromDb");

  const qualifier = `${owner}/${repo}`;
  await db
    .delete(githubActivityStore)
    .where(
      and(
        eq(githubActivityStore.dataType, "repo-weekly-stats"),
        eq(githubActivityStore.qualifier, qualifier),
      ),
    );
}

/**
 * Persist completed prior-year contribution calendar totals for a GitHub user.
 */
export async function writePriorYearContributionCacheToDb(
  username: string,
  cache: PriorYearContributionCache,
): Promise<void> {
  assertDatabaseWriteAllowed("writePriorYearContributionCacheToDb");
  await upsertDocument("prior-year-contributions", username.toLowerCase(), cache);
}

/**
 * Persist completed historical repository inventory cache for a GitHub user.
 */
export async function writeHistoricalRepoInventoryCacheToDb(
  username: string,
  cache: HistoricalRepoInventoryCache,
): Promise<void> {
  assertDatabaseWriteAllowed("writeHistoricalRepoInventoryCacheToDb");
  await upsertDocument("historical-repo-inventory", username.toLowerCase(), cache);
}

/**
 * Persist global GitHub API rate-limit cooldown window.
 */
export async function writeGitHubRateLimitCooldownToDb(
  cooldown: GitHubRateLimitCooldown,
): Promise<void> {
  assertDatabaseWriteAllowed("writeGitHubRateLimitCooldownToDb");
  await upsertDocument("rate-limit-cooldown", GITHUB_ACTIVITY_GLOBAL_QUALIFIER, cooldown);
}
