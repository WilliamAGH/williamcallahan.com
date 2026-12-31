/**
 * Health Metrics Endpoint
 *
 * Provides basic runtime and system metrics about the application.
 *
 * @module app/api/health/metrics
 */

import { NextResponse, type NextRequest } from "next/server";
import { validateAuthSecret, createErrorResponse, NO_STORE_HEADERS } from "@/lib/utils/api-utils";
import { getSystemMetrics } from "@/lib/health/status-monitor.server";
import {
  formatSystemMetricsPrometheus,
  formatUnavailableMetricsPrometheus,
  PROMETHEUS_CONTENT_TYPE,
  wantsPrometheusFormat,
} from "@/lib/health/prometheus-metrics";

const isProductionBuild = process.env.NEXT_PHASE === "phase-production-build";

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (isProductionBuild) {
    return NextResponse.json(
      { status: "skipped", timestamp: new Date().toISOString() },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  }
  const expectedToken =
    process.env.GITHUB_REFRESH_SECRET || process.env.BOOKMARK_CRON_REFRESH_SECRET;
  if (!validateAuthSecret(request, expectedToken)) {
    return createErrorResponse("Unauthorized", 401);
  }
  const prometheusRequested = wantsPrometheusFormat(request);
  const responseHeaders = { ...NO_STORE_HEADERS, Vary: "Accept" };
  try {
    const systemMetrics = await getSystemMetrics();
    if (prometheusRequested) {
      return new NextResponse(formatSystemMetricsPrometheus(systemMetrics), {
        status: 200,
        headers: {
          ...responseHeaders,
          "Content-Type": PROMETHEUS_CONTENT_TYPE,
        },
      });
    }
    return NextResponse.json(
      {
        status: "healthy",
        timestamp: new Date().toISOString(),
        system: systemMetrics,
      },
      { headers: responseHeaders },
    );
  } catch (error) {
    if (prometheusRequested) {
      return new NextResponse(formatUnavailableMetricsPrometheus(), {
        status: 503,
        headers: {
          ...responseHeaders,
          "Content-Type": PROMETHEUS_CONTENT_TYPE,
        },
      });
    }
    const message = error instanceof Error ? error.message : "Failed to retrieve system metrics.";
    return NextResponse.json(
      {
        status: "degraded",
        timestamp: new Date().toISOString(),
        error: message,
      },
      { status: 503, headers: responseHeaders },
    );
  }
}
