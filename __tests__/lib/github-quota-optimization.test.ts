import { NextRequest } from "next/server";
import type * as GitHubApi from "@/lib/data-access/github-api";
import type * as GitHubStorage from "@/lib/data-access/github-storage";
import type { refreshGitHubActivityDataFromApi } from "../../src/lib/data-access/github";
import type * as HttpClient from "@/lib/utils/http-client";
import type * as RateLimiter from "@/lib/rate-limiter";
import type * as DbConnection from "@/lib/db/connection";
import type * as CacheInvalidation from "@/lib/cache/invalidation";
import type { readRepoCsvChecksum } from "@/lib/db/queries/github-activity";
import type { writeRepoCsvChecksumToDb } from "@/lib/db/mutations/github-activity";
import { createGitHubRateLimitTracker } from "@/lib/data-access/github-rate-limit";
import { GraphQLRepoNodeSchema } from "@/types/github";

function buildRepo(name = "repo", pushedAt?: string) {
  return GraphQLRepoNodeSchema.parse({
    id: `id-${name}`,
    name,
    owner: { login: "owner" },
    nameWithOwner: `owner/${name}`,
    isFork: false,
    isPrivate: false,
    ...(pushedAt ? { pushedAt } : {}),
  });
}

describe("GitHub API quota optimizations", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("short-circuits processSingleRepository when pushedAt matches a usable cache", async () => {
    vi.resetModules();
    const weekEpoch = Date.parse("2026-06-01T00:00:00.000Z") / 1000;
    const pushedAt = "2026-06-02T12:00:00Z";
    const readRepoWeeklyStatsRecord = vi
      .fn<typeof GitHubStorage.readRepoWeeklyStatsRecord>()
      .mockResolvedValue({
        repoOwnerLogin: "owner",
        repoName: "repo",
        lastFetched: "2026-06-09T00:00:00.000Z",
        status: "complete",
        stats: [{ w: weekEpoch, a: 45, d: 10, c: 2 }],
        pushedAt,
        etag: '"etag-v1"',
      });
    const writeRepoWeeklyStatsRecord = vi
      .fn<typeof GitHubStorage.writeRepoWeeklyStatsRecord>()
      .mockRejectedValue(new Error("unexpected cache write"));
    const fetchContributorStats = vi
      .fn<typeof GitHubApi.fetchContributorStats>()
      .mockRejectedValue(new Error("unexpected network fetch"));

    vi.doMock("@/lib/data-access/github-storage", () => ({
      readRepoWeeklyStatsRecord,
      writeRepoWeeklyStatsRecord,
    }));
    vi.doMock("@/lib/data-access/github-api", () => ({
      fetchContributorStats,
      GitHubContributorStatsPendingError: class extends Error {},
      GitHubContributorStatsRateLimitError: class extends Error {},
      GitHubContributorStatsUnavailableError: class extends Error {},
    }));

    try {
      const { processSingleRepository } = await import("@/lib/data-access/github-repo-processor");
      const result = await processSingleRepository({
        repo: buildRepo("repo", pushedAt),
        githubRepoOwner: "owner",
        trailingYearFromDate: new Date("2025-06-10T00:00:00.000Z"),
        now: new Date("2026-06-10T00:00:00.000Z"),
      });

      expect(result.yearLinesAdded).toBe(45);
      expect(result.yearLinesRemoved).toBe(10);
      expect(result.dataComplete).toBe(true);
      expect(result.hasAllTimeData).toBe(true);
    } finally {
      vi.doUnmock("@/lib/data-access/github-storage");
      vi.doUnmock("@/lib/data-access/github-api");
    }
  });

  it("sends If-None-Match and preserves cached stats on HTTP 304 Not Modified", async () => {
    vi.resetModules();
    const weekEpoch = Date.parse("2026-06-01T00:00:00.000Z") / 1000;
    const readRepoWeeklyStatsRecord = vi
      .fn<typeof GitHubStorage.readRepoWeeklyStatsRecord>()
      .mockResolvedValue({
        repoOwnerLogin: "owner",
        repoName: "repo",
        lastFetched: "2026-06-09T00:00:00.000Z",
        status: "complete",
        stats: [{ w: weekEpoch, a: 80, d: 15, c: 4 }],
        pushedAt: "2026-06-01T00:00:00Z",
        etag: '"stats-etag-1"',
      });
    const writeRepoWeeklyStatsRecord = vi
      .fn<typeof GitHubStorage.writeRepoWeeklyStatsRecord>()
      .mockResolvedValue(true);
    const fetchWithTimeout = vi
      .fn<typeof HttpClient.fetchWithTimeout>()
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: { etag: '"stats-etag-1"' } }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: { etag: '"stats-etag-2"' } }),
      );

    vi.doMock("@/lib/utils/http-client", () => ({ fetchWithTimeout }));
    vi.doMock("@/lib/rate-limiter", () => ({
      isOperationAllowed: vi.fn<typeof RateLimiter.isOperationAllowed>(() => true),
    }));
    vi.doMock("@/lib/data-access/github-storage", () => ({
      readRepoWeeklyStatsRecord,
      writeRepoWeeklyStatsRecord,
    }));

    try {
      const { processSingleRepository } = await import("@/lib/data-access/github-repo-processor");
      const first = await processSingleRepository({
        repo: buildRepo("repo", "2026-06-05T00:00:00Z"),
        githubRepoOwner: "owner",
        trailingYearFromDate: new Date("2025-06-10T00:00:00.000Z"),
        now: new Date("2026-06-10T00:00:00.000Z"),
      });

      expect(first.yearLinesAdded).toBe(80);
      expect(first.yearLinesRemoved).toBe(15);
      expect(first.dataComplete).toBe(true);
      const conditionalHeaders: unknown = expect.objectContaining({
        "If-None-Match": '"stats-etag-1"',
      });
      expect(fetchWithTimeout).toHaveBeenCalledWith(
        "https://api.github.com/repos/owner/repo/stats/contributors",
        expect.objectContaining({
          headers: conditionalHeaders,
        }),
      );
      expect(writeRepoWeeklyStatsRecord).not.toHaveBeenCalled();

      const second = await processSingleRepository({
        repo: buildRepo("repo", "2026-06-05T00:00:00Z"),
        githubRepoOwner: "owner",
        trailingYearFromDate: new Date("2025-06-10T00:00:00.000Z"),
        now: new Date("2026-06-10T00:00:00.000Z"),
      });
      expect(second.yearLinesAdded).toBe(80);
      expect(writeRepoWeeklyStatsRecord).toHaveBeenCalledWith(
        "owner",
        "repo",
        expect.objectContaining({
          status: "complete",
          pushedAt: "2026-06-01T00:00:00Z",
          etag: '"stats-etag-2"',
          stats: [{ w: weekEpoch, a: 80, d: 15, c: 4 }],
        }),
      );
    } finally {
      vi.doUnmock("@/lib/utils/http-client");
      vi.doUnmock("@/lib/rate-limiter");
      vi.doUnmock("@/lib/data-access/github-storage");
    }
  });

  it("short-circuits remaining REST calls after HTTP 403/429 honoring Retry-After and X-RateLimit-Reset", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_API_TOKEN", "test-token");
    const resetSeconds = Math.floor(Date.now() / 1000) + 120;
    const fetchWithTimeout = vi.fn<typeof HttpClient.fetchWithTimeout>().mockResolvedValue(
      new Response(null, {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(resetSeconds),
        },
      }),
    );

    vi.doMock("@/lib/utils/http-client", () => ({ fetchWithTimeout }));
    vi.doMock("@/lib/rate-limiter", () => ({
      isOperationAllowed: vi.fn<typeof RateLimiter.isOperationAllowed>(() => true),
    }));

    try {
      const { fetchContributorStats, GitHubContributorStatsRateLimitError } =
        await import("@/lib/data-access/github-api");
      const tracker = createGitHubRateLimitTracker();

      await expect(
        fetchContributorStats("owner", "repo-1", "owner", undefined, { rateLimitTracker: tracker }),
      ).rejects.toBeInstanceOf(GitHubContributorStatsRateLimitError);

      expect(tracker.isRateLimited()).toBe(true);
      await expect(
        fetchContributorStats("owner", "repo-2", "owner", undefined, { rateLimitTracker: tracker }),
      ).rejects.toBeInstanceOf(GitHubContributorStatsRateLimitError);
      expect(fetchWithTimeout).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@/lib/utils/http-client");
      vi.doUnmock("@/lib/rate-limiter");
    }
  });

  it("short-circuits GraphQL 403 rate limits without 3x retries when reset window exceeds backoff", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_API_TOKEN", "test-token");
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "retry-after": "120",
        },
      }),
    );
    vi.stubGlobal("fetch", upstream);

    const { fetchContributionYears } = await import("@/lib/data-access/github-api");
    const tracker = createGitHubRateLimitTracker();

    await expect(fetchContributionYears("owner", undefined, tracker)).rejects.toMatchObject({
      name: "GitHubUpstreamUnavailableError",
      reason: "upstream-rate-limit",
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(tracker.isRateLimited()).toBe(true);
  });

  it("caches immutable completed prior-year contributions and skips preloaded years query", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-13T12:00:00.000Z"));

    const fetchContributionYears = vi
      .fn<typeof GitHubApi.fetchContributionYears>()
      .mockRejectedValue(new Error("unexpected years query"));
    const fetchContributionCalendar = vi
      .fn<typeof GitHubApi.fetchContributionCalendar>()
      .mockImplementation(async (_username, from) => ({
        user: {
          contributionsCollection: {
            contributionCalendar: {
              totalContributions: from?.startsWith("2024-") ? 400 : 125,
              weeks: [],
            },
          },
        },
      }));
    const readPriorYearContributionCache = vi
      .fn<typeof GitHubStorage.readPriorYearContributionCache>()
      .mockResolvedValue({
        username: "owner",
        completedYears: { "2023": 300 },
      });
    const writePriorYearContributionCache = vi
      .fn<typeof GitHubStorage.writePriorYearContributionCache>()
      .mockResolvedValue();

    vi.doMock("@/lib/data-access/github-api", () => ({
      fetchContributionYears,
      fetchContributionCalendar,
    }));
    vi.doMock("@/lib/data-access/github-storage", () => ({
      readPriorYearContributionCache,
      writePriorYearContributionCache,
    }));

    try {
      const { fetchHistoricalContributionTotal } =
        await import("@/lib/data-access/github-contributions");
      const total = await fetchHistoricalContributionTotal(
        "owner",
        new Date("2025-07-14T00:00:00.000Z"),
        undefined,
        [2026, 2025, 2024, 2023],
      );

      expect(total).toBe(825);
      expect(writePriorYearContributionCache).toHaveBeenCalledWith("owner", {
        username: "owner",
        completedYears: { "2023": 300, "2024": 400 },
      });
    } finally {
      vi.doUnmock("@/lib/data-access/github-api");
      vi.doUnmock("@/lib/data-access/github-storage");
    }
  });

  it("skips duplicate discovery and missing-repo API fetches in detectAndRepairCsvFiles", async () => {
    vi.resetModules();
    const fetchContributedRepositories = vi
      .fn<typeof GitHubApi.fetchContributedRepositories>()
      .mockRejectedValue(new Error("unexpected repo discovery"));
    const fetchContributorStats = vi
      .fn<typeof GitHubApi.fetchContributorStats>()
      .mockRejectedValue(new Error("unexpected contributor stats"));

    vi.doMock("@/lib/data-access/github-api", () => ({
      fetchContributedRepositories,
      fetchContributorStats,
      GitHubContributorStatsPendingError: class extends Error {},
      GitHubContributorStatsRateLimitError: class extends Error {},
      GitHubContributorStatsUnavailableError: class extends Error {},
      getGitHubUsername: () => "owner",
      isGitHubApiConfigured: () => true,
    }));
    vi.doMock("@/lib/data-access/github-storage", () => ({
      readRepoWeeklyStatsRecord: vi
        .fn<typeof GitHubStorage.readRepoWeeklyStatsRecord>()
        .mockResolvedValue(null),
      writeRepoWeeklyStatsRecord: vi.fn<typeof GitHubStorage.writeRepoWeeklyStatsRecord>(),
    }));
    vi.doMock("@/lib/db/queries/github-activity", () => ({
      readRepoCsvChecksum: vi.fn<typeof readRepoCsvChecksum>(),
    }));
    vi.doMock("@/lib/db/mutations/github-activity", () => ({
      writeRepoCsvChecksumToDb: vi.fn<typeof writeRepoCsvChecksumToDb>(),
    }));

    try {
      const { detectAndRepairCsvFiles } = await import("@/lib/data-access/github-csv-repair");
      const result = await detectAndRepairCsvFiles(undefined, {
        repositories: [buildRepo("missing-repo", "2026-06-01T00:00:00Z")],
        skipMissingRepoApiRepair: true,
      });

      expect(result.scannedRepos).toBe(1);
    } finally {
      vi.doUnmock("@/lib/data-access/github-api");
      vi.doUnmock("@/lib/data-access/github-storage");
      vi.doUnmock("@/lib/db/queries/github-activity");
      vi.doUnmock("@/lib/db/mutations/github-activity");
    }
  });

  it("stops early on active persisted cooldown and disables retries for rate-limited preserved refreshes", async () => {
    vi.resetModules();
    const futureReset = Date.now() + 90_000;
    const fetchContributedRepositories = vi
      .fn<typeof GitHubApi.fetchContributedRepositories>()
      .mockRejectedValue(new Error("unexpected repo fetch during cooldown"));

    vi.doMock("@/lib/data-access/github-api", () => ({
      fetchContributedRepositories,
      isGitHubApiConfigured: () => true,
      getGitHubUsername: () => "owner",
    }));
    vi.doMock("@/lib/rate-limiter", () => ({
      isOperationAllowed: vi.fn<typeof RateLimiter.isOperationAllowed>(() => true),
    }));
    vi.doMock("@/lib/data-access/github-storage", () => ({
      readGitHubRateLimitCooldown: vi
        .fn<typeof GitHubStorage.readGitHubRateLimitCooldown>()
        .mockResolvedValue({
          resetAtMs: futureReset,
          source: "rest",
          recordedAtMs: Date.now() - 1_000,
        }),
      readHistoricalRepoInventoryCache:
        vi.fn<typeof GitHubStorage.readHistoricalRepoInventoryCache>(),
      writeGitHubActivityRefreshRecord:
        vi.fn<typeof GitHubStorage.writeGitHubActivityRefreshRecord>(),
      writeGitHubRateLimitCooldown: vi.fn<typeof GitHubStorage.writeGitHubRateLimitCooldown>(),
      writeHistoricalRepoInventoryCache:
        vi.fn<typeof GitHubStorage.writeHistoricalRepoInventoryCache>(),
    }));

    try {
      const { refreshGitHubActivityDataFromApi: runApiRefresh } =
        await import("../../src/lib/data-access/github");
      await expect(runApiRefresh()).rejects.toMatchObject({
        name: "GitHubUpstreamUnavailableError",
        reason: "upstream-rate-limit",
        resetAtMs: futureReset,
      });
    } finally {
      vi.doUnmock("@/lib/data-access/github-api");
      vi.doUnmock("@/lib/rate-limiter");
      vi.doUnmock("@/lib/data-access/github-storage");
    }

    vi.resetModules();
    const { GitHubActivityRefreshPreservedError: PreservedError } =
      await import("@/lib/data-access/github-refresh-outcome");
    const refreshMock = vi
      .fn<typeof refreshGitHubActivityDataFromApi>()
      .mockRejectedValue(new PreservedError(false));
    vi.doMock("@/lib/data-access/github", () => ({
      refreshGitHubActivityDataFromApi: refreshMock,
    }));
    vi.doMock("@/lib/db/connection", () => ({
      resolveDatabaseAccessMode: vi.fn<typeof DbConnection.resolveDatabaseAccessMode>(() => ({
        allowWrites: true,
        environment: "production",
        source: "NEXT_PUBLIC_SITE_URL",
      })),
    }));
    vi.doMock("@/lib/data-access/github-storage", () => ({
      readGitHubActivityRecord: vi.fn<typeof GitHubStorage.readGitHubActivityRecord>(),
    }));
    vi.doMock("@/lib/cache/invalidation", () => ({
      invalidateAllGitHubCaches: vi.fn<typeof CacheInvalidation.invalidateAllGitHubCaches>(),
    }));

    try {
      const { runGitHubActivityRefresh } = await import("@/lib/server/github-activity-refresh");
      const summary = await runGitHubActivityRefresh();
      expect(summary).toMatchObject({
        success: true,
        degraded: true,
        reason: "preserved-healthy-activity",
      });
    } finally {
      vi.doUnmock("@/lib/data-access/github");
      vi.doUnmock("@/lib/db/connection");
      vi.doUnmock("@/lib/data-access/github-storage");
      vi.doUnmock("@/lib/cache/invalidation");
    }
  });

  it("returns HTTP 503 with Retry-After when /api/github-activity/refresh hits upstream rate limit", async () => {
    vi.resetModules();
    vi.stubEnv("BOOKMARK_CRON_REFRESH_SECRET", "cron-secret");
    const resetAtMs = Date.now() + 45_000;
    const { GitHubUpstreamUnavailableError: RouteUpstreamError } =
      await import("@/lib/data-access/github-refresh-outcome");

    vi.doMock("@/lib/data-access/github", () => ({
      refreshGitHubActivityDataFromApi: vi
        .fn<typeof refreshGitHubActivityDataFromApi>()
        .mockRejectedValue(
          new RouteUpstreamError(
            "upstream-rate-limit",
            new Error("Rate limit cooldown active"),
            resetAtMs,
          ),
        ),
    }));
    vi.doMock("@/lib/db/connection", () => ({
      resolveDatabaseAccessMode: vi.fn<typeof DbConnection.resolveDatabaseAccessMode>(() => ({
        allowWrites: true,
        environment: "production",
        source: "NEXT_PUBLIC_SITE_URL",
      })),
    }));
    vi.doMock("@/lib/cache/invalidation", () => ({
      invalidateAllGitHubCaches: vi.fn<typeof CacheInvalidation.invalidateAllGitHubCaches>(),
    }));

    try {
      const { POST } = await import("@/app/api/github-activity/refresh/route");
      const response = await POST(
        new NextRequest("http://localhost:3000/api/github-activity/refresh", {
          method: "POST",
          headers: { authorization: "Bearer cron-secret" },
        }),
      );
      expect(response.status).toBe(503);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThanOrEqual(5);
    } finally {
      vi.doUnmock("@/lib/data-access/github");
      vi.doUnmock("@/lib/db/connection");
      vi.doUnmock("@/lib/cache/invalidation");
    }
  });
});
