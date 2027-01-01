/**
 * GitHub GraphQL Transport & Historical Repository Discovery
 *
 * @module data-access/github-graphql
 */

import { createGitHubGraphQLClient } from "@/lib/utils/graphql-client";
import { isOperationAllowed } from "@/lib/rate-limiter";
import { GITHUB_API_RATE_LIMIT_CONFIG } from "@/lib/constants";
import { retryGitHubOperation, waitForGitHubRetry } from "./github-refresh-budget";
import {
  GITHUB_ACTIVITY_UPSTREAM_RETRY,
  GitHubUpstreamUnavailableError,
} from "./github-refresh-outcome";
import {
  classifyGitHubGraphQLError,
  isRetryableGitHubGraphQLError,
  resolveGitHubGraphQLRetryDelay,
  throwIfGitHubRateLimited,
} from "./github-rate-limit";
import {
  GraphQLHistoricalRepositoriesResponseSchema,
  type GitHubContributedReposOptions,
  type GitHubGraphQLVariables,
  type GitHubRateLimitTracker,
  type GraphQLRepoNode,
  type HistoricalRepoYearEntry,
} from "@/types/github";

/** Upper bound on discovery requests so contributor lookups cannot exhaust the upstream quota. */
const MAX_DISCOVERY_REQUESTS = 64;
/** A contribution window listing this many repositories may be truncated, so it is split in half. */
const MAX_REPOSITORIES_PER_WINDOW = 100;
/** Refresh cached historical year repository inventories weekly to stay resilient to renames/deletions. */
const HISTORICAL_REPO_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const DAY_MS = 86_400_000;
const RATE_LIMIT_WAIT_MS = 200;

export function getGitHubApiToken(): string | undefined {
  return (
    process.env.GITHUB_ACCESS_TOKEN_COMMIT_GRAPH ||
    process.env.GITHUB_API_TOKEN ||
    process.env.GITHUB_TOKEN
  );
}

export async function waitForGitHubPermit(
  namespace: string,
  context: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  while (!isOperationAllowed(namespace, context, GITHUB_API_RATE_LIMIT_CONFIG)) {
    await waitForGitHubRetry(RATE_LIMIT_WAIT_MS, signal);
  }
}

let graphQLClient: ReturnType<typeof createGitHubGraphQLClient> | null = null;

function getGitHubGraphQLClient() {
  if (!graphQLClient) {
    const token = getGitHubApiToken();
    if (!token) {
      throw new Error("GitHub API token is not configured");
    }
    graphQLClient = createGitHubGraphQLClient(token, {
      debug: process.env.NODE_ENV === "development",
      // Retry the whole query below, including HTTP status errors, without nested retries.
      retryConfig: { maxRetries: 0 },
    });
  }
  return graphQLClient;
}

export async function queryGitHub(
  query: string,
  variables: GitHubGraphQLVariables,
  signal?: AbortSignal,
  rateLimitTracker?: GitHubRateLimitTracker,
): Promise<unknown> {
  throwIfGitHubRateLimited(rateLimitTracker);
  const client = getGitHubGraphQLClient();
  try {
    return await retryGitHubOperation(
      async () => {
        throwIfGitHubRateLimited(rateLimitTracker);
        try {
          return await client.query(
            query,
            variables,
            signal ? AbortSignal.any([signal]) : undefined,
          );
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof Error)) throw error;
          throw classifyGitHubGraphQLError(error, rateLimitTracker);
        }
      },
      {
        ...GITHUB_ACTIVITY_UPSTREAM_RETRY,
        isRetryable: isRetryableGitHubGraphQLError,
        resolveDelay: resolveGitHubGraphQLRetryDelay,
      },
      signal,
    );
  } catch (error) {
    if (error instanceof GitHubUpstreamUnavailableError && error.reason === "upstream-rate-limit") {
      rateLimitTracker?.recordRateLimit("graphql", error.resetAtMs);
    }
    throw error;
  }
}

/**
 * Recover historical contributed repositories across prior contribution years,
 * skipping years served by fresh DB cache and short-circuiting immediately on rate limits.
 */
