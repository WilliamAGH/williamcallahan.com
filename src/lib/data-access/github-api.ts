/**
 * GitHub API Client Module
 *
 * Handles all direct interactions with GitHub's GraphQL and REST APIs
 * Includes rate limiting, retries, and proper error handling
 *
 * @module data-access/github-api
 */

/** GitHub API status codes */
const HTTP_ACCEPTED = 202;
const HTTP_NO_CONTENT = 204;
/** Repository histories this large are not counted by the commit-count query. */
const COMMIT_COUNT_UNAVAILABLE_AT = 10_000;

import { fetchWithTimeout } from "@/lib/utils/http-client";
import { debugLog } from "@/lib/utils/debug";
import { RETRY_CONFIGS } from "@/lib/utils/retry";
import type { FetchOptions } from "@/types/http";
import { retryGitHubOperation, waitForGitHubRetry } from "./github-refresh-budget";
import {
  discoverHistoricalRepositories,
  getGitHubApiToken,
  queryGitHub,
  waitForGitHubPermit,
} from "./github-graphql";
import {
  createGitHubRateLimitTracker,
  HTTP_FORBIDDEN,
  HTTP_NOT_MODIFIED,
  HTTP_TOO_MANY_REQUESTS,
  parseGitHubRateLimitSignal,
  parseRetryAfterMs,
} from "./github-rate-limit";
import {
  GitHubGraphQLContributionResponseSchema,
  GraphQLUserContributionsResponseSchema,
  GraphQLContributionYearsResponseSchema,
  GraphQLRepositoryCommitCountResponseSchema,
  ContributorStatsResponseSchema,
  type GitHubContributedReposOptions,
  type GitHubContributedReposResult,
  type GitHubContributorStatsRequestOptions,
  type GitHubRateLimitTracker,
  type GraphQLRepoNode,
  type GraphQLUserContributionsResponse,
  type GithubContributorStatsEntry,
} from "@/types/github";

const GITHUB_REPO_OWNER = process.env.GITHUB_REPO_OWNER || "WilliamAGH";

// Create configured HTTP client for GitHub REST API using consolidated configuration
export const githubHttpClient = (url: string, options?: FetchOptions) =>
  retryGitHubOperation(
    () =>
      fetchWithTimeout(url, {
        ...options,
        signal: options?.signal ? AbortSignal.any([options.signal]) : undefined,
      }),
    RETRY_CONFIGS.GITHUB_API,
    options?.signal ?? undefined,
  );

// Custom error to indicate that the GitHub /stats/contributors endpoint
// has returned HTTP 202 (stats are being generated). This allows callers to
// distinguish an expected pending state from an actual fetch/parsing failure.
export class GitHubContributorStatsPendingError extends Error {
  constructor(message: string = "GitHub contributor stats are still being generated (HTTP 202)") {
    super(message);
    this.name = "GitHubContributorStatsPendingError";
  }
}

// Custom error for GitHub rate limiting
export class GitHubContributorStatsRateLimitError extends Error {
  readonly resetAtMs?: number | undefined;
  readonly retryAfterMs?: number | undefined;

  constructor(
    message: string = "GitHub API rate limit hit (HTTP 403)",
    resetAtMs?: number,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubContributorStatsRateLimitError";
    this.resetAtMs = resetAtMs;
    this.retryAfterMs = retryAfterMs;
  }
}

/** GitHub explicitly withholds LOC on repositories with at least 10,000 commits. */
export class GitHubContributorStatsUnavailableError extends Error {
  constructor() {
    super("LOC statistics unavailable: repository has at least 10,000 commits.");
    this.name = "GitHubContributorStatsUnavailableError";
  }
}

/**
 * Fetch contributed repositories for a user
 */
