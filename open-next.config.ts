import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";
import doShardedTagCache from "@opennextjs/cloudflare/overrides/tag-cache/do-sharded-tag-cache";

const cloudflareConfig = defineCloudflareConfig({
  incrementalCache: withRegionalCache(r2IncrementalCache, {
    mode: "long-lived",
    shouldLazilyUpdateOnCacheHit: true,
  }),
  tagCache: doShardedTagCache({
    baseShardSize: 8,
    regionalCache: true,
    regionalCacheTtlSec: 30,
    regionalCacheDangerouslyPersistMissingTags: true,
  }),
  queue: doQueue,
  enableCacheInterception: false,
});

export default {
  ...cloudflareConfig,
  buildCommand:
    "NODE_ENV=production ./node_modules/.bin/tsx scripts/init-csp-hashes.ts && NODE_ENV=production ./node_modules/.bin/tsx scripts/generate-blog-data.ts && NODE_ENV=production ./node_modules/.bin/tsx scripts/generate-cv-pdf.tsx && NODE_ENV=production OPEN_NEXT_BUILD=1 BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=true node ./node_modules/next/dist/bin/next build --webpack && node scripts/prepare-opennext-standalone.mjs",
};
