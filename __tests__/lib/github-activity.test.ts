import type * as A from "@/lib/data-access/github-api";
import type * as S from "@/lib/data-access/github-storage";
import type { processSingleRepository } from "@/lib/data-access/github-repo-processor";
import type { isOperationAllowed } from "@/lib/rate-limiter";

const {
  mockFetchContributedRepositories,
  mockFetchContributionCalendar,
  mockFetchContributionYears,
  mockIsGitHubApiConfigured,
  mockIsOperationAllowed,
  mockProcessSingleRepository,
  mockReadRepoWeeklyStatsRecord,
  mockWriteGitHubActivityRefreshRecord,
} = vi.hoisted(() => ({
  mockFetchContributedRepositories: vi.fn<typeof A.fetchContributedRepositories>(),
  mockFetchContributionCalendar: vi.fn<typeof A.fetchContributionCalendar>(),
  mockFetchContributionYears: vi.fn<typeof A.fetchContributionYears>(),
  mockIsGitHubApiConfigured: vi.fn<typeof A.isGitHubApiConfigured>(),
  mockIsOperationAllowed: vi.fn<typeof isOperationAllowed>(),
  mockProcessSingleRepository: vi.fn<typeof processSingleRepository>(),
  mockReadRepoWeeklyStatsRecord: vi.fn<typeof S.readRepoWeeklyStatsRecord>(),
  mockWriteGitHubActivityRefreshRecord: vi.fn<typeof S.writeGitHubActivityRefreshRecord>(),
}));

vi.mock("@/lib/data-access/github-api", () => ({
  fetchContributionCalendar: mockFetchContributionCalendar,
  fetchContributionYears: mockFetchContributionYears,
  fetchContributedRepositories: mockFetchContributedRepositories,
  getGitHubUsername: vi.fn<typeof A.getGitHubUsername>(() => "test-owner"),
  isGitHubApiConfigured: mockIsGitHubApiConfigured,
}));
vi.mock("@/lib/data-access/github-storage", () => ({
  readRepoWeeklyStatsRecord: mockReadRepoWeeklyStatsRecord,
  writeGitHubActivityRefreshRecord: mockWriteGitHubActivityRefreshRecord,
  readPriorYearContributionCache: vi.fn<typeof S.readPriorYearContributionCache>(async () => null),
  writePriorYearContributionCache: vi.fn<typeof S.writePriorYearContributionCache>(async () => {}),
  readHistoricalRepoInventoryCache: vi.fn<typeof S.readHistoricalRepoInventoryCache>(
    async () => null,
  ),
  writeHistoricalRepoInventoryCache: vi.fn<typeof S.writeHistoricalRepoInventoryCache>(
    async () => {},
  ),
  readGitHubRateLimitCooldown: vi.fn<typeof S.readGitHubRateLimitCooldown>(async () => null),
  writeGitHubRateLimitCooldown: vi.fn<typeof S.writeGitHubRateLimitCooldown>(async () => {}),
}));
vi.mock("@/lib/data-access/github-repo-processor", () => ({
  processSingleRepository: mockProcessSingleRepository,
}));
vi.mock("@/lib/rate-limiter", () => ({
  isOperationAllowed: mockIsOperationAllowed,
}));

import { refreshGitHubActivityDataFromApi } from "../../src/lib/data-access/github";
import {
  calculateAggregatedWeeklyActivity,
  createEmptyCategoryStats,
} from "@/lib/data-access/github-processing";
import { processRepositoryStats } from "@/lib/data-access/github-repo-stats";
import { GitHubActivityRefreshPreservedError } from "@/lib/data-access/github-refresh-outcome";
import { GITHUB_ACTIVITY_TOTAL_BUDGET_MS } from "@/lib/data-access/github-refresh-budget";
import { GraphQLRepoNodeSchema, type GraphQLUserContributionsResponse } from "@/types/github";
import {
  GITHUB_ACTIVITY_WRITE_INTENTS,
  type AggregatedWeeklyActivity,
  type GitHubActivityApiResponse,
  type GitHubActivitySegment,
  type GitHubActivitySummary,
  type GitHubActivityWriteIntent,
} from "@/types/schemas/github-storage";
import type {
  SingleRepoProcessingInput,
  SingleRepoProcessingResult,
} from "@/types/features/github-processing";

