import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  isolateSchedulerSmokeInputs,
  schedulerSmokeCommand,
} from "../../config/vitest/scheduler-smoke";
import type { GraphQLRepoNode } from "@/types/github";
import { parseTestLimit } from "@/lib/constants/cli-flags";
import { unifiedBookmarkSchema } from "@/types/schemas/bookmark";
import type {
  fetchContributedRepositories,
  fetchContributorStats as realFetchContributorStats,
} from "@/lib/data-access/github-api";
import type {
  readRepoWeeklyStatsRecord,
  writeRepoWeeklyStatsRecord,
} from "@/lib/data-access/github-storage";
import type { readRepoCsvChecksum } from "@/lib/db/queries/github-activity";
import type { writeRepoCsvChecksumToDb } from "@/lib/db/mutations/github-activity";

const buildRepoNode = (owner: string, name: string): GraphQLRepoNode => ({
  id: `${owner}/${name}`,
  name,
  owner: { login: owner },
  nameWithOwner: `${owner}/${name}`,
  isFork: false,
  isPrivate: false,
});

describe("Data updater CLI smoke", () => {
  const { mode, args, env, timeout } = schedulerSmokeCommand();

  it(
    `runs the data updater in ${mode} mode`,
    () => {
      const stdout = execFileSync(process.execPath, args, {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        timeout,
      });

      expect(stdout).toContain("[DataFetchManager] CLI execution started. Args:");
      if (mode === "DRY") {
        expect(stdout).toContain("DRY RUN mode - skipping all update processes");
        return;
      }
      expect(stdout).toContain("[DataUpdaterCLI] All tasks complete.");
      expect(stdout).not.toContain("│ (index) │ Operation");
    },
    timeout,
  );
});

