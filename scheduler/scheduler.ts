// Load environment variables first
import { loadEnvironmentWithMultilineSupport } from "@/lib/utils/env-loader";
import { getMonotonicTime } from "@/lib/utils";
import { getBaseUrl } from "@/lib/utils/get-base-url";
import { writeFileSync } from "node:fs";
import logger from "@/lib/utils/logger";
loadEnvironmentWithMultilineSupport();

let fatalExitStarted = false;

const exitAfterFatalProcessError = (event: string, reason: unknown): void => {
  if (fatalExitStarted) return;
  fatalExitStarted = true;
  logger.error(`[Scheduler] FATAL: ${event}`, reason);
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
};

process.on("uncaughtException", (error) => {
  exitAfterFatalProcessError("Uncaught exception", error);
});

process.on("unhandledRejection", (reason) => {
  exitAfterFatalProcessError("Unhandled promise rejection", reason);
});

console.log(
  `[Scheduler] Starting at ${new Date().toISOString()} with Node ${process.version} in ${process.cwd()}`,
);

// Continuous Background Scheduler
//
// This is a long-running process that schedules and triggers data update tasks
// at specified intervals:
// - Bookmarks: Every 2 hours (refreshes external bookmarks data)
// - Bookmark Tags: Every 4 hours (LLM canonical tag + alias ingestion)
// - Bookmark Tags Retrofit: Daily at 3:45 AM PT (tag-alias catch-up)
// - Books: Daily at 6 AM PT (regenerates consolidated books dataset from ABS)
// - GitHub Activity: Daily at midnight PT (refreshes GitHub contribution data)
// - Logos: Weekly on Sunday at 1 AM PT (refreshes company logos)
//
// How it works:
// 1. The scheduler starts via 'node --import tsx scheduler/scheduler.ts' (from entrypoint.sh)
// 2. It registers cron patterns for each task type
// 3. It remains running indefinitely, waiting for scheduled times to trigger
// 4. When triggered, it executes the update-data script with appropriate arguments
// 5. The process continues running after task completion, waiting for next trigger
//
// Configuration:
// - Override schedules via environment variables:
//   - S3_BOOKMARKS_CRON (default: every 2 hours at minute 0)
//   - S3_BOOKMARK_TAGS_CRON (default: every 4 hours at minute 30)
//   - S3_BOOKMARK_TAGS_RETROFIT_CRON (default: daily at 3:45 AM PT)
//   - S3_BOOKS_CRON (default: daily at 6 AM PT)
//   - S3_GITHUB_CRON (default: daily at midnight)
//   - S3_LOGOS_CRON (default: weekly on Sunday at 1 AM)
// - All times are in Pacific Time (America/Los_Angeles)
//
// Production Refresh Frequencies:
// - Bookmarks: 12 times/day (every 2 hours) - optimal for content freshness
// - Bookmark Tags: 6 times/day (every 4 hours) - keeps canonical tag aliases fresh
// - Bookmark Tags Retrofit: 1 time/day - captures bookmarks missing tag alias review
// - Books: 1 time/day (6 AM PT) - books change infrequently
// - GitHub Activity: 1 time/day (midnight) - sufficient for contribution data
// - Logos: 1 time/week (Sunday 1 AM) - logos rarely change, reduces API load
//
// Note: This process must stay running for scheduled updates to occur.

// Import required modules
import { randomInt } from "node:crypto";
import cron from "node-cron";
import { spawn, type ChildProcess } from "node:child_process";
import { DATA_UPDATER_FLAGS } from "@/lib/constants/cli-flags";
import type { DataUpdaterFlag } from "@/types/lib";
import { withSchedulerAdvisoryLock } from "./lib/advisory-lock";
import { resolveBootstrapUpdatePlan } from "./lib/bootstrap-staleness";

// Verify modules loaded
console.log("[Scheduler] All required modules loaded successfully");

// Maximum random jitter for scheduled tasks: 15 minutes
const DEFAULT_JITTER_MS = 15 * 60 * 1000;