type RefreshGitHubActivityResult = NonNullable<
  Awaited<ReturnType<typeof refreshGitHubActivityDataFromApi>>
>;

let persistedRefresh: Parameters<typeof S.writeGitHubActivityRefreshRecord> | undefined;

function calendarResponse(totalContributions: number): GraphQLUserContributionsResponse {
  return {
    user: {
      contributionsCollection: { contributionCalendar: { totalContributions, weeks: [] } },
    },
  };
}

const zeroSegment: GitHubActivitySegment = {
  source: "api",
  data: [],
  totalContributions: 0,
  contributionCountSource: "github-calendar",
  linesAdded: 0,
  linesRemoved: 0,
  dataComplete: true,
};

function createGraphQLRepositoryFixture(name: string) {
  return GraphQLRepoNodeSchema.parse({
    id: name,
    name,
    owner: { login: "test-owner" },
    nameWithOwner: `test-owner/${name}`,
    isFork: false,
    isPrivate: false,
  });
}

function createRepositoryProcessingResult(
  allTimeLinesAdded: number,
  allTimeLinesRemoved: number,
  hasAllTimeData: boolean,
  dataComplete = true,
): SingleRepoProcessingResult {
  return {
    yearLinesAdded: 0,
    yearLinesRemoved: 0,
    allTimeLinesAdded,
    allTimeLinesRemoved,
    olderThanYearCommits: 0,
    olderThanYearLinesAdded: 0,
    olderThanYearLinesRemoved: 0,
    dataComplete,
    hasAllTimeData,
  };
}

