import { afterEach, vi, type MockedFunction } from "vitest";
import { POST as clearCacheHandler } from "@/app/api/cache/clear/route";
import {
  POST as invalidateBookmarksHandler,
  DELETE as clearBookmarksHandler,
} from "@/app/api/cache/bookmarks/route";
import { POST as revalidateBookmarksHandler } from "@/app/api/revalidate/bookmarks/route";
import { GET as healthMetricsHandler } from "@/app/api/health/metrics/route";
import { getSystemMetrics } from "@/lib/health/status-monitor.server";
import { RELATED_CONTENT_CACHE_TAG } from "@/config/related-content.config";
import { githubActivityRefreshSuccessResponseSchema } from "@/types/schemas/github-storage";
import { NextRequest } from "next/server.js";
import { revalidatePath, revalidateTag } from "next/cache";
import type { getBookmarksIndexFromDatabase } from "@/lib/db/queries/bookmarks";
import type { invalidateBookmarksCache } from "@/lib/bookmarks/bookmarks-data-access.server";
import type { DataFetchManager } from "@/lib/server/data-fetch-manager";

vi.mock("next/cache");

vi.mock("@/lib/db/queries/bookmarks", () => {
  return {
    getBookmarksIndexFromDatabase: vi.fn<typeof getBookmarksIndexFromDatabase>().mockResolvedValue({
      count: 10,
      totalPages: 1,
      pageSize: 24,
      lastModified: new Date().toISOString(),
      lastFetchedAt: Date.now(),
      lastAttemptedAt: Date.now(),
      checksum: "test-checksum",
      changeDetected: true,
    }),
  };
});

vi.mock("@/lib/bookmarks/bookmarks-data-access.server", () => {
  return {
    invalidateBookmarksCache: vi.fn<typeof invalidateBookmarksCache>(),
  };
});

vi.mock("@/lib/server/data-fetch-manager", () => {
  class MockDataFetchManager {
    fetchData = vi
      .fn<DataFetchManager["fetchData"]>()
      .mockResolvedValue([{ operation: "bookmarks", success: true, itemsProcessed: 10 }]);
  }
  return { DataFetchManager: MockDataFetchManager };
});

vi.mock("@/lib/health/status-monitor.server", () => ({
  getSystemMetrics: vi.fn<typeof getSystemMetrics>(),
}));

const mockedGetSystemMetrics = getSystemMetrics as MockedFunction<typeof getSystemMetrics>;
const mockedRevalidatePath = vi.mocked(revalidatePath);
const mockedRevalidateTag = vi.mocked(revalidateTag);