// Generate unique instance ID for this scheduler
const SCHEDULER_INSTANCE_ID = `scheduler-${randomInt(1000000, 9999999)}-${Math.floor(getMonotonicTime())}`;

// Track running jobs to prevent concurrent executions
const runningJobs = new Set<string>();

console.log(
  `[Scheduler] Process started with instanceId: ${SCHEDULER_INSTANCE_ID}. Setting up cron jobs...`,
);
// Ensure Node Cron interprets times in PT
process.env.TZ = "America/Los_Angeles";
console.log("[Scheduler] Starting update-data scheduler (PT)...");

// Graceful shutdown state. The container runs this file as PID 1 (scheduler/Dockerfile),
// so SIGTERM arrives here directly. Jitter timers and spawned update children are the
// two things node-cron does not own, so they are tracked explicitly.
//
// The children are held by identity rather than counted: a failed spawn emits both
// "error" and "close", and Node does not guarantee which of them arrives, so neither
// handler can own the release alone. Set.delete is idempotent, which makes size exact
// however many of the two fire. A counter decremented in both handlers goes negative
// on a launch failure, and a later successful job then carries it back to zero while
// its child still runs -- so the next SIGTERM reads "drained" and exits mid-write.
const pendingJitterTimers = new Set<NodeJS.Timeout>();
const activeUpdateProcesses = new Set<ChildProcess>();
let shuttingDown = false;

const exitWhenDrained = (): void => {
  if (activeUpdateProcesses.size > 0) return;
  console.log("[Scheduler] In-flight work drained; exiting");
  process.exit(0);
};

