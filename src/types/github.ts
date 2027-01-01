import { z } from "zod/v4";
import {
  repoRawWeeklyStatSchema,
  type GitHubActivitySegment,
  type GitHubActivitySummary,
} from "./schemas/github-storage";

/**
 * GitHub Activity Types
 *
 * Type definitions for fetching and displaying GitHub contribution data.
 */

/**
 * Schema for GitHub GraphQL repository node
 */
export const GraphQLRepoNodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  owner: z.object({
    login: z.string(),
  }),
  nameWithOwner: z.string(),
  isFork: z.boolean(),
  isPrivate: z.boolean(),
  pushedAt: z.string().nullable().optional(),
});

export type GraphQLRepoNode = z.infer<typeof GraphQLRepoNodeSchema>;

export const historicalRepoYearEntrySchema = z.object({
  fetchedAt: z.number().int().nonnegative(),
  repositories: z.array(GraphQLRepoNodeSchema),
});

export type HistoricalRepoYearEntry = z.infer<typeof historicalRepoYearEntrySchema>;

export const historicalRepoInventoryCacheSchema = z.object({
  username: z.string(),
  years: z.record(z.string(), historicalRepoYearEntrySchema),
});

export type HistoricalRepoInventoryCache = z.infer<typeof historicalRepoInventoryCacheSchema>;

/**
 * Schema for GitHub GraphQL contribution response
 */
export const GitHubGraphQLContributionResponseSchema = z.object({
  user: z
    .object({
      id: z.string().optional(), // User's Node ID
      repositoriesContributedTo: z.object({
        nodes: z.array(GraphQLRepoNodeSchema),
        pageInfo: z.object({
          hasNextPage: z.boolean(),
          endCursor: z.string().nullable(),
        }),
      }),
    })
    .nullable(),
});

export type GitHubGraphQLContributionResponse = z.infer<
  typeof GitHubGraphQLContributionResponseSchema
>;

export const GraphQLContributionYearsResponseSchema = z.object({
  user: z.object({
    contributionsCollection: z.object({
      contributionYears: z.array(z.number().int().positive()),
    }),
  }),
});

export const GraphQLHistoricalRepositoriesResponseSchema = z.object({
  user: z.object({
    contributionsCollection: z.object({
      totalRepositoriesWithContributedCommits: z.number().int().nonnegative(),
      hasAnyRestrictedContributions: z.boolean(),
      commitContributionsByRepository: z.array(z.object({ repository: GraphQLRepoNodeSchema })),
    }),
  }),
});

export const GraphQLRepositoryCommitCountResponseSchema = z.object({
  repository: z
    .object({
      defaultBranchRef: z
        .object({
          target: z
            .object({ history: z.object({ totalCount: z.number().int().nonnegative() }) })
            .nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

/**
 * Schema for GitHub author
 */
export const GithubAuthorSchema = z.object({
  login: z.string(),
  id: z.number().optional(),
  avatar_url: z.string().optional(),
});

export type GithubAuthor = z.infer<typeof GithubAuthorSchema>;

/**
 * Schema for contributor stats entry from GitHub API
 */
export const GithubContributorStatsEntrySchema = z.object({
  author: GithubAuthorSchema.nullable(),
  weeks: z.array(repoRawWeeklyStatSchema),
  total: z.number().optional(), // Total commits for this contributor in this repo
});

export type GithubContributorStatsEntry = z.infer<typeof GithubContributorStatsEntrySchema>;

// Schema for the full contributor stats API response
export const ContributorStatsResponseSchema = z.array(GithubContributorStatsEntrySchema);

// --- START: GitHub GraphQL Contribution Calendar Schemas ---
export const GraphQLContributionDaySchema = z.object({
  contributionCount: z.number(),
  contributionLevel: z.enum([
    "NONE",
    "FIRST_QUARTILE",
    "SECOND_QUARTILE",
    "THIRD_QUARTILE",
    "FOURTH_QUARTILE",
  ]),
  date: z.string(), // YYYY-MM-DD
});

export type GraphQLContributionDay = z.infer<typeof GraphQLContributionDaySchema>;

export const GraphQLContributionWeekSchema = z.object({
  contributionDays: z.array(GraphQLContributionDaySchema),
});

export type GraphQLContributionWeek = z.infer<typeof GraphQLContributionWeekSchema>;

export const GraphQLContributionCalendarSchema = z.object({
  totalContributions: z.number(),
  weeks: z.array(GraphQLContributionWeekSchema),
});

export type GraphQLContributionCalendar = z.infer<typeof GraphQLContributionCalendarSchema>;

export const GraphQLContributionsCollectionSchema = z.object({
  contributionCalendar: GraphQLContributionCalendarSchema,
});

export type GraphQLContributionsCollection = z.infer<typeof GraphQLContributionsCollectionSchema>;

export const GraphQLUserContributionsResponseSchema = z.object({
  user: z
    .object({
      contributionsCollection: GraphQLContributionsCollectionSchema,
    })
    .nullable(),
});

export type GraphQLUserContributionsResponse = z.infer<
  typeof GraphQLUserContributionsResponseSchema
>;
// --- END: GitHub GraphQL Contribution Calendar Schemas ---

/**
 * Input for writing the GitHub activity summary
 */
export type GitHubSummaryInput = Pick<
  GitHubActivitySummary,
  "totalRepositoriesContributedTo" | "linesOfCodeByCategory"
> & {
  allTimeData: GitHubActivitySegment;
};

export type GitHubActivityRefreshSummary = import("./lib").DataFetchOperationSummary &
  (
    | {
        degraded: true;
        reason:
          | import("@/lib/data-access/github-refresh-outcome").GitHubActivityRefreshPreservedError["reason"]
          | import("@/lib/data-access/github-refresh-outcome").GitHubUpstreamUnavailableError["reason"]
          | import("@/lib/data-access/github-refresh-budget").GitHubRefreshDeadlineError["reason"];
      }
    | { degraded?: false; reason?: never }
  );

export type GitHubRateLimitSource = "graphql" | "rest";

export type GitHubRateLimitSignal = {
  status: number;
  delayMs?: number | undefined;
  resetAtMs?: number | undefined;
  hasExplicitReset: boolean;
};

export type GitHubRateLimitTracker = {
  isRateLimited: (nowMs?: number) => boolean;
  getResetAtMs: () => number | null;
  getSource: () => GitHubRateLimitSource | null;
  recordRateLimit: (source: GitHubRateLimitSource, resetAtMs?: number, nowMs?: number) => number;
};

export type GitHubGraphQLVariables = Record<string, string | number | boolean | null | undefined>;

export type GitHubContributorStatsRequestOptions = {
  etag?: string;
  onEtag?: (etag: string | null) => void;
  onNotModified?: (etag: string | null) => void;
  rateLimitTracker?: GitHubRateLimitTracker;
};

export type GitHubContributedReposOptions = {
  rateLimitTracker?: GitHubRateLimitTracker;
  cachedHistoricalYears?: Record<string, HistoricalRepoYearEntry> | undefined;
  onHistoricalYearsResolved?: (years: Record<string, HistoricalRepoYearEntry>) => void;
};

export type GitHubContributedReposResult = {
  userId: string;
  repositories: GraphQLRepoNode[];
  dataComplete: boolean;
  contributionYears?: number[];
};

export type CsvRepairOptions = {
  repositories?: GraphQLRepoNode[];
  skipMissingRepoApiRepair?: boolean;
  rateLimitTracker?: GitHubRateLimitTracker;
};