describe("Cache Invalidation via API Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => vi.unstubAllEnvs());

  describe("Bookmarks Cache API", () => {
    it("should invalidate bookmarks cache via POST request", async () => {
      // Set up environment for test
      const originalApiKey = process.env.ADMIN_API_KEY;
      process.env.ADMIN_API_KEY = "test-api-key";

      const request = new NextRequest("http://localhost:3000/api/cache/bookmarks", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-api-key",
        },
      });

      // Call the handler
      const response = await invalidateBookmarksHandler(request);
      const data: unknown = await response.json();

      // Log error if status is not 200
      if (response.status !== 200) {
        console.error("Response error:", data);
      }

      // Verify response
      expect(response.status).toBe(200);
      expect(data).toHaveProperty("status", "success");
      expect(data).toHaveProperty<unknown>(
        "message",
        expect.stringContaining("Bookmarks refreshed successfully"),
      );

      // Restore environment
      process.env.ADMIN_API_KEY = originalApiKey;
    });

    it("should clear bookmarks cache via DELETE request", async () => {
      // Set up environment for test
      const originalApiKey = process.env.ADMIN_API_KEY;
      process.env.ADMIN_API_KEY = "test-api-key";

      const request = new NextRequest("http://localhost:3000/api/cache/bookmarks", {
        method: "DELETE",
        headers: {
          Authorization: "Bearer test-api-key",
        },
      });

      // Call the handler
      const response = clearBookmarksHandler(request);
      const data: unknown = await response.json();

      // Verify response
      expect(response.status).toBe(200);
      expect(data).toHaveProperty("status", "success");
      expect(data).toHaveProperty<unknown>(
        "message",
        expect.stringContaining("Bookmarks cache metadata cleared successfully"),
      );

      // Restore environment
      process.env.ADMIN_API_KEY = originalApiKey;
    });
  });

  describe("Bookmarks Revalidation API", () => {
    const originalBookmarkSecret = process.env.BOOKMARK_CRON_REFRESH_SECRET;

    beforeEach(() => {
      process.env.BOOKMARK_CRON_REFRESH_SECRET = "bookmark-cache-secret";
    });

    afterEach(() => {
      process.env.BOOKMARK_CRON_REFRESH_SECRET = originalBookmarkSecret;
    });

    it("invalidates every bookmark cache tag after authorized scheduler refresh", async () => {
      const request = new NextRequest("http://localhost:3000/api/revalidate/bookmarks", {
        method: "POST",
        headers: {
          authorization: "Bearer bookmark-cache-secret",
        },
      });

      const response = revalidateBookmarksHandler(request);
      const data: unknown = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveProperty("success", true);
      expect(mockedRevalidatePath).toHaveBeenCalledWith("/bookmarks");
      expect(mockedRevalidatePath).toHaveBeenCalledWith("/bookmarks/[slug]", "page");
      expect(mockedRevalidatePath).toHaveBeenCalledWith("/bookmarks/domain/[domainSlug]", "page");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("bookmarks", "max");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("bookmarks-db-full", "max");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("bookmark-slug-mapping", "max");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("search-index", "max");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("related-content", "max");
    });
  });

  describe("GitHub Activity Refresh API", () => {
    it("should handle refresh request without secret", async () => {
      // Save original env vars
      const originalDeploymentEnv = process.env.DEPLOYMENT_ENV;
      const originalSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
      const originalRefreshSecret = process.env.GITHUB_REFRESH_SECRET;

      // Set production environment AND the required secret (otherwise returns 500)
      process.env.DEPLOYMENT_ENV = "production";
      process.env.NEXT_PUBLIC_SITE_URL = "https://williamcallahan.com";
      process.env.GITHUB_REFRESH_SECRET = "server-secret-value";

      try {
        // Import the route handler
        const { POST } = await import("@/app/api/github-activity/refresh/route");

        // Create a mock request without x-refresh-secret header (missing credentials)
        const request = new NextRequest("http://localhost:3000/api/github-activity/refresh", {
          method: "POST",
        });

        // Call the handler
        const response = await POST(request);
        const data: unknown = await response.json();

        // Should fail without secret (401 Unauthorized)
        expect(response.status).toBe(401);
        expect(data).toHaveProperty("code", "UNAUTHORIZED_REFRESH_SECRET");
      } finally {
        // Restore environment
        process.env.DEPLOYMENT_ENV = originalDeploymentEnv;
        process.env.NEXT_PUBLIC_SITE_URL = originalSiteUrl;
        process.env.GITHUB_REFRESH_SECRET = originalRefreshSecret;
      }
    });

    it("returns the explicit read-only result during build phase", async () => {
      vi.stubEnv("NEXT_PHASE", "phase-production-build");
      vi.stubEnv("DEPLOYMENT_ENV", "development");
      vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost:3000");

      const { POST } = await import("@/app/api/github-activity/refresh/route");
      const response = await POST(
        new NextRequest("http://localhost:3000/api/github-activity/refresh", {
          method: "POST",
        }),
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(
        githubActivityRefreshSuccessResponseSchema.parse({
          message:
            "GitHub activity refresh is read-only in this deployment. Refresh production to update the shared dataset.",
          dataFetched: false,
          readOnly: true,
        }),
      );
    });
  });

  describe("Cache Clear API", () => {
    it("should clear all caches via POST request", async () => {
      // Set up environment for test
      const originalApiKey = process.env.CACHE_API_KEY;
      process.env.CACHE_API_KEY = "test-cache-api-key";

      const request = new NextRequest("http://localhost:3000/api/cache/clear", {
        method: "POST",
        headers: {
          "x-api-key": "test-cache-api-key",
        },
      });

      // Call the handler
      const response = await Promise.resolve(clearCacheHandler(request));
      const data: unknown = await response.json();

      // Verify response
      expect(response.status).toBe(200);
      expect(data).toHaveProperty("status", "success");
      expect(data).toHaveProperty("message", "All Next.js caches cleared successfully");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("logo-manifest", "max");
      expect(mockedRevalidateTag).toHaveBeenCalledWith("related-content", "max");

      // Restore environment
      process.env.CACHE_API_KEY = originalApiKey;
    });
  });

  describe("Health Metrics API", () => {
    const originalBookmarkSecret = process.env.BOOKMARK_CRON_REFRESH_SECRET;
    const originalGithubSecret = process.env.GITHUB_REFRESH_SECRET;

    beforeEach(() => {
      process.env.BOOKMARK_CRON_REFRESH_SECRET = "health-secret";
      delete process.env.GITHUB_REFRESH_SECRET;
    });

    afterEach(() => {
      process.env.BOOKMARK_CRON_REFRESH_SECRET = originalBookmarkSecret;
      process.env.GITHUB_REFRESH_SECRET = originalGithubSecret;
    });

    const healthMetricsRequest = (authorization?: string) =>
      new NextRequest(
        "http://localhost:3000/api/health/metrics",
        authorization ? { headers: { authorization } } : {},
      );

    it("rejects unauthenticated metrics requests", async () => {
      const response = await healthMetricsHandler(healthMetricsRequest());

      expect(response.status).toBe(401);
    });

    it("returns healthy metrics when the system probe succeeds", async () => {
      const { getSystemMetrics: actualGetSystemMetrics } = await vi.importActual<
        typeof import("@/lib/health/status-monitor.server")
      >("@/lib/health/status-monitor.server");
      const systemMetrics = await actualGetSystemMetrics();
      mockedGetSystemMetrics.mockResolvedValue(systemMetrics);

      const response = await healthMetricsHandler(healthMetricsRequest("Bearer health-secret"));
      const data: unknown = await response.json();

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(data).toMatchObject({
        status: "healthy",
        system: { ts: systemMetrics.ts },
      });
    });

    it("returns degraded status when the system probe fails", async () => {
      mockedGetSystemMetrics.mockRejectedValue(new Error("probe failed"));

      const response = await healthMetricsHandler(healthMetricsRequest("Bearer health-secret"));
      const data: unknown = await response.json();

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(data).toMatchObject({
        status: "degraded",
        error: "probe failed",
      });
    });

    it("returns Prometheus text exposition format when requested via query param or Accept header", async () => {
      mockedGetSystemMetrics.mockResolvedValue({
        runtime: "nodejs",
        memory: {
          rss: 100,
          heapTotal: 80,
          heapUsed: 50,
          external: 10,
          arrayBuffers: 4,
        },
        uptimeSeconds: 12.5,
        cpuUsage: { user: 2_000_000, system: 500_000 },
        ts: 1_700_000_000_000,
      });

      const queryResponse = await healthMetricsHandler(
        new NextRequest("http://localhost:3000/api/health/metrics?format=prometheus", {
          headers: { authorization: "Bearer health-secret" },
        }),
      );
      const queryText = await queryResponse.text();
      expect(queryResponse.status).toBe(200);
      expect(queryResponse.headers.get("content-type")).toBe(
        "text/plain; version=0.0.4; charset=utf-8",
      );
      expect(queryResponse.headers.get("cache-control")).toBe("no-store");
      expect(queryResponse.headers.get("vary")).toBe("Accept");
      expect(queryText).toContain("williamcallahan_health_up 1");
      expect(queryText).toContain('williamcallahan_runtime_info{runtime="nodejs"} 1');
      expect(queryText).toContain("Sample wall-clock timestamp in seconds since the Unix epoch.");
      expect(queryText).toContain("process_resident_memory_bytes 100");
      expect(queryText).toContain("process_cpu_seconds_total 2.5");
      expect(queryText.endsWith("\n")).toBe(true);

      const acceptCases: ReadonlyArray<{ accept: string; expectedType: string }> = [
        {
          accept: "text/plain; version=0.0.4; charset=utf-8",
          expectedType: "text/plain; version=0.0.4; charset=utf-8",
        },
        {
          accept:
            "application/openmetrics-text;version=1.0.0;q=0.6,text/plain;version=0.0.4;q=0.4,*/*;q=0.2",
          expectedType: "text/plain; version=0.0.4; charset=utf-8",
        },
        {
          accept: "text/plain;q=0.9, application/json;q=0.5",
          expectedType: "text/plain; version=0.0.4; charset=utf-8",
        },
        {
          accept: "application/json, text/plain, */*",
          expectedType: "application/json",
        },
        {
          accept: "application/json, text/plain;q=0.5",
          expectedType: "application/json",
        },
        {
          accept: "text/plain;q=0, application/json",
          expectedType: "application/json",
        },
        {
          accept: "text/plain;q=abc",
          expectedType: "application/json",
        },
        {
          accept: "*/*",
          expectedType: "application/json",
        },
      ];

      for (const { accept, expectedType } of acceptCases) {
        const acceptResponse = await healthMetricsHandler(
          new NextRequest("http://localhost:3000/api/health/metrics", {
            headers: {
              authorization: "Bearer health-secret",
              accept,
            },
          }),
        );
        expect(acceptResponse.status).toBe(200);
        expect(acceptResponse.headers.get("content-type")).toBe(expectedType);
      }
    });

    it("returns Prometheus down gauge on probe failure when Prometheus format is requested", async () => {
      mockedGetSystemMetrics.mockRejectedValue(new Error("probe failed"));

      const response = await healthMetricsHandler(
        new NextRequest("http://localhost:3000/api/health/metrics?format=prometheus", {
          headers: { authorization: "Bearer health-secret" },
        }),
      );
      const body = await response.text();
      expect(response.status).toBe(503);
      expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(body).toContain("williamcallahan_health_up 0");
      expect(body).not.toContain("probe failed");
    });
  });

  it("invalidates the Cache Component tag when the shipped cache flag is false", async () => {
    vi.resetModules();
    vi.doMock("@/lib/cache", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/cache")>()),
      USE_NEXTJS_CACHE: false,
    }));
    try {
      const { revalidateTag: falsePathRevalidateTag } = await import("next/cache");
      const bookmarkCacheManagement = await import("@/lib/bookmarks/cache-management.server");
      const mockedFalsePathRevalidateTag = vi.mocked(falsePathRevalidateTag);
      mockedFalsePathRevalidateTag.mockClear();
      bookmarkCacheManagement.invalidateNextJsBookmarksCache();
      expect(mockedFalsePathRevalidateTag).toHaveBeenCalledTimes(1);
      expect(mockedFalsePathRevalidateTag).toHaveBeenCalledWith(RELATED_CONTENT_CACHE_TAG, "max");
    } finally {
      vi.doUnmock("@/lib/cache");
      vi.resetModules();
    }
  });
});
