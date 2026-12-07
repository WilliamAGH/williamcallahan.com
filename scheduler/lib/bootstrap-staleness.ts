/**
 * Bootstrap Staleness Evaluator
 *
 * Inspects PostgreSQL dataset freshness timestamps on scheduler startup (`--bootstrap`)
 * so container restarts only refresh genuinely stale datasets and respect persisted
 * GitHub API rate-limit cooldowns instead of unconditionally burning upstream quota.
 *
 * @module scheduler/bootstrap-staleness
 */

import type { Sql } from "postgres";
import { DATA_UPDATER_FLAGS } from "@/lib/constants/cli-flags";
import { githubRateLimitCooldownSchema } from "@/types/schemas/github-storage";
import type {
  BootstrapDatasetFreshnessSnapshot,
  BootstrapFreshnessProbe,
  BootstrapUpdatePlan,
} from "@/types/batch-processing";
import type { DataUpdaterFlag } from "@/types/lib";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const BOOTSTRAP_PROBE_CONNECT_TIMEOUT_SECONDS = 3;

export const BOOTSTRAP_MAX_AGE_MS = {
  bookmarks: 2 * HOUR_MS,
  books: DAY_MS,
  github: DAY_MS,
  logos: 7 * DAY_MS,
  searchIndexes: DAY_MS,
} as const;

const ALL_BOOTSTRAP_FLAGS: readonly DataUpdaterFlag[] = [
  DATA_UPDATER_FLAGS.BOOKMARKS,
  DATA_UPDATER_FLAGS.BOOKS,
  DATA_UPDATER_FLAGS.LOGOS,
  DATA_UPDATER_FLAGS.GITHUB,
  DATA_UPDATER_FLAGS.SEARCH_INDEXES,
];

function createFullBootstrapPlan(): BootstrapUpdatePlan {
  return {
    flagsToRun: [...ALL_BOOTSTRAP_FLAGS],
    allStale: true,
    allFresh: false,
    skippedReasons: [],
  };
}

function isTimestampStale(updatedAtMs: number | null, maxAgeMs: number, nowMs: number): boolean {
  if (updatedAtMs === null) return true;
  return nowMs - updatedAtMs >= maxAgeMs;
}

function toTimestampMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Pure staleness planner for bootstrap dataset flags.
 */
export function selectBootstrapStaleFlags(
  snapshot: BootstrapDatasetFreshnessSnapshot,
  nowMs = Date.now(),
  force = false,
): BootstrapUpdatePlan {
  if (force) {
    return createFullBootstrapPlan();
  }

  const flagsToRun: DataUpdaterFlag[] = [];
  const skippedReasons: string[] = [];

  if (isTimestampStale(snapshot.bookmarksFetchedAt, BOOTSTRAP_MAX_AGE_MS.bookmarks, nowMs)) {
    flagsToRun.push(DATA_UPDATER_FLAGS.BOOKMARKS);
  } else {
    skippedReasons.push("bookmarks:fresh");
  }

  if (isTimestampStale(snapshot.booksUpdatedAt, BOOTSTRAP_MAX_AGE_MS.books, nowMs)) {
    flagsToRun.push(DATA_UPDATER_FLAGS.BOOKS);
  } else {
    skippedReasons.push("books:fresh");
  }

  if (isTimestampStale(snapshot.logosUpdatedAt, BOOTSTRAP_MAX_AGE_MS.logos, nowMs)) {
    flagsToRun.push(DATA_UPDATER_FLAGS.LOGOS);
  } else {
    skippedReasons.push("logos:fresh");
  }

  const cooldownActive =
    snapshot.githubCooldownResetAtMs !== null && snapshot.githubCooldownResetAtMs > nowMs;
  if (cooldownActive) {
    skippedReasons.push("github:rate-limit-cooldown");
  } else if (isTimestampStale(snapshot.githubUpdatedAt, BOOTSTRAP_MAX_AGE_MS.github, nowMs)) {
    flagsToRun.push(DATA_UPDATER_FLAGS.GITHUB);
  } else {
    skippedReasons.push("github:fresh");
  }

  if (
    isTimestampStale(snapshot.searchIndexesUpdatedAt, BOOTSTRAP_MAX_AGE_MS.searchIndexes, nowMs)
  ) {
    flagsToRun.push(DATA_UPDATER_FLAGS.SEARCH_INDEXES);
  } else {
    skippedReasons.push("search-indexes:fresh");
  }

  return {
    flagsToRun,
    allStale: flagsToRun.length === ALL_BOOTSTRAP_FLAGS.length && skippedReasons.length === 0,
    allFresh: flagsToRun.length === 0,
    skippedReasons,
  };
}