export async function discoverHistoricalRepositories({
  username,
  years,
  repositories,
  tracker,
  signal,
  options,
}: {
  username: string;
  years: number[];
  repositories: Map<string, GraphQLRepoNode>;
  tracker: GitHubRateLimitTracker;
  signal?: AbortSignal | undefined;
  options?: GitHubContributedReposOptions | undefined;
}): Promise<boolean> {
  const now = new Date();
  const currentYear = now.getUTCFullYear();
  const tomorrow = Date.UTC(currentYear, now.getUTCMonth(), now.getUTCDate() + 1);
  const windows: Array<{ year: number; from: number; until: number }> = [];
  const yearTrackers = new Map<
    number,
    { repositories: Map<string, GraphQLRepoNode>; complete: boolean }
  >();

  for (const year of new Set(years)) {
    const cachedYear =
      year < currentYear ? options?.cachedHistoricalYears?.[String(year)] : undefined;
    if (cachedYear && now.getTime() - cachedYear.fetchedAt < HISTORICAL_REPO_CACHE_TTL_MS) {
      for (const repo of cachedYear.repositories) {
        if (!repo.isFork && !repositories.has(repo.id)) repositories.set(repo.id, repo);
      }
      continue;
    }
    const from = Date.UTC(year, 0, 1);
    const until = Math.min(Date.UTC(year + 1, 0, 1), tomorrow);
    if (from < until) {
      windows.push({ year, from, until });
      yearTrackers.set(year, { repositories: new Map(), complete: true });
    }
  }

  let dataComplete = true;
  let requests = 0;

  try {
    while (windows.length > 0) {
      signal?.throwIfAborted();
      throwIfGitHubRateLimited(tracker);
      if (requests >= MAX_DISCOVERY_REQUESTS) {
        dataComplete = false;
        for (const entry of windows) {
          const yearState = yearTrackers.get(entry.year);
          if (yearState) yearState.complete = false;
        }
        break;
      }
      const window = windows.pop();
      if (!window) break;
      requests++;
      const yearState = yearTrackers.get(window.year);
      try {
        await waitForGitHubPermit("github-graphql", "historical-repos", signal);
        const raw = await queryGitHub(
          `query($username: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $username) {
          contributionsCollection(from: $from, to: $to) {
            totalRepositoriesWithContributedCommits
            hasAnyRestrictedContributions
            commitContributionsByRepository(maxRepositories: 100) {
              repository { id name owner { login } nameWithOwner isFork isPrivate pushedAt }
            }
          }
        }
      }`,
          {
            username,
            from: new Date(window.from).toISOString(),
            to: new Date(window.until - 1).toISOString(),
          },
          signal,
          tracker,
        );
        signal?.throwIfAborted();
        const { contributionsCollection: collection } =
          GraphQLHistoricalRepositoriesResponseSchema.parse(raw).user;
        const identities = new Set(
          collection.commitContributionsByRepository.map((entry) => entry.repository.id),
        );
        for (const { repository } of collection.commitContributionsByRepository) {
          if (!repository.isFork) {
            if (!repositories.has(repository.id)) repositories.set(repository.id, repository);
            yearState?.repositories.set(repository.id, repository);
          }
        }
        if (collection.hasAnyRestrictedContributions) {
          dataComplete = false;
          if (yearState) yearState.complete = false;
        }
        if (identities.size !== collection.totalRepositoriesWithContributedCommits) {
          const days = (window.until - window.from) / DAY_MS;
          if (identities.size >= MAX_REPOSITORIES_PER_WINDOW && days > 1) {
            const middle = window.from + Math.floor(days / 2) * DAY_MS;
            windows.push(
              { year: window.year, from: window.from, until: middle },
              { year: window.year, from: middle, until: window.until },
            );
          } else {
            dataComplete = false;
            if (yearState) yearState.complete = false;
          }
        }
      } catch (error) {
        if (yearState) yearState.complete = false;
        signal?.throwIfAborted();
        if (
          error instanceof GitHubUpstreamUnavailableError &&
          error.reason === "upstream-rate-limit"
        ) {
          throw error;
        }
        dataComplete = false;
        console.warn(
          "[GitHub] Historical repository inventory incomplete:",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  } finally {
    for (const entry of windows) {
      const pendingState = yearTrackers.get(entry.year);
      if (pendingState) pendingState.complete = false;
    }
    if (!signal?.aborted && options?.onHistoricalYearsResolved) {
      const resolvedYears: Record<string, HistoricalRepoYearEntry> = {};
      for (const [year, yearState] of yearTrackers.entries()) {
        if (year < currentYear && yearState.complete) {
          resolvedYears[String(year)] = {
            fetchedAt: now.getTime(),
            repositories: [...yearState.repositories.values()],
          };
        }
      }
      if (Object.keys(resolvedYears).length > 0) {
        options.onHistoricalYearsResolved(resolvedYears);
      }
    }
  }

  return dataComplete;
}
