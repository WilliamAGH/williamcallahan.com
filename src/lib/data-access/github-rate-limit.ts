import { GraphQLError, GraphQLHttpError } from "@/lib/utils/graphql-client";
import { RETRY_CONFIGS } from "@/lib/utils/retry";
import {
  GITHUB_ACTIVITY_UPSTREAM_RETRY,
  GitHubUpstreamUnavailableError,
} from "./github-refresh-outcome";
import type {
  GitHubRateLimitSignal,
  GitHubRateLimitSource,
  GitHubRateLimitTracker,
} from "@/types/github";

export const HTTP_FORBIDDEN = 403;
export const HTTP_TOO_MANY_REQUESTS = 429;
export const HTTP_NOT_MODIFIED = 304;
const HTTP_SERVICE_UNAVAILABLE = 503;

const MILLISECONDS_PER_SECOND = 1_000;
const RATE_LIMIT_RESET_BUFFER_MS = 1_000;
const MAX_RATE_LIMIT_RESET_DELAY_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS = 60_000;

/**
 * Parse HTTP Retry-After header (delta-seconds or HTTP-date) into delay milliseconds.
 */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;

  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * MILLISECONDS_PER_SECOND : undefined;
  }

  const retryAt = Date.parse(trimmed);
  return Number.isNaN(retryAt) ? undefined : Math.max(retryAt - nowMs, 0);
}

/**
 * Parse GitHub X-RateLimit-Reset header (UTC epoch seconds) into delay milliseconds.
 */
export function parseRateLimitResetMs(
  resetHeader: string | null,
  nowMs = Date.now(),
): number | undefined {
  if (!resetHeader) return undefined;

  const trimmed = resetHeader.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;

  const resetEpochSeconds = Number(trimmed);
  if (!Number.isFinite(resetEpochSeconds)) return undefined;

  return Math.min(
    Math.max(resetEpochSeconds * MILLISECONDS_PER_SECOND - nowMs + RATE_LIMIT_RESET_BUFFER_MS, 0),
    MAX_RATE_LIMIT_RESET_DELAY_MS,
  );
}

function hasRateLimitMessage(body?: string): boolean {
  if (!body) return false;
  const lower = body.toLowerCase();
  return (
    lower.includes("rate limit") ||
    lower.includes("abuse detection") ||
    lower.includes("retry later")
  );
}

/**
 * Classify whether an HTTP 403/429 response represents a GitHub primary or secondary rate limit,
 * distinguishing rate limits from plain 403 authentication/authorization failures.
 */
export function parseGitHubRateLimitSignal(
  status: number,
  headers: Headers,
  body?: string,
  nowMs = Date.now(),
): GitHubRateLimitSignal | null {
  if (status !== HTTP_FORBIDDEN && status !== HTTP_TOO_MANY_REQUESTS) {
    return null;
  }

  const retryAfterMs = parseRetryAfterMs(headers.get("retry-after"), nowMs);
  const remainingHeader = headers.get("x-ratelimit-remaining")?.trim();
  const remainingExhausted = remainingHeader === "0";
  const bodySignalsRateLimit = hasRateLimitMessage(body);

  if (
    status === HTTP_FORBIDDEN &&
    retryAfterMs === undefined &&
    !remainingExhausted &&
    !bodySignalsRateLimit
  ) {
    return null;
  }

  const resetDelayMs = remainingExhausted
    ? parseRateLimitResetMs(headers.get("x-ratelimit-reset"), nowMs)
    : undefined;
  const delayMs = retryAfterMs ?? resetDelayMs;
  const resetAtMs = delayMs !== undefined ? nowMs + delayMs : undefined;

  return {
    status,
    delayMs,
    resetAtMs,
    hasExplicitReset: delayMs !== undefined,
  };
}

/**
 * Create a scoped GitHub API rate-limit cooldown tracker shared across GraphQL and REST calls
 * within one refresh or repair workflow.
 */
export function createGitHubRateLimitTracker(
  initialResetAtMs?: number,
  initialSource?: GitHubRateLimitSource,
): GitHubRateLimitTracker {
  let resetAtMs: number | null = initialResetAtMs ?? null;
  let source: GitHubRateLimitSource | null = initialSource ?? null;

  return {
    isRateLimited: (nowMs = Date.now()) => resetAtMs !== null && nowMs < resetAtMs,
    getResetAtMs: () => resetAtMs,
    getSource: () => source,
    recordRateLimit: (nextSource, nextResetAtMs, nowMs = Date.now()) => {
      const candidateResetAtMs = nextResetAtMs ?? nowMs + DEFAULT_SECONDARY_RATE_LIMIT_COOLDOWN_MS;
      if (resetAtMs === null || candidateResetAtMs > resetAtMs) {
        resetAtMs = candidateResetAtMs;
        source = nextSource;
      }
      return resetAtMs;
    },
  };
}

