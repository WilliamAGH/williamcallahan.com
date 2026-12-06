import type * as HttpClient from "@/lib/utils/http-client";
import type * as RateLimiter from "@/lib/rate-limiter";
import { createGitHubRateLimitTracker } from "@/lib/data-access/github-rate-limit";

describe("GitHub Rate-Limit Signals & Interrupted Historical Discovery", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("distinguishes non-rate-limit 403s, ignores reset when remaining > 0, and caps absurd reset delays", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_API_TOKEN", "test-token");
    const nowMs = 1_780_000_000_000;
    const { parseGitHubRateLimitSignal, parseRateLimitResetMs } =
      await import("@/lib/data-access/github-rate-limit");
    expect(parseRateLimitResetMs(String(Math.floor(nowMs / 1000) + 10 * 86_400), nowMs)).toBe(
      86_400_000,
    );
    expect(
      parseGitHubRateLimitSignal(
        429,
        new Headers({
          "retry-after": "15",
          "x-ratelimit-remaining": "5",
          "x-ratelimit-reset": String(Math.floor(nowMs / 1000) + 1800),
        }),
        undefined,
        nowMs,
      )?.delayMs,
    ).toBe(15_000);

    vi.doMock("@/lib/utils/http-client", () => ({
      fetchWithTimeout: vi
        .fn<typeof HttpClient.fetchWithTimeout>()
        .mockResolvedValue(new Response("forbidden", { status: 403 })),
    }));
    vi.doMock("@/lib/rate-limiter", () => ({
      isOperationAllowed: vi.fn<typeof RateLimiter.isOperationAllowed>(() => true),
    }));
    try {
      const { fetchContributorStats } = await import("@/lib/data-access/github-api");
      const tracker = createGitHubRateLimitTracker();
      await expect(
        fetchContributorStats("owner", "repo", "owner", undefined, { rateLimitTracker: tracker }),
      ).rejects.toThrow("GitHub API error: 403");
      expect(tracker.isRateLimited()).toBe(false);
    } finally {
      vi.doUnmock("@/lib/utils/http-client");
      vi.doUnmock("@/lib/rate-limiter");
    }
  });

  it("emits completed historical years even when interrupted mid-loop by upstream rate limit", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_API_TOKEN", "test-token");
    let callIdx = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockImplementation(async () =>
        ++callIdx === 1
          ? new Response(
              JSON.stringify({
                data: {
                  user: {
                    contributionsCollection: {
                      totalRepositoriesWithContributedCommits: 1,
                      hasAnyRestrictedContributions: false,
                      commitContributionsByRepository: [
                        {
                          repository: {
                            id: "r1",
                            name: "a",
                            owner: { login: "o" },
                            nameWithOwner: "o/a",
                            isFork: false,
                            isPrivate: false,
                            pushedAt: "2024-01-01T00:00:00Z",
                          },
                        },
                      ],
                    },
                  },
                },
              }),
              { status: 200 },
            )
          : new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
              status: 403,
              headers: { "x-ratelimit-remaining": "0", "retry-after": "60" },
            }),
      ),
    );
    const { discoverHistoricalRepositories } = await import("@/lib/data-access/github-graphql");
    const batches: Record<string, unknown>[] = [];
    await expect(
      discoverHistoricalRepositories({
        username: "o",
        years: [2024, 2025],
        repositories: new Map(),
        tracker: createGitHubRateLimitTracker(),
        options: {
          onHistoricalYearsResolved: (years) => batches.push(years),
        },
      }),
    ).rejects.toMatchObject({ reason: "upstream-rate-limit" });
    expect(Object.keys(batches[0] ?? {})).toEqual(["2025"]);
  });
});