const shutdown = (signal: NodeJS.Signals): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Scheduler] ${signal} received: stopping cron tasks, draining in-flight work`);

  for (const task of cron.getTasks().values()) void task.stop();
  for (const timer of pendingJitterTimers) clearTimeout(timer);
  pendingJitterTimers.clear();

  if (activeUpdateProcesses.size > 0) {
    // No app-level deadline here: the orchestrator's stop grace period already bounds
    // the wait, and a data update that outlives it is SIGKILLed with its open
    // transaction aborted by Postgres. A second timeout would duplicate that knob.
    console.log(`[Scheduler] Waiting on ${activeUpdateProcesses.size} in-flight update(s)`);
    return;
  }
  exitWhenDrained();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// Cron expressions (minute hour day month weekday)
// Staggered timing to prevent resource contention
const bookmarksCron = process.env.S3_BOOKMARKS_CRON || "0 */2 * * *"; // every 2h at minute 0 (12x/day)
const bookmarkTagsCron = process.env.S3_BOOKMARK_TAGS_CRON || "30 */4 * * *"; // every 4h at minute 30 (6x/day)
const bookmarkTagsRetrofitCron = process.env.S3_BOOKMARK_TAGS_RETROFIT_CRON || "45 3 * * *"; // daily at 3:45 AM PT
const booksCron = process.env.S3_BOOKS_CRON || "0 6 * * *"; // daily at 6 AM PT (1x/day)
const githubCron = process.env.S3_GITHUB_CRON || "0 0 * * *"; // daily at midnight (1x/day)
const logosCron = process.env.S3_LOGOS_CRON || "0 1 * * 0"; // weekly Sunday at 1 AM (1x/week)
const searchIndexesCron = process.env.S3_SEARCH_INDEXES_CRON || "30 6 * * *"; // daily at 6:30 AM PT, after books
const BOOTSTRAP_FLAG = "--bootstrap";
const BOOTSTRAP_JOB = "Bootstrap";
// A bootstrap child that outlives this is hung: it is stopped so cron resumes.
const BOOTSTRAP_CHILD_TIMEOUT_MS = 30 * 60 * 1000;

const CACHE_REVALIDATION_TARGETS = {
  Bookmarks: {
    path: "/api/revalidate/bookmarks",
    authSecretKey: "BOOKMARK_CRON_REFRESH_SECRET",
    flag: DATA_UPDATER_FLAGS.BOOKMARKS,
  },
  Books: {
    path: "/api/revalidate/books",
    authSecretKey: "BOOKMARK_CRON_REFRESH_SECRET",
    flag: DATA_UPDATER_FLAGS.BOOKS,
  },
  GitHub: {
    path: "/api/revalidate/github-activity",
    authSecretKey: "BOOKMARK_CRON_REFRESH_SECRET",
    flag: DATA_UPDATER_FLAGS.GITHUB,
  },
} as const satisfies Record<
  string,
  { path: string; authSecretKey: "BOOKMARK_CRON_REFRESH_SECRET"; flag: DataUpdaterFlag }
>;

async function invalidateWebCache(
  name: string,
  target: (typeof CACHE_REVALIDATION_TARGETS)[keyof typeof CACHE_REVALIDATION_TARGETS],
): Promise<{ success: true } | { success: false; error: Error }> {
  console.log(`[Scheduler] [${name}] Invalidating cache: ${target.path}`);
  const secret = process.env[target.authSecretKey];
  if (!secret) {
    const error = new Error(`${target.authSecretKey} is not configured`);
    logger.error(`[Scheduler] [${name}] ${error.message}`);
    return { success: false, error };
  }

  const revalidateUrl = new URL(target.path, getBaseUrl()).toString();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(revalidateUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`Cache invalidation failed: ${response.status}`);
      logger.error(`[Scheduler] [${name}] ${error.message}`);
      return { success: false, error };
    }

    console.log(`[Scheduler] [${name}] ✅ Cache invalidated`);
    return { success: true };
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    logger.error(`[Scheduler] [${name}] Cache invalidation error:`, failure);
    return { success: false, error: failure };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function revalidateBootstrapCaches(
  flagsToRun?: readonly DataUpdaterFlag[],
): Promise<boolean> {
  const entries = Object.entries(CACHE_REVALIDATION_TARGETS).filter(
    ([, target]) => !flagsToRun || flagsToRun.includes(target.flag),
  );
  if (entries.length === 0) return true;

  const results = await Promise.all(
    entries.map(([name, target]) => invalidateWebCache(name, target)),
  );

  if (results.some((result) => !result.success)) {
    logger.error("[Scheduler] Bootstrap cache revalidation failed");
    return false;
  }

  console.log("[Scheduler] Bootstrap caches revalidated");
  return true;
}

/**
 * Run one `node` child (an update-data or submit-sitemap script) with shutdown tracking.
 * Resolves with the exit code, or null when the child could not start. A failed spawn emits
 * both "error" and "close" in no guaranteed order, so the first one settles and the other is
 * ignored.
 */
const runTrackedChild = (
  name: string,
  nodeArgs: readonly string[],
  timeoutMs?: number,
): Promise<number | null> =>
  new Promise((resolve) => {
    runningJobs.add(name);
    console.log(
      `[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Spawning: node ${nodeArgs.join(" ")}`,
    );
    let child: ChildProcess;
    try {
      child = spawn("node", [...nodeArgs], {
        env: process.env,
        stdio: "inherit",
        detached: false,
        timeout: timeoutMs,
      });
    } catch (err) {
      // spawn throws synchronously for argument and environment failures (for example E2BIG).
      logger.error(`[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Failed to spawn:`, err);
      runningJobs.delete(name);
      resolve(null);
      return;
    }
    activeUpdateProcesses.add(child);

    let settled = false;
    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      activeUpdateProcesses.delete(child);
      runningJobs.delete(name);
      if (shuttingDown) {
        console.log(
          `[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Finished during shutdown (code ${code}); skipping follow-ups`,
        );
        exitWhenDrained();
      }
      resolve(code);
    };

    child.on("error", (err) => {
      logger.error(
        `[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Failed to start process:`,
        err,
      );
      settle(null);
    });
    child.on("close", settle);
  });

const SITEMAP_SUBMISSIONS = [
  {
    name: "Google",
    flag: "--google-only",
    configured: () =>
      Boolean(
        process.env.GOOGLE_SEARCH_INDEXING_SA_PRIVATE_KEY &&
        process.env.GOOGLE_SEARCH_INDEXING_SA_EMAIL &&
        process.env.GOOGLE_SEARCH_CONSOLE_PROPERTY,
      ),
  },
  {
    name: "IndexNow",
    flag: "--indexnow-only",
    configured: () => Boolean(process.env.INDEXNOW_KEY),
  },
] as const;

/**
 * First job after startup: the full data update, web-cache revalidation, then sitemap
 * submission. It runs beside the heartbeat so a long or failing bootstrap never stops the
 * container from reporting liveness. A failed source is logged as an error and retried by its
 * own cron schedule; sources that succeeded are already persisted.
 */
async function runInitialBootstrap(): Promise<void> {
  // Held for the whole sequence so cron jobs never overlap a later bootstrap phase.
  runningJobs.add(BOOTSTRAP_JOB);
  try {
    await withSchedulerAdvisoryLock(BOOTSTRAP_JOB, runBootstrapPhases);
  } finally {
    runningJobs.delete(BOOTSTRAP_JOB);
  }
}

async function runBootstrapPhases(): Promise<void> {
  const forceBootstrap = process.argv.includes(DATA_UPDATER_FLAGS.FORCE);
  const plan = await resolveBootstrapUpdatePlan(forceBootstrap);
  if (shuttingDown) return;

  if (plan.allFresh) {
    console.log(
      `[Scheduler] [${BOOTSTRAP_JOB}] All datasets fresh (${plan.skippedReasons.join(", ")}); skipping initial data update`,
    );
  } else {
    if (plan.skippedReasons.length > 0) {
      console.log(
        `[Scheduler] [${BOOTSTRAP_JOB}] Skipping fresh/cooldown datasets: ${plan.skippedReasons.join(", ")}`,
      );
    }
    console.log(`[Scheduler] [${BOOTSTRAP_JOB}] Starting initial data update`);
    const updateArgs = plan.allStale
      ? ["--run", "update-data"]
      : ["--run", "update-data", "--", ...plan.flagsToRun];
    const updateCode = await runTrackedChild(
      `${BOOTSTRAP_JOB}:update-data`,
      updateArgs,
      BOOTSTRAP_CHILD_TIMEOUT_MS,
    );
    if (shuttingDown) return;
    if (updateCode === 0) {
      console.log(`[Scheduler] [${BOOTSTRAP_JOB}] Initial data update completed`);
    } else {
      logger.error(
        `[Scheduler] [${BOOTSTRAP_JOB}] Initial data update failed (code ${updateCode}); keeping previously stored data for failed sources`,
      );
    }

    await revalidateBootstrapCaches(plan.flagsToRun);
  }

  for (const submission of SITEMAP_SUBMISSIONS) {
    if (shuttingDown) return;
    if (!submission.configured()) {
      console.warn(
        `[Scheduler] [${BOOTSTRAP_JOB}] ${submission.name} sitemap not configured; skipping`,
      );
      continue;
    }
    const code = await runTrackedChild(
      `${BOOTSTRAP_JOB}:sitemap-${submission.name}`,
      ["--run", "submit-sitemap", "--", submission.flag],
      BOOTSTRAP_CHILD_TIMEOUT_MS,
    );
    if (code !== 0) {
      logger.error(
        `[Scheduler] [${BOOTSTRAP_JOB}] ${submission.name} sitemap submission failed (code ${code})`,
      );
    }
  }
  if (!shuttingDown) console.log(`[Scheduler] [${BOOTSTRAP_JOB}] Complete`);
}

/**
 * Schedule a recurring data update job.
 * Handles jitter, concurrency locks, process spawning, and cache invalidation.
 */
const scheduleCronJob = (
  name: string,
  schedule: string,
  flag: string,
  revalidationTarget?: (typeof CACHE_REVALIDATION_TARGETS)[keyof typeof CACHE_REVALIDATION_TARGETS],
) => {
  console.log(`[Scheduler] ${name} schedule: ${schedule}`);
  cron.schedule(schedule, () => {
    const now = new Date().toLocaleString("en-US", { timeZone: "America/Los_Angeles" });
    console.log(`[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Triggered at ${now}`);

    const jitter = randomInt(DEFAULT_JITTER_MS);
    console.log(`[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Jitter: ${jitter}ms`);

    const jitterTimer = setTimeout(() => {
      pendingJitterTimers.delete(jitterTimer);
      if (shuttingDown) {
        console.log(`[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Shutting down, skipping`);
        return;
      }
      if (runningJobs.has(name) || runningJobs.has(BOOTSTRAP_JOB)) {
        console.warn(`[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Already running, skipping`);
        return;
      }

      const finishRun = async (): Promise<void> => {
        await withSchedulerAdvisoryLock(name, async () => {
          const code = await runTrackedChild(name, ["--run", "update-data", "--", flag]);
          if (shuttingDown) return;
          if (code !== 0) {
            logger.error(
              `[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Script failed (code ${code})`,
            );
            return;
          }

          console.log(`[Scheduler] [${SCHEDULER_INSTANCE_ID}] [${name}] Script completed`);

          // Logos need no explicit revalidation (handled by manifest reload).
          if (name !== "Logos" && revalidationTarget) {
            await invalidateWebCache(name, revalidationTarget);
          }
        });
      };
      void finishRun();
    }, jitter);
    pendingJitterTimers.add(jitterTimer);
  });
};

// Register Jobs
scheduleCronJob(
  "Bookmarks",
  bookmarksCron,
  DATA_UPDATER_FLAGS.BOOKMARKS,
  CACHE_REVALIDATION_TARGETS.Bookmarks,
);

scheduleCronJob(
  "BookmarkTags",
  bookmarkTagsCron,
  DATA_UPDATER_FLAGS.BOOKMARK_TAGS,
  CACHE_REVALIDATION_TARGETS.Bookmarks,
);

scheduleCronJob(
  "BookmarkTagsRetrofit",
  bookmarkTagsRetrofitCron,
  DATA_UPDATER_FLAGS.BOOKMARK_TAGS_RETROFIT,
  CACHE_REVALIDATION_TARGETS.Bookmarks,
);

scheduleCronJob("Books", booksCron, DATA_UPDATER_FLAGS.BOOKS, CACHE_REVALIDATION_TARGETS.Books);

// CRITICAL: Use --github flag (mapped to GITHUB constant), NOT --github-activity
scheduleCronJob("GitHub", githubCron, DATA_UPDATER_FLAGS.GITHUB, CACHE_REVALIDATION_TARGETS.GitHub);

scheduleCronJob("Logos", logosCron, DATA_UPDATER_FLAGS.LOGOS);

scheduleCronJob("SearchIndexes", searchIndexesCron, DATA_UPDATER_FLAGS.SEARCH_INDEXES);

// The scheduler process remains alive indefinitely, waiting for cron events.
// DO NOT EXIT this process - it must stay running for scheduled updates to occur.
console.log(
  "[Scheduler] Setup complete. Scheduler is running and waiting for scheduled trigger times...",
);
console.log(
  "[Scheduler] Production frequencies: Bookmarks (12x/day), BookmarkTags (6x/day), BookmarkTagsRetrofit (1x/day), Books (1x/day), GitHub (1x/day), SearchIndexes (1x/day), Logos (1x/week)",
);

const heartbeatFile = process.env.SCHEDULER_HEARTBEAT_FILE ?? "/tmp/scheduler-heartbeat";
const writeHeartbeat = (): void => writeFileSync(heartbeatFile, String(Date.now()), "utf8");

writeHeartbeat();
setInterval(writeHeartbeat, 30_000).unref();

// Log heartbeat every hour to confirm scheduler is alive
setInterval(
  () => {
    const uptime = Math.floor(process.uptime() / 60);
    console.log(
      `[Scheduler] Heartbeat: Process alive for ${uptime} minutes, waiting for scheduled tasks...`,
    );
  },
  60 * 60 * 1000,
);

// Log immediate heartbeat
console.log(`[Scheduler] Initial heartbeat: Process ${SCHEDULER_INSTANCE_ID} is running`);

if (process.argv.includes(BOOTSTRAP_FLAG)) {
  void runInitialBootstrap();
}