/**
 * Throw immediately when a GitHub rate-limit cooldown window is active.
 */
export function throwIfGitHubRateLimited(rateLimitTracker?: GitHubRateLimitTracker): void {
  if (!rateLimitTracker?.isRateLimited()) return;
  const resetAtMs = rateLimitTracker.getResetAtMs() ?? undefined;
  throw new GitHubUpstreamUnavailableError(
    "upstream-rate-limit",
    new Error(
      `GitHub GraphQL rate limit cooldown active${resetAtMs ? ` until ${new Date(resetAtMs).toISOString()}` : ""}`,
    ),
    resetAtMs,
  );
}

const nonRetryableRateLimitErrors = new WeakSet<Error>();
const retryDelayOverridesMs = new WeakMap<Error, number>();

/**
 * Classify a GitHub GraphQL error into transient/rate-limit/terminal dispositions,
 * honoring Retry-After and X-RateLimit-Reset while leaving plain 401/403 non-retryable.
 */
export function classifyGitHubGraphQLError(
  error: Error,
  rateLimitTracker?: GitHubRateLimitTracker,
): Error {
  const causeCode =
    error.cause instanceof Error && "code" in error.cause ? error.cause.code : undefined;
  if (
    /^Request timeout after \d+ms:/.test(error.message) ||
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
    causeCode === "UND_ERR_BODY_TIMEOUT" ||
    causeCode === "ETIMEDOUT"
  ) {
    return new GitHubUpstreamUnavailableError("upstream-timeout", error);
  }

  if (error instanceof GraphQLError) {
    const rateLimited = error.errors.some((entry) =>
      entry.message.toLowerCase().includes("rate limit"),
    );
    if (rateLimited) {
      const resetAtMs = rateLimitTracker?.recordRateLimit("graphql");
      const rateLimitError = new GitHubUpstreamUnavailableError(
        "upstream-rate-limit",
        error,
        resetAtMs,
      );
      nonRetryableRateLimitErrors.add(rateLimitError);
      return rateLimitError;
    }
    return error;
  }

  if (error instanceof GraphQLHttpError) {
    const rateLimit = parseGitHubRateLimitSignal(error.status, error.headers, error.responseBody);
    if (rateLimit !== null) {
      const exceedsBackoff =
        rateLimit.delayMs !== undefined &&
        rateLimit.delayMs > GITHUB_ACTIVITY_UPSTREAM_RETRY.maxBackoff;
      if (exceedsBackoff || rateLimit.status === HTTP_FORBIDDEN) {
        const effectiveResetAtMs =
          rateLimitTracker?.recordRateLimit("graphql", rateLimit.resetAtMs) ?? rateLimit.resetAtMs;
        const rateLimitError = new GitHubUpstreamUnavailableError(
          "upstream-rate-limit",
          error,
          effectiveResetAtMs,
        );
        nonRetryableRateLimitErrors.add(rateLimitError);
        return rateLimitError;
      }

      const rateLimitError = new GitHubUpstreamUnavailableError(
        "upstream-rate-limit",
        error,
        rateLimit.resetAtMs,
      );
      if (rateLimit.delayMs !== undefined) {
        retryDelayOverridesMs.set(rateLimitError, rateLimit.delayMs);
      }
      return rateLimitError;
    }

    if (error.status === HTTP_SERVICE_UNAVAILABLE) {
      return new GitHubUpstreamUnavailableError("upstream-unavailable", error);
    }
  }

  return error;
}

export function isRetryableGitHubGraphQLError(error: unknown): boolean {
  if (error instanceof Error && nonRetryableRateLimitErrors.has(error)) {
    return false;
  }
  return (
    error instanceof GitHubUpstreamUnavailableError ||
    (!(error instanceof GraphQLError) &&
      !(error instanceof GraphQLHttpError) &&
      RETRY_CONFIGS.HTTP_CLIENT.isRetryable(error))
  );
}

export function resolveGitHubGraphQLRetryDelay(
  error: Error,
  _attempt: number,
  fallbackDelayMs: number,
): number {
  return retryDelayOverridesMs.get(error) ?? fallbackDelayMs;
}