it("limits the number of logo domains processed by the updater", async () => {
  const bookmarkRows = ["first.example", "second.example"].map((domain) =>
    unifiedBookmarkSchema.parse({
      id: domain,
      url: `https://${domain}/`,
      domain,
      title: domain,
      description: "",
      slug: domain,
      tags: [],
      dateBookmarked: "2026-06-10T00:00:00Z",
      sourceUpdatedAt: "2026-06-10T00:00:00Z",
    }),
  );
  using bookmarkReads = vi.doMock(import("@/lib/db/queries/bookmarks"), () => ({
    getAllBookmarks: () => Promise.resolve(bookmarkRows),
  }));
  using manifestWrites = vi.doMock(import("@/lib/db/mutations/image-manifests"), () => ({
    writeAllImageManifests: () => Promise.resolve(),
  }));
  using storageObjects = vi.doMock(import("@/lib/s3/objects"), () => ({
    checkIfS3ObjectExists: () => Promise.resolve(true),
    listS3Objects: () => Promise.resolve([]),
  }));
  using blockedFetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected HTTP request"));
  vi.stubEnv("IS_DATA_UPDATER", "true");

  try {
    const { DataFetchManager } = await import("@/lib/server/data-fetch-manager");
    const manager = new DataFetchManager();

    const limited = await manager.fetchData({ logos: true, testLimit: 1 });
    expect(limited.find(({ operation }) => operation === "logos")).toMatchObject({
      success: true,
      itemsProcessed: 1,
    });

    const two = await manager.fetchData({ logos: true, testLimit: 2 });
    expect(two.find(({ operation }) => operation === "logos")).toMatchObject({
      success: true,
      itemsProcessed: 2,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

describe("GitHub stats updater log severity", () => {
  it.each(["pending", "unavailable"])(
    "reports %s repository stats as info while marking data incomplete",
    async (kind) => {
      vi.resetModules();
      class PendingStats extends Error {}
      class RateLimitedStats extends Error {}
      class UnavailableStats extends Error {}
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      vi.doMock("@/lib/data-access/github-api", () => ({
        fetchContributorStats: vi
          .fn<typeof realFetchContributorStats>()
          .mockRejectedValue(kind === "pending" ? new PendingStats() : new UnavailableStats()),
        GitHubContributorStatsPendingError: PendingStats,
        GitHubContributorStatsRateLimitError: RateLimitedStats,
        GitHubContributorStatsUnavailableError: UnavailableStats,
      }));
      vi.doMock("@/lib/data-access/github-storage", () => ({
        readRepoWeeklyStatsRecord: vi
          .fn<typeof readRepoWeeklyStatsRecord>()
          .mockResolvedValue(null),
        writeRepoWeeklyStatsRecord: vi.fn<typeof writeRepoWeeklyStatsRecord>(),
      }));

      try {
        const { processSingleRepository } = await import("@/lib/data-access/github-repo-processor");
        const result = await processSingleRepository({
          repo: buildRepoNode("owner", "repo"),
          githubRepoOwner: "owner",
          trailingYearFromDate: new Date("2025-06-10T00:00:00.000Z"),
          now: new Date("2026-06-10T00:00:00.000Z"),
        });

        expect(result.dataComplete).toBe(false);
        expect(result.hasAllTimeData).toBe(false);
        expect(infoSpy).toHaveBeenCalledWith(
          kind === "pending"
            ? "[GitHub-Repo] Stats generating for owner/repo"
            : "[GitHub-Repo] LOC unavailable for owner/repo; retaining cached statistics if present (GitHub 10,000-commit limit)",
        );
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
        vi.doUnmock("@/lib/data-access/github-api");
        vi.doUnmock("@/lib/data-access/github-storage");
      }
    },
  );

  it.each(["pending", "unavailable"])(
    "uses canonical %s contributor stats handling during CSV repair",
    async (kind) => {
      vi.resetModules();
      class PendingStats extends Error {}
      class RateLimitedStats extends Error {}
      class UnavailableStats extends Error {}
      const fetchContributorStats = vi
        .fn<typeof realFetchContributorStats>()
        .mockRejectedValue(kind === "pending" ? new PendingStats() : new UnavailableStats());
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

      vi.doMock("@/lib/data-access/github-api", () => ({
        fetchContributedRepositories: vi
          .fn<typeof fetchContributedRepositories>()
          .mockResolvedValue({
            dataComplete: true,
            userId: "user-id",
            repositories: [buildRepoNode("owner", "repo")],
          }),
        fetchContributorStats,
        GitHubContributorStatsPendingError: PendingStats,
        GitHubContributorStatsRateLimitError: RateLimitedStats,
        GitHubContributorStatsUnavailableError: UnavailableStats,
        getGitHubUsername: () => "owner",
        isGitHubApiConfigured: () => true,
      }));
      vi.doMock("@/lib/data-access/github-storage", () => ({
        readRepoWeeklyStatsRecord: vi
          .fn<typeof readRepoWeeklyStatsRecord>()
          .mockResolvedValue(null),
        writeRepoWeeklyStatsRecord: vi.fn<typeof writeRepoWeeklyStatsRecord>(),
      }));
      vi.doMock("@/lib/db/queries/github-activity", () => ({
        readRepoCsvChecksum: vi.fn<typeof readRepoCsvChecksum>(),
      }));
      vi.doMock("@/lib/db/mutations/github-activity", () => ({
        writeRepoCsvChecksumToDb: vi.fn<typeof writeRepoCsvChecksumToDb>(),
      }));

      try {
        const { detectAndRepairCsvFiles } = await import("@/lib/data-access/github-csv-repair");
        const result = await detectAndRepairCsvFiles();

        expect(result.scannedRepos).toBe(1);
        expect(result.failedRepairs).toBe(1);
        expect(fetchContributorStats).toHaveBeenCalledWith("owner", "repo", "owner", undefined);
        expect(infoSpy).toHaveBeenCalledWith(
          kind === "pending"
            ? "[GitHub-CSV] Stats generating for owner/repo"
            : "[GitHub-CSV] LOC unavailable for owner/repo (GitHub 10,000-commit limit)",
        );
        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining("[GitHub-CSV] Invalid stats"),
        );
      } finally {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
        vi.doUnmock("@/lib/data-access/github-api");
        vi.doUnmock("@/lib/data-access/github-storage");
        vi.doUnmock("@/lib/db/queries/github-activity");
        vi.doUnmock("@/lib/db/mutations/github-activity");
      }
    },
  );
});

describe("Data updater child environment", () => {
  const bookmarkInputs = {
    BOOKMARKS_API_URL: "https://bookmarks.example.test/api/v1/",
    BOOKMARKS_LIST_ID: "smoke-list",
    BOOKMARK_BEARER_TOKEN: "fixture-token",
  };
  const parentEnv = process.env;

  beforeEach(() => {
    process.env = {
      NODE_ENV: "test",
      ...bookmarkInputs,
      DATABASE_URL: "postgresql://127.0.0.1:1/scheduler_fixture",
      DEPLOYMENT_ENV: "production",
      S3_SERVER_URL: "http://127.0.0.1:1",
      S3_BUCKET: "fixture-bucket",
      S3_ACCESS_KEY_ID: "fixture-key",
      S3_SECRET_ACCESS_KEY: "fixture-secret",
      S3_REGION: "us-east-1",
      NEXT_PUBLIC_S3_CDN_URL: "https://cdn.example.test",
      AUDIOBOOKSHELF_URL: "https://audiobooks.example.test",
      AUDIOBOOKSHELF_API_KEY: "fixture-audiobooks-key",
      AUDIOBOOKSHELF_LIBRARY_ID: "fixture-library",
      GITHUB_TOKEN: "fixture-github-token",
      S3_READ_ONLY: "false",
    };
  });

  afterEach(() => {
    isolateSchedulerSmokeInputs(undefined);
    process.env = parentEnv;
  });

  it.each(["NORMAL", "FULL"])("passes the bookmark settings only to the %s child", (mode) => {
    process.env.S3_TEST_MODE = mode;
    isolateSchedulerSmokeInputs(expect.getState().testPath);

    const { args, env } = schedulerSmokeCommand();
    expect(parseTestLimit(args)).toBe(mode === "NORMAL" ? 1 : undefined);
    expect(env).toMatchObject({ ...bookmarkInputs, S3_TEST_MODE: mode, NODE_ENV: "test" });
    expect(env.S3_READ_ONLY).toBeUndefined();
    for (const key of [...Object.keys(bookmarkInputs), "S3_TEST_MODE"]) {
      expect(process.env[key]).toBeUndefined();
    }
  });

  it("gives the default child no injected settings", () => {
    isolateSchedulerSmokeInputs(expect.getState().testPath);

    expect(schedulerSmokeCommand().env).toEqual({
      NODE_ENV: "test",
      VERBOSE: "true",
      DRY_RUN: "true",
    });
  });

  it.each([
    { mode: "DRY", expectedToken: bookmarkInputs.BOOKMARK_BEARER_TOKEN },
    { mode: "FULL", expectedToken: undefined },
  ])("keeps the separate bookmark API smoke isolated in $mode", ({ mode, expectedToken }) => {
    process.env.S3_TEST_MODE = mode;
    isolateSchedulerSmokeInputs(resolve(import.meta.dirname, "bookmarks-api.smoke.test.ts"));

    expect(process.env.BOOKMARK_BEARER_TOKEN).toBe(expectedToken);
    expect(process.env.S3_TEST_MODE).toBeUndefined();
    expect(schedulerSmokeCommand).toThrow(
      "Scheduler smoke must run with the website Vitest setup.",
    );
  });

  it.each([
    { key: "BOOKMARKS_API_URL", invalidInput: "ftp://bookmarks.example.test" },
    { key: "BOOKMARKS_LIST_ID", invalidInput: "other/list" },
    { key: "BOOKMARK_BEARER_TOKEN", invalidInput: " " },
  ])("refuses to launch when $key is invalid", ({ key, invalidInput }) => {
    process.env.S3_TEST_MODE = "NORMAL";
    process.env[key] = invalidInput;
    isolateSchedulerSmokeInputs(expect.getState().testPath);

    expect(schedulerSmokeCommand).toThrow(
      `NORMAL scheduler smoke requires valid injected settings: ${key}.`,
    );
  });

  it("refuses an unknown mode", () => {
    process.env.S3_TEST_MODE = "LIVE";
    isolateSchedulerSmokeInputs(expect.getState().testPath);

    expect(schedulerSmokeCommand).toThrow("S3_TEST_MODE must be DRY, NORMAL, or FULL.");
  });
});
