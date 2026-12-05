import { execFileSync } from "node:child_process";
import { schedulerSmokeCommand } from "../../config/vitest/scheduler-smoke";
import type { GraphQLRepoNode } from "@/types/github";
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
      if (mode === "NORMAL") {
        expect(stdout).toContain("[DataUpdaterCLI] Applying test limit of 1");
      }
    },
    timeout,
  );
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
