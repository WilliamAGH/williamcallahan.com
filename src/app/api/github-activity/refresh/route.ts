/**
 * @file API Route: GitHub Activity Refresh
 * @module app/api/github-activity/refresh/route
 *
 * @description
 * This API route handles POST requests to refresh the GitHub activity data.
 * It's a protected endpoint that requires a secret key for authorization.
 * Upon successful validation, it triggers the data refresh process from the GitHub API,
 * updates the application's data store, and returns statistics about the fetched data.
 */

import * as Sentry from "@sentry/nextjs";
import { refreshGitHubActivityDataFromApi } from "@/lib/data-access/github";
import {
  GITHUB_ACTIVITY_PRESERVED_DATA_RETRY,
  GitHubActivityRefreshPreservedError,
  GitHubUpstreamUnavailableError,
} from "@/lib/data-access/github-refresh-outcome";
import { TIME_CONSTANTS } from "@/lib/constants";
import { NextResponse, type NextRequest } from "next/server";
import { incrementAndPersist } from "@/lib/rate-limiter";
import { envLogger } from "@/lib/utils/env-logger";
import { invalidateAllGitHubCaches } from "@/lib/cache/invalidation";
import { getClientIp } from "@/lib/utils/request-utils";
import { buildApiRateLimitResponse, buildApiServiceBusyResponse } from "@/lib/utils/api-utils";
import { resolveDatabaseAccessMode } from "@/lib/db/connection";
import { githubActivityRefreshSuccessResponseSchema } from "@/types/schemas/github-storage";

const RATE_LIMIT_WINDOW = TIME_CONSTANTS.RATE_LIMIT_WINDOW_MS;
const RATE_LIMIT_MAX_REQUESTS = 5; // 5 requests per hour per IP
const RATE_LIMIT_STORE_KEY = "rate-limits/github-refresh";
const RATE_LIMIT_STORE_NAME = "github-refresh";

