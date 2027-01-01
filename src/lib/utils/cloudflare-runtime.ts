import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { CloudflareContextLookup, CloudflareRequestProperties } from "@/types/cloudflare";

/**
 * Safely reads the current OpenNext Cloudflare Workers request context.
 * Returns `{ available: false }` when invoked in plain Node.js (scheduler, scripts, local dev, tests)
 * or during static build phases where no Workers request context is bound.
 */
export function readCloudflareContext(): CloudflareContextLookup {
  try {
    const context = getCloudflareContext<CloudflareRequestProperties, unknown>();
    return { available: true, context };
  } catch {
    // Outside a Cloudflare Workers request, OpenNext throws because no request context is registered.
    return { available: false };
  }
}

/**
 * Returns true when running inside a Cloudflare Workers (`workerd`) runtime.
 */
export function isCloudflareWorkerRuntime(): boolean {
  if (readCloudflareContext().available) {
    return true;
  }
  if (process.env.CLOUDFLARE_WORKER === "1") {
    return true;
  }
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}