/**
 * Query PostgreSQL dataset freshness timestamps and return a bootstrap execution plan.
 * Fails open to a full refresh when DATABASE_URL is absent or the probe cannot query Postgres.
 */
export async function resolveBootstrapUpdatePlan(force = false): Promise<BootstrapUpdatePlan> {
  if (force) {
    return createFullBootstrapPlan();
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.warn("[Scheduler] [Bootstrap] DATABASE_URL missing; running full bootstrap update");
    return createFullBootstrapPlan();
  }

  let sqlClient: Sql | undefined;
  try {
    const { default: postgres } = await import("postgres");
    sqlClient = postgres(databaseUrl, {
      max: 1,
      connect_timeout: BOOTSTRAP_PROBE_CONNECT_TIMEOUT_SECONDS,
      ssl: "require",
    });

    const rows = await sqlClient<BootstrapFreshnessProbe[]>`
      SELECT
        (SELECT last_fetched_at FROM bookmark_index_state WHERE id = 'global' LIMIT 1) AS bookmarks_fetched_at,
        (SELECT updated_at FROM books_latest WHERE id = 'current' LIMIT 1) AS books_updated_at,
        (SELECT updated_at FROM image_manifests WHERE manifest_type = 'logos' LIMIT 1) AS logos_updated_at,
        (SELECT updated_at FROM search_index_artifacts WHERE domain = 'build-metadata' LIMIT 1) AS search_indexes_updated_at,
        (SELECT updated_at FROM github_activity_store WHERE data_type = 'activity' AND qualifier = 'global' LIMIT 1) AS github_updated_at,
        (SELECT payload FROM github_activity_store WHERE data_type = 'rate-limit-cooldown' AND qualifier = 'global' LIMIT 1) AS github_cooldown_payload
    `;
    const row = rows[0];
    const parsedCooldown = githubRateLimitCooldownSchema.safeParse(row?.github_cooldown_payload);

    return selectBootstrapStaleFlags({
      bookmarksFetchedAt: toTimestampMs(row?.bookmarks_fetched_at),
      booksUpdatedAt: toTimestampMs(row?.books_updated_at),
      githubUpdatedAt: toTimestampMs(row?.github_updated_at),
      githubCooldownResetAtMs: parsedCooldown.success ? parsedCooldown.data.resetAtMs : null,
      logosUpdatedAt: toTimestampMs(row?.logos_updated_at),
      searchIndexesUpdatedAt: toTimestampMs(row?.search_indexes_updated_at),
    });
  } catch (error: unknown) {
    console.warn(
      "[Scheduler] [Bootstrap] Freshness check failed; falling back to full bootstrap update:",
      error instanceof Error ? error.message : String(error),
    );
    return createFullBootstrapPlan();
  } finally {
    if (sqlClient) {
      try {
        await sqlClient.end({ timeout: 0 });
      } catch (closeError: unknown) {
        console.warn(
          "[Scheduler] [Bootstrap] Failed to close freshness check DB connection:",
          closeError instanceof Error ? closeError.message : String(closeError),
        );
      }
    }
  }
}