export async function fetchContributedRepositories(
  username: string,
  signal?: AbortSignal,
  options?: GitHubContributedReposOptions,
): Promise<GitHubContributedReposResult> {
  const tracker = options?.rateLimitTracker ?? createGitHubRateLimitTracker();
  const repositories = new Map<string, GraphQLRepoNode>();
  let cursor: string | null = null;
  let userId: string;
  do {
    await waitForGitHubPermit("github-graphql", "contributed-repos", signal);
    const rawResponse = await queryGitHub(
      `
    query($username: String!, $cursor: String) {
      user(login: $username) {
        id
        repositoriesContributedTo(
          first: 100,
          after: $cursor,
          contributionTypes: [COMMIT],
          includeUserRepositories: true,
          orderBy: { field: PUSHED_AT, direction: DESC }
        ) {
          nodes { id name owner { login } nameWithOwner isFork isPrivate pushedAt }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
    `,
      { username, cursor },
      signal,
      tracker,
    );

    const response = GitHubGraphQLContributionResponseSchema.parse(rawResponse);
    const { user } = response;

    if (!user?.id) {
      throw new Error(`Failed to fetch user ID for ${username}`);
    }

    userId = user.id;
    for (const repo of user.repositoriesContributedTo.nodes) {
      if (!repo.isFork) repositories.set(repo.id, repo);
    }
    const { hasNextPage, endCursor } = user.repositoriesContributedTo.pageInfo;
    if (hasNextPage && (!endCursor || endCursor === cursor)) {
      throw new Error("GitHub repository pagination did not advance");
    }
    cursor = hasNextPage ? endCursor : null;
  } while (cursor);

  // The recent connection is not a lifetime inventory. Recover older repositories from
  // every contribution year, deduplicating canonical identities across periods/renames.
  const years = await fetchContributionYears(username, signal, tracker);
  const dataComplete = await discoverHistoricalRepositories({
    username,
    years,
    repositories,
    tracker,
    signal,
    options,
  });

  return {
    userId,
    repositories: [...repositories.values()],
    dataComplete,
    contributionYears: years,
  };
}

/** Discover every contribution year, independently of repository visibility. */
export async function fetchContributionYears(
  username: string,
  signal?: AbortSignal,
  rateLimitTracker?: GitHubRateLimitTracker,
): Promise<number[]> {
  await waitForGitHubPermit("github-graphql", "contribution-years", signal);
  const response = await queryGitHub(
    `query($username: String!) {
      user(login: $username) { contributionsCollection { contributionYears } }
    }`,
    { username },
    signal,
    rateLimitTracker,
  );
  return GraphQLContributionYearsResponseSchema.parse(response).user.contributionsCollection
    .contributionYears;
}

/**
 * Fetch contribution calendar data
 */
export async function fetchContributionCalendar(
  username: string,
  from?: string,
  to?: string,
  signal?: AbortSignal,
  rateLimitTracker?: GitHubRateLimitTracker,
): Promise<GraphQLUserContributionsResponse> {
  await waitForGitHubPermit("github-graphql", "contribution-calendar", signal);

  const rawResponse = await queryGitHub(
    `
    query($username: String!, $from: DateTime, $to: DateTime) {
      user(login: $username) {
        contributionsCollection(from: $from, to: $to) {
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                contributionCount
                contributionLevel
                date
              }
            }
          }
        }
      }
    }
    `,
    { username, from, to },
    signal,
    rateLimitTracker,
  );

  return GraphQLUserContributionsResponseSchema.parse(rawResponse);
}

/**
 * Fetch contributor stats from REST API with optional ETag and rate-limit short-circuit.
 */
