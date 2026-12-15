/**
 * Runtime Health Metrics Provider
 *
 * Returns lightweight, typed runtime metrics without `systeminformation`
 * child-process shell-outs so `/api/health/metrics` runs cleanly on both
 * Cloudflare Workers (`workerd`) and Node.js runtimes.
 *
 * @module lib/health/status-monitor.server
 */

import { getMonotonicTime } from "@/lib/utils";
import { isCloudflareWorkerRuntime } from "@/lib/utils/cloudflare-runtime";
import type { SystemMetrics } from "@/types/health";

/**
 * Fetches runtime metrics for the authenticated health endpoint.
 */
export async function getSystemMetrics(): Promise<SystemMetrics> {
  if (isCloudflareWorkerRuntime()) {
    return {
      runtime: "cloudflare-workers",
      ts: getMonotonicTime(),
    };
  }

  const memoryUsage = process.memoryUsage();
  const cpuUsage = process.cpuUsage();

  return {
    runtime: "nodejs",
    memory: {
      rss: memoryUsage.rss,
      heapTotal: memoryUsage.heapTotal,
      heapUsed: memoryUsage.heapUsed,
      external: memoryUsage.external,
      arrayBuffers: memoryUsage.arrayBuffers,
    },
    uptimeSeconds: process.uptime(),
    cpuUsage: {
      user: cpuUsage.user,
      system: cpuUsage.system,
    },
    ts: getMonotonicTime(),
  };
}