describe("GitHub activity refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUTO_REPAIR_CSV_FILES = "false";
    process.env.DRY_RUN = "false";
    persistedRefresh = undefined;

    mockIsGitHubApiConfigured.mockReturnValue(true);
    mockIsOperationAllowed.mockReturnValue(true);
    mockFetchContributedRepositories.mockResolvedValue({
      userId: "user-id",
      repositories: [],
      dataComplete: true,
    });
    mockFetchContributionYears.mockResolvedValue([]);
    mockFetchContributionCalendar.mockResolvedValue(calendarResponse(0));
    mockProcessSingleRepository.mockReset();
    mockReadRepoWeeklyStatsRecord.mockReset();
    mockWriteGitHubActivityRefreshRecord.mockImplementation(
      async (
        activity: GitHubActivityApiResponse,
        summary: GitHubActivitySummary,
        aggregatedActivity: AggregatedWeeklyActivity[],
        intent: GitHubActivityWriteIntent = GITHUB_ACTIVITY_WRITE_INTENTS.PRESERVE_HEALTHY_ACTIVITY,
      ): Promise<boolean> => {
        persistedRefresh = [activity, summary, aggregatedActivity, intent];
        return true;
      },
    );
  });

  it("expires one total budget, drains collection and never publishes afterwards", async () => {
    let active = false;
    mockFetchContributedRepositories.mockImplementation(
      (_owner, signal) =>
        new Promise((_resolve, reject) => {
          if (!signal) throw new Error("Expected total-budget signal");
          active = true;
          signal.addEventListener(
            "abort",
            () => {
              active = false;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    vi.useFakeTimers();
    try {
      const failure = refreshGitHubActivityDataFromApi().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(GITHUB_ACTIVITY_TOTAL_BUDGET_MS - 1);
      expect(active).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(await failure).toMatchObject({ reason: "refresh-deadline" });
      expect(active).toBe(false);
      expect(persistedRefresh).toBeUndefined();
      expect(mockFetchContributionCalendar).not.toHaveBeenCalled();
      expect(mockWriteGitHubActivityRefreshRecord).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drains the active repository batch on abort and never starts the next batch", async () => {
    const controller = new AbortController();
    const abort = new Error("cancelled collection");
    const repositories = Array.from({ length: 6 }, (_value, i) =>
      createGraphQLRepositoryFixture(`repo-${i}`),
    );
    let active = 0;
    mockProcessSingleRepository.mockImplementation(
      (_input, signal) =>
        new Promise((_resolve, reject) => {
          if (!signal) throw new Error("Expected repository cancellation signal");
          active++;
          signal.addEventListener(
            "abort",
            () => {
              active--;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    const result = processRepositoryStats(
      {
        repos: repositories,
        githubRepoOwner: "owner",
        trailingYearFromDate: new Date(),
        now: new Date(),
      },
      controller.signal,
    );
    expect(active).toBe(5);
    controller.abort(abort);
    await expect(result).rejects.toBe(abort);
    expect(active).toBe(0);
    expect(mockProcessSingleRepository).toHaveBeenCalledTimes(5);
  });

  it("drains the first aggregate read on abort without querying later repos or publishing", async () => {
    const controller = new AbortController();
    const deadline = new Error("collection deadline");
    mockFetchContributedRepositories.mockResolvedValue({
      userId: "user-id",
      dataComplete: true,
      repositories: [
        createGraphQLRepositoryFixture("first"),
        createGraphQLRepositoryFixture("later"),
      ],
    });
    mockProcessSingleRepository.mockResolvedValue(createRepositoryProcessingResult(10, 1, true));
    mockReadRepoWeeklyStatsRecord.mockImplementation(async () => {
      controller.abort(deadline);
      return null;
    });
    await expect(refreshGitHubActivityDataFromApi(controller.signal)).rejects.toBe(deadline);
    expect(mockReadRepoWeeklyStatsRecord).toHaveBeenCalledExactlyOnceWith("test-owner", "first");
    expect(mockWriteGitHubActivityRefreshRecord).not.toHaveBeenCalled();
  });

  it("uses complete historical calendars rather than repository commit subsets", async () => {
    vi.setSystemTime(new Date("2026-07-13T12:00:00Z"));
    try {
      mockFetchContributedRepositories.mockResolvedValue({
        userId: "user-id",
        dataComplete: true,
        repositories: [createGraphQLRepositoryFixture("current-repo")],
      });
      mockProcessSingleRepository.mockResolvedValue({
        ...createRepositoryProcessingResult(15, 3, true),
        olderThanYearCommits: 4,
      });
      mockReadRepoWeeklyStatsRecord.mockResolvedValue(null);
      mockFetchContributionYears.mockResolvedValue([2026, 2025, 2024]);
      const totals = new Map([
        ["2025-07-14T00:00:00.000Z/2026-07-13T23:59:59.999Z", 100],
        ["2025-01-01T00:00:00.000Z/2025-07-13T23:59:59.999Z", 300],
        ["2024-01-01T00:00:00.000Z/2024-12-31T23:59:59.999Z", 700],
      ]);
      mockFetchContributionCalendar.mockImplementation(async (_username, from, to) => {
        const total = totals.get(`${from}/${to}`);
        if (total === undefined) throw new Error(`Unexpected calendar range: ${from}/${to}`);
        return calendarResponse(total);
      });

      const result = await refreshGitHubActivityDataFromApi();
      expect(result?.trailingYearData.totalContributions).toBe(100);
      expect(result?.allTimeData.totalContributions).toBe(1100);
      expect(result?.allTimeData.allPriorYearCommits?.totalCommits).toBe(4);
      expect(persistedRefresh?.[1].totalContributions).toBe(1100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains historical contributions even without currently visible repositories", async () => {
    mockFetchContributionYears.mockResolvedValue([2022]);
    mockFetchContributionCalendar.mockImplementation(async (_username, from) =>
      calendarResponse(from?.startsWith("2022-") ? 75 : 0),
    );

    const result = await refreshGitHubActivityDataFromApi();
    expect(result?.allTimeData.totalContributions).toBe(75);
    expect(persistedRefresh?.[3]).toBe(GITHUB_ACTIVITY_WRITE_INTENTS.PRESERVE_HEALTHY_ACTIVITY);
  });

  it("publishes verified calendars without certifying incomplete repository coverage", async () => {
    mockFetchContributedRepositories.mockResolvedValue({
      userId: "user-id",
      repositories: [],
      dataComplete: false,
    });
    mockFetchContributionCalendar.mockResolvedValue(calendarResponse(75));

    const result = await refreshGitHubActivityDataFromApi();
    expect(result?.allTimeData.totalContributions).toBe(75);
    expect(result?.allTimeData.dataComplete).toBe(false);
    expect(persistedRefresh?.[1].dataComplete).toBe(false);
  });

  it("marks LOC incomplete if aggregate cache reads fail after successful repository processing", async () => {
    mockFetchContributedRepositories.mockResolvedValue({
      userId: "user-id",
      dataComplete: true,
      repositories: [createGraphQLRepositoryFixture("current-repo")],
    });
    mockProcessSingleRepository.mockResolvedValue(createRepositoryProcessingResult(100, 25, true));
    mockFetchContributionCalendar.mockResolvedValue(calendarResponse(10));
    mockReadRepoWeeklyStatsRecord.mockRejectedValue(new Error("Aggregate cache unavailable"));

    const result = await refreshGitHubActivityDataFromApi();
    expect(result?.allTimeData.totalContributions).toBe(10);
    expect(result?.trailingYearData.dataComplete).toBe(false);
    expect(result?.allTimeData.dataComplete).toBe(false);
    expect(persistedRefresh?.[1].dataComplete).toBe(false);
  });

  it("does not publish zero history when a historical calendar request fails", async () => {
    mockFetchContributionYears.mockResolvedValue([2022]);
    const failure = new Error("Historical calendar unavailable");
    mockFetchContributionCalendar.mockImplementation(async (_username, from) => {
      if (from?.startsWith("2022-")) throw failure;
      return calendarResponse(0);
    });

    await expect(refreshGitHubActivityDataFromApi()).rejects.toBe(failure);
    expect(persistedRefresh).toBeUndefined();
  });

  it("replaces stale aggregate data with a complete zero-repository result", async () => {
    const expectedResult: RefreshGitHubActivityResult = {
      trailingYearData: zeroSegment,
      allTimeData: zeroSegment,
    };
    await expect(refreshGitHubActivityDataFromApi()).resolves.toEqual(expectedResult);
    if (persistedRefresh === undefined) {
      throw new Error("The zero-repository refresh was not persisted.");
    }
    const [persistedActivity, persistedSummary, persistedAggregate, persistedIntent] =
      persistedRefresh;
    expect(mockWriteGitHubActivityRefreshRecord).toHaveBeenCalledOnce();
    expect(persistedActivity).toEqual({
      trailingYearData: zeroSegment,
      cumulativeAllTimeData: zeroSegment,
    });
    expect(persistedIntent).toBe(
      GITHUB_ACTIVITY_WRITE_INTENTS.REPLACE_EMPTY_CURRENT_REPOSITORY_SET,
    );
    expect(persistedAggregate).toEqual([]);
    expect(persistedSummary.totalContributions).toBe(0);
    expect(persistedSummary.totalLinesAdded).toBe(0);
    expect(persistedSummary.totalLinesRemoved).toBe(0);
    expect(persistedSummary.totalRepositoriesContributedTo).toBe(0);
    expect(persistedSummary.linesOfCodeByCategory).toEqual(createEmptyCategoryStats());
  });

  it("classifies an empty-set write refusal as preserved", async () => {
    mockWriteGitHubActivityRefreshRecord.mockResolvedValue(false);

    await expect(refreshGitHubActivityDataFromApi()).rejects.toBeInstanceOf(
      GitHubActivityRefreshPreservedError,
    );
    expect(mockWriteGitHubActivityRefreshRecord).toHaveBeenCalledTimes(1);
    expect(persistedRefresh).toBeUndefined();
  });

  it("propagates an empty-set persistence failure unchanged", async () => {
    const persistenceFailure = new Error("GitHub activity persistence unavailable");
    mockWriteGitHubActivityRefreshRecord.mockRejectedValue(persistenceFailure);

    await expect(refreshGitHubActivityDataFromApi()).rejects.toBe(persistenceFailure);
    expect(mockWriteGitHubActivityRefreshRecord).toHaveBeenCalledTimes(1);
    expect(persistedRefresh).toBeUndefined();
  });

  it("propagates the original GraphQL failure without persisting stale data", async () => {
    const graphQlFailure = new Error("GitHub GraphQL rate limit exceeded");
    mockFetchContributedRepositories.mockRejectedValue(graphQlFailure);

    await expect(refreshGitHubActivityDataFromApi()).rejects.toBe(graphQlFailure);
    expect(persistedRefresh).toBeUndefined();
  });

  it("returns null without persisting when GitHub API configuration is absent", async () => {
    mockIsGitHubApiConfigured.mockReturnValue(false);

    await expect(refreshGitHubActivityDataFromApi()).resolves.toBeNull();
    expect(persistedRefresh).toBeUndefined();
  });

  it("does not persist a partial refresh in dry-run mode", async () => {
    process.env.DRY_RUN = "true";

    await expect(refreshGitHubActivityDataFromApi()).rejects.toThrow(
      "skipped aggregate calculation in dry-run mode",
    );
    expect(mockWriteGitHubActivityRefreshRecord).not.toHaveBeenCalled();
    expect(persistedRefresh).toBeUndefined();
  });

  it("aggregates only the current repository identifiers", async () => {
    mockReadRepoWeeklyStatsRecord.mockResolvedValue({
      repoOwnerLogin: "current-owner",
      repoName: "current-repo",
      lastFetched: "2026-07-13T00:00:00.000Z",
      status: "complete",
      stats: [{ w: Date.parse("2026-07-06T00:00:00.000Z") / 1000, a: 12, d: 3, c: 1 }],
    });
    const result = await calculateAggregatedWeeklyActivity(["current-owner/current-repo"]);

    expect(mockReadRepoWeeklyStatsRecord).toHaveBeenCalledExactlyOnceWith(
      "current-owner",
      "current-repo",
    );
    expect(result?.aggregatedActivity).toEqual([
      { weekStartDate: "2026-07-06", linesAdded: 12, linesRemoved: 3 },
    ]);
  });

  it("counts all-time repositories in their own categories", async () => {
    const repositories = ["frontend-web", "frontend-client", "backend-api", "data-pipeline"].map(
      createGraphQLRepositoryFixture,
    );
    const resultsByRepository = new Map<string, SingleRepoProcessingResult>([
      ["frontend-web", createRepositoryProcessingResult(11, 3, true)],
      ["frontend-client", createRepositoryProcessingResult(6, 2, true)],
      ["backend-api", createRepositoryProcessingResult(4, 1, true)],
      ["data-pipeline", createRepositoryProcessingResult(0, 0, false)],
    ]);
    mockProcessSingleRepository.mockImplementation(
      async ({ repo }: SingleRepoProcessingInput): Promise<SingleRepoProcessingResult> => {
        const result = resultsByRepository.get(repo.name);
        if (result === undefined) {
          throw new Error(`Unexpected repository: ${repo.name}`);
        }
        return result;
      },
    );

    const result = await processRepositoryStats({
      repos: repositories,
      githubRepoOwner: "test-owner",
      trailingYearFromDate: new Date("2025-07-13T00:00:00.000Z"),
      now: new Date("2026-07-13T00:00:00.000Z"),
    });
    const expectedCategoryStats = createEmptyCategoryStats();
    expectedCategoryStats.frontend.linesAdded = 17;
    expectedCategoryStats.frontend.linesRemoved = 5;
    expectedCategoryStats.frontend.netChange = 12;
    expectedCategoryStats.frontend.repoCount = 2;
    expectedCategoryStats.backend.linesAdded = 4;
    expectedCategoryStats.backend.linesRemoved = 1;
    expectedCategoryStats.backend.netChange = 3;
    expectedCategoryStats.backend.repoCount = 1;

    expect(result.allTimeCategoryStats).toEqual(expectedCategoryStats);
  });

  it("classifies a preserved healthy write from a partial refresh", async () => {
    const repository = createGraphQLRepositoryFixture("pending-repo");
    mockFetchContributedRepositories.mockResolvedValue({
      userId: "user-id",
      dataComplete: true,
      repositories: [repository],
    });
    mockProcessSingleRepository.mockResolvedValue(
      createRepositoryProcessingResult(0, 0, false, false),
    );
    mockFetchContributionCalendar.mockResolvedValue(calendarResponse(0));
    mockReadRepoWeeklyStatsRecord.mockResolvedValue({
      repoOwnerLogin: "test-owner",
      repoName: "pending-repo",
      lastFetched: "2026-07-13T00:00:00.000Z",
      status: "complete",
      stats: [],
    });
    mockWriteGitHubActivityRefreshRecord.mockResolvedValue(false);

    await expect(refreshGitHubActivityDataFromApi()).rejects.toBeInstanceOf(
      GitHubActivityRefreshPreservedError,
    );
    expect(mockWriteGitHubActivityRefreshRecord).toHaveBeenCalledOnce();
  });
});