/**
 * Handles POST requests to refresh GitHub activity data.
 *
 * This function serves as the API endpoint for triggering a manual refresh of GitHub activity.
 * It performs the following steps:
 * 1. Validates an `x-refresh-secret` header against a server-configured secret.
 * 2. If validation fails, returns a 401 Unauthorized response.
 * 3. If the server secret is not configured, returns a 500 Server Error response.
 * 4. If validation succeeds, calls `refreshGitHubActivityDataFromApi` to fetch and process data.
 * 5. Returns a 200 OK response with commit statistics upon successful refresh.
 * 6. Returns a retryable 503 response when healthier existing data is preserved.
 * 7. Returns a 500 Server Error response for unexpected failures or missing data.
 *
 * @param {NextRequest} request - The incoming Next.js API request object.
 * @returns {Promise<NextResponse>} A promise that resolves to a Next.js API response
 * indicating the outcome of the refresh operation.
 *
 * Refresh errors are caught: preserved-data outcomes return 503; unexpected errors return 500.
 *
 * @remarks
 * - The `x-refresh-secret` header is crucial for protecting this endpoint.
 * - Server logs provide detailed information on failures or unauthorized attempts.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const databaseAccess = resolveDatabaseAccessMode();
  if (!databaseAccess.allowWrites) {
    envLogger.log(
      "GitHub activity refresh skipped in read-only environment",
      {
        environment: databaseAccess.environment,
        source: databaseAccess.source,
      },
      { category: "GitHubActivityRefresh" },
    );
    return NextResponse.json(
      githubActivityRefreshSuccessResponseSchema.parse({
        message:
          "GitHub activity refresh is read-only in this deployment. Refresh production to update the shared dataset.",
        dataFetched: false,
        readOnly: true,
      }),
      { status: 200 },
    );
  }

  // Check for cron job authentication first
  const headerStore = request.headers;
  const authorizationHeader = headerStore.get("authorization");
  const cronRefreshSecret = process.env.BOOKMARK_CRON_REFRESH_SECRET;
  let isCronJob = false;

  if (cronRefreshSecret && authorizationHeader && authorizationHeader.startsWith("Bearer ")) {
    const token = authorizationHeader.substring(7); // Remove "Bearer " prefix
    if (token === cronRefreshSecret) {
      isCronJob = true;
      envLogger.log("Authenticated as cron job via BOOKMARK_CRON_REFRESH_SECRET", undefined, {
        category: "GitHubActivityRefresh",
      });
    }
  }

  // Only apply rate limiting if not a cron job
  if (!isCronJob) {
    // Extract IP for rate limiting
    const ip = getClientIp(headerStore, { fallback: "unknown" });
    const rateLimitKey = `github-refresh:${ip}`;

    // Check and increment rate limit using the in-memory store
    const allowed = incrementAndPersist(
      RATE_LIMIT_STORE_NAME,
      rateLimitKey,
      { maxRequests: RATE_LIMIT_MAX_REQUESTS, windowMs: RATE_LIMIT_WINDOW },
      RATE_LIMIT_STORE_KEY,
    );

    if (!allowed) {
      console.warn(
        `[API Refresh] Rate limit exceeded for IP ${ip}. Limit: ${RATE_LIMIT_MAX_REQUESTS} per hour`,
      );

      return buildApiRateLimitResponse({
        retryAfterSeconds: Math.ceil(RATE_LIMIT_WINDOW / 1000),
        rateLimitScope: "github-refresh",
        rateLimitLimit: RATE_LIMIT_MAX_REQUESTS,
        rateLimitWindowSeconds: Math.ceil(RATE_LIMIT_WINDOW / 1000),
      });
    }
  }

  // Skip x-refresh-secret check if authenticated as cron job
  if (!isCronJob) {
    const secret = headerStore.get("x-refresh-secret");
    const serverSecret = process.env.GITHUB_REFRESH_SECRET;

    if (!serverSecret) {
      console.error("[API Refresh] GITHUB_REFRESH_SECRET is not set – refusing to run refresh.");
      return NextResponse.json(
        { message: "Server mis-configuration: secret missing." },
        { status: 500 },
      );
    }

    if (secret !== serverSecret) {
      const generateKeyCommand =
        "node -e \"import('crypto').then(crypto => console.log(crypto.randomBytes(32).toString('hex')))\"";
      console.warn(
        `[API Refresh] Unauthorized: 'x-refresh-secret' header invalid or missing.\n    Ensure GITHUB_REFRESH_SECRET is set on the server.\n    To generate a new secret, run in terminal: ${generateKeyCommand}`,
      );

      const exampleCurl =
        "curl -X POST -H 'Content-Type: application/json' -H 'x-refresh-secret: YOUR_ACTUAL_SECRET' http://localhost:3000/api/github-activity/refresh";

      return NextResponse.json(
        {
          message: `Unauthorized. Refresh secret invalid or missing. Ensure 'x-refresh-secret' header is set correctly. Example: ${exampleCurl}. See server logs for more details.`,
          code: "UNAUTHORIZED_REFRESH_SECRET",
        },
        { status: 401 },
      );
    }
  }

  console.log("[API Refresh] Received request to refresh GitHub activity data");

  try {
    const result = await refreshGitHubActivityDataFromApi();

    if (result) {
      console.log("[API Refresh] GitHub activity data refresh completed successfully");

      // Invalidate cache layers for GitHub data (single source of truth)
      invalidateAllGitHubCaches();

      const responseData = githubActivityRefreshSuccessResponseSchema.parse({
        message: `GitHub activity data refresh completed successfully${isCronJob ? " (triggered by cron job)" : ""}.`,
        dataFetched: true,
        trailingYearCommits: result.trailingYearData.totalContributions,
        allTimeCommits: result.allTimeData.totalContributions,
      });

      // For successful non-cron requests, headers are already set by the allowed path
      // No need to add rate limit headers here as we don't have access to the exact count

      return NextResponse.json(responseData, { status: 200 });
    }
    const noDataError = new Error("GitHub activity refresh returned no data");
    Sentry.captureException(noDataError);
    console.warn("[API Refresh] GitHub activity data refresh process started but returned no data");
    return NextResponse.json(
      {
        message:
          "GitHub activity data refresh process initiated but may have failed or returned no data. Check server logs.",
        dataFetched: false,
      },
      { status: 500 },
    );
  } catch (error: unknown) {
    if (error instanceof GitHubActivityRefreshPreservedError) {
      console.warn(
        "[API Refresh] GitHub activity refresh preserved existing healthy activity data; retry later",
        { reason: error.reason, retryable: error.retryable },
      );
      return buildApiServiceBusyResponse({
        retryAfterSeconds: GITHUB_ACTIVITY_PRESERVED_DATA_RETRY.baseDelay / 1000,
        message: error.message,
      });
    }

    if (error instanceof GitHubUpstreamUnavailableError) {
      const defaultBusySeconds = GITHUB_ACTIVITY_PRESERVED_DATA_RETRY.baseDelay / 1000;
      const retryAfterSeconds =
        error.resetAtMs !== undefined
          ? Math.max(Math.ceil((error.resetAtMs - Date.now()) / 1000), defaultBusySeconds)
          : defaultBusySeconds;
      console.warn(
        "[API Refresh] GitHub upstream temporarily unavailable; returning service busy",
        { reason: error.reason, retryAfterSeconds },
      );
      return buildApiServiceBusyResponse({
        retryAfterSeconds,
        message: error.message,
      });
    }

    Sentry.captureException(error instanceof Error ? error : new Error(String(error)));
    const errorMessage = error instanceof Error ? error.message : "An unknown error occurred";
    console.error(
      "[API Refresh] Critical error during GitHub activity data refresh:",
      errorMessage,
    );
    return NextResponse.json(
      { message: "Failed to refresh GitHub activity data.", error: errorMessage },
      { status: 500 },
    );
  }
}