export async function fetchContributorStats(
  owner: string,
  name: string,
  contributorLogin: string,
  signal?: AbortSignal,
  options?: GitHubContributorStatsRequestOptions,
): Promise<GithubContributorStatsEntry[]> {
  const maxAttempts = Number(process.env.GITHUB_STATS_PENDING_MAX_ATTEMPTS ?? "4");
  const initialDelayMs = Number(process.env.GITHUB_STATS_PENDING_DELAY_MS ?? "10000"); // 10s default

  let attempt = 0;
  let currentDelay = initialDelayMs;

  while (attempt < maxAttempts) {
    if (options?.rateLimitTracker?.isRateLimited()) {
      const resetAtMs = options.rateLimitTracker.getResetAtMs() ?? undefined;
      throw new GitHubContributorStatsRateLimitError(
        `GitHub rate limit cooldown active for ${owner}/${name}.`,
        resetAtMs,
      );
    }

    attempt++;
    await waitForGitHubPermit("github-rest", "contributor-stats", signal);

    const requestHeaders: Record<string, string> = {
      Authorization: `token ${getGitHubApiToken()}`,
      Accept: "application/vnd.github.v3+json",
    };
    if (options?.etag) {
      requestHeaders["If-None-Match"] = options.etag;
    }

    const url = `https://api.github.com/repos/${owner}/${name}/stats/contributors`;
    const response = await githubHttpClient(url, {
      signal,
      headers: requestHeaders,
    });

    if (response.status === HTTP_NOT_MODIFIED) {
      const responseEtag = response.headers.get("etag") ?? options?.etag ?? null;
      options?.onNotModified?.(responseEtag);
      return [];
    }

    // Explicitly detect HTTP 202 – GitHub is preparing the statistics.
    if (response.status === HTTP_ACCEPTED) {
      // If we have more attempts remaining, wait and retry; otherwise propagate pending error.
      if (attempt < maxAttempts) {
        debugLog(
          `GitHub contributor stats still pending for ${owner}/${name} (attempt ${attempt}/${maxAttempts}). Retrying in ${currentDelay}ms`,
          "info",
        );
        await waitForGitHubRetry(currentDelay, signal);
        currentDelay *= 2; // exponential back-off
        continue;
      }
      throw new GitHubContributorStatsPendingError(
        `Contributor stats for ${owner}/${name} are still generating on GitHub (HTTP 202) after ${maxAttempts} attempts.`,
      );
    }

    if (response.status === HTTP_NO_CONTENT) {
      options?.onEtag?.(response.headers.get("etag"));
      return [];
    }

    if (response.status === HTTP_FORBIDDEN || response.status === HTTP_TOO_MANY_REQUESTS) {
      const errorBody = await response.text().catch(() => "");
      const rateLimitSignal = parseGitHubRateLimitSignal(
        response.status,
        response.headers,
        errorBody,
      );
      if (rateLimitSignal) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const effectiveResetAtMs =
          options?.rateLimitTracker?.recordRateLimit("rest", rateLimitSignal.resetAtMs) ??
          rateLimitSignal.resetAtMs;
        throw new GitHubContributorStatsRateLimitError(
          `GitHub rate limit encountered fetching contributor stats for ${owner}/${name} (HTTP ${response.status}).`,
          effectiveResetAtMs,
          retryAfterMs,
        );
      }
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    }

    if (!response.ok) {
      throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
    }

    options?.onEtag?.(response.headers.get("etag"));

    const contributorsData: unknown = await response.json();
    const result = ContributorStatsResponseSchema.safeParse(contributorsData);

    if (!result.success) {
      // If the data isn't an array yet, GitHub may still be generating stats.
      // Treat this the same as 202 pending so callers can retry later.
      throw new GitHubContributorStatsPendingError(
        `GitHub returned unparseable contributor stats for ${owner}/${name}; stats may still be generating.`,
      );
    }

    // Zero LOC is also GitHub's sentinel for >=10,000-commit repositories. Only
    // consult history for ambiguous responses; small binary-only changes remain valid zero LOC.
    const ambiguousLoc = result.data.some(
      (entry) =>
        entry.author?.login.toLowerCase() === contributorLogin.toLowerCase() &&
        entry.weeks.some((week) => week.c > 0) &&
        entry.weeks.every((week) => week.a === 0 && week.d === 0),
    );
    if (ambiguousLoc) {
      await waitForGitHubPermit("github-graphql", "repository-commit-count", signal);
      const raw = await queryGitHub(
        `query($owner: String!, $name: String!) {
        repository(owner: $owner, name: $name) {
          defaultBranchRef { target { ... on Commit { history(first: 1) { totalCount } } } }
        }
      }`,
        { owner, name },
        signal,
        options?.rateLimitTracker,
      );
      signal?.throwIfAborted();
      const repository = GraphQLRepositoryCommitCountResponseSchema.parse(raw).repository;
      const commitCount = repository?.defaultBranchRef?.target?.history.totalCount;
      if (commitCount === undefined) {
        throw new Error("LOC statistics unavailable: repository history is inaccessible.");
      }
      if (commitCount >= COMMIT_COUNT_UNAVAILABLE_AT)
        throw new GitHubContributorStatsUnavailableError();
    }
    return result.data;
  }
  // If loop exits unexpectedly without return, throw pending error
  throw new GitHubContributorStatsPendingError(
    `Contributor stats for ${owner}/${name} did not become available after ${maxAttempts} attempts.`,
  );
}

/**
 * Check if API is configured
 */
export function isGitHubApiConfigured(): boolean {
  return !!getGitHubApiToken();
}

/**
 * Get configured GitHub username
 */
export function getGitHubUsername(): string {
  return GITHUB_REPO_OWNER;
}
