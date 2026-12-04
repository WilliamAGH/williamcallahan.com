# Image Handling Architecture

**Functionality:** `image-handling`

## Purpose

Responsive card callers own their rendered slot size. `OptimizedCardImage` forwards an optional
`sizes` value to both source and placeholder images; its default remains unchanged for unrelated
layouts. Books account for their 2/3/4-column grid and maximized 1152px content cap. Bookmark topic
sections supply their 1/2/4-column sizing separately from hero and latest-feed cards. Never infer
grid width from the card's `compact` visual variant, which is reused in two-column feeds.

Social branding fills its auto-fit card, not the viewport. Its responsive size uses the mobile
single-column width and a conservative 512px desktop slot, including the maximized window's
330px-minimum auto-fit columns. Fixed profile avatars retain their independent 64px sizing.

Project cards stack a full-width `3:2` media frame across mobile and tablet viewports (`<1024px`)
before switching to a two-column split at `lg+`, supplying `(max-width: 1023px) 100vw, 50vw` so
both normal (`max-w-5xl`) and maximized windows receive full-density `srcset` candidates. Project
detail heroes remain single-column below `1024px` and cap at `600px` in their two-thirds desktop column.

Deliver every logo, OpenGraph card, bookmark preview, profile photo, and social asset with consistent validation, deterministic storage, CDN-ready URLs, and bounded-resource handling. This domain begins when a feature needs an image (component/server fetch) and ends when the asset is persisted, cached, and rendered through Next.js or a raw HTTP response.

## Domain Scope & Non-Goals

| Included                            | Notes                                                                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Logo ingestion, caching, inversion  | UnifiedImageService + `/api/logo`, `/api/logo/invert`, manifest warm-up                                              |
| Bookmark/OG card imagery            | `/api/og-image`, `/api/assets`, `selectBestImage`, Karakeep fallbacks                                                |
| Social & 3rd-party proxies          | `/api/twitter-image`, external avatar CDNs enumerated in `next.config.ts`                                            |
| Static placeholder management       | `placeholder-images.ts`, `static-images.ts`, `data/blog/cover-image-map.json`                                        |
| Resource, SSRF, circuit protections | Domain failure tracker, `url-utils`, `image-analysis`, streaming threshold                                           |
| Image metadata/analysis             | `image-metadata.ts`, `image-analysis.ts`, `image-compare.ts`, `svg-transform-fix.ts`                                 |
| Testing/tooling                     | `__tests__/components/ui/logo-image.test.tsx`, `__tests__/app/api/twitter-image/route.test.ts`, placeholder fixtures |

_Not included_: raw S3 object layout (see `s3-object-storage`), CSS/layout of cards, or non-image binary storage.

## Pipeline Phases

```
┌─────────────┐
│Discovery    │  components discover candidate URLs (manifests, Karakeep IDs,
└────┬────────┘  placeholder lookups)
     │
     ▼
┌─────────────┐  selectBestImage, manifest helpers choose canonical source,
│Selection    │  enforce env-based host allowlists, return canonical asset IDs
└────┬────────┘
     │
     ▼
┌─────────────┐  API routes validate params (Zod, sanitizePath, assetIdSchema),
│Fetch &      │  unify to HTTP GET or service call
│Validation   │
└────┬────────┘
     │
     ▼
┌─────────────┐  shared-image-processing detects format, applies SVG fixes,
│Processing   │  image-analysis inspects brightness, compareSignatures dedups
└────┬────────┘
     │
     ▼
┌─────────────┐  image-s3-utils + lib/s3/* persist buffers or stream directly,
│Persistence  │  update manifests/blocklists/cache tags
└────┬────────┘
     │
     ▼
┌─────────────┐  cdn-utils builds URLs, Next/Image optimizer or API responses
│Delivery     │  send redirect/bytes with cache + security headers
└─────────────┘
```

## Key Workflows

### Logos (Education, Experience, Investments, Bookmarks)

1. Components render `<LogoImage>` with CDN URL from data layer (`lib/data-access/logos.ts`) or manifest.
2. On failure, `LogoImage` extracts the domain (`extractDomainFromSrc`) and hits `/api/logo?website=...&forceRefresh=true`.
3. `/api/logo` sanitizes inputs, short-circuits to existing `cdnUrl`/`s3Key`, else invokes `UnifiedImageService.getLogo()`.
4. UnifiedImageService uses deterministic `generateS3Key`, checks the logo manifest (`image-manifest-loader.ts`), then fans out to direct, Google, DuckDuckGo, Clearbit sources with retry/circuit protections.
   - Source priority order is centralized in `lib/services/image/logo-source-priority.ts`.
5. `image-analysis.ts` / `image-compare.ts` flag globe icons, `FailureTracker` tracks domains via `LOGO_BLOCKLIST_STORE_KEY` on repeated failures.
6. Result is persisted/streamed to S3, CDN URL returned, placeholder fallback used only if every source fails.

`/api/logo` and `/api/logo/invert` share `lib/image-handling/logo-response.server.ts` to stream
validated first-party CDN image bytes with a bounded fetch, rather than redirecting: Next's
internal optimizer does not follow a local route's redirect. Only successful
images receive immutable caching. The proxy leaves optimizer caching to Next, and Cloudflare
image rules exclude 4xx/5xx responses from edge storage.

> **Logo `<Image>` behavior:** Whenever the resolved `src` points at `/api/cache/images`, `<LogoImage>` sets `unoptimized` so Next.js skips the built-in optimizer. The proxy already resizes/streams logo bytes. `/api/assets` is **not** bypassed — it streams raw bytes that benefit from Next.js optimization (WebP/AVIF conversion, responsive srcset). See `shouldBypassOptimizer` in `cdn-utils.ts`.

### Bookmark Cards & Sharing Links

1. `selectBestImage` (bookmarks) or `selectBestOpenGraphImage` (OG fetch path) chooses between CDN hashes, Karakeep `imageAssetId`, `screenshotAssetId`, or standard OG URLs.
2. `/api/assets/[assetId]` (Karakeep proxy) validates UUID, resolves S3 keys by canonical `assetId + extension`, and writes missing assets using `createMonitoredStream` + `writeBinaryS3`.
   The client and persistence tee branches retain the 20-second read and 50 MiB size limits.
   A failed consumer cancels its branch without awaiting its sibling; the client receives
   the error immediately, and upstream cancellation completes when both branches cancel.
3. `/api/og-image` handles S3 keys, asset IDs, direct URLs, and bookmark fallbacks. It uses `openGraphUrlSchema`, `sanitizePath`, `IMAGE_SECURITY_HEADERS`, and `getUnifiedImageService().getImage()` for external fetches. Generic image requests preserve the supplied URL; only explicit `getLogo()` calls start domain-level logo discovery.
4. `<OptimizedCardImage>` uses Next/Image to render whichever URL results. If the URL points to `/api/assets` or `/api/og-image`, the API response returns a CDN redirect or raw bytes with 1-year TTLs.

### Social / Twitter Proxy

- `lib/image-handling/twitter-image-policy.ts` owns accepted roots, formats, normalized upstream paths, and S3 categories. `/api/twitter-image/[...path]` sanitizes segments, rejects noncanonical roots, preserves validated query params, and delegates the parsed policy to `getImage()`.
- Browser-facing cache headers allow 7-day `max-age` plus 1-day `stale-while-revalidate`; CDN-specific headers cache persisted images for one year with `immutable`.
- The route redirects persisted images to the CDN or returns buffered bytes. Tweet images set `unoptimized` so Next.js does not optimize the local proxy response.

### Validation & Tooling

- `/api/validate-logo` accepts form uploads or URLs, reuses `getImage()` + `image-analysis.ts` to detect globe placeholders and updates cache via `setLogoValidation`.
- `__tests__/components/ui/logo-image.test.tsx` ensures retries/placeholders behave as expected.

## Data Sources & Manifests

| Artifact                                | Location                                                                                                | Usage                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Logo manifest                           | `IMAGE_MANIFEST_S3_PATHS.LOGOS_MANIFEST`, loaded by `image-manifest-loader.ts`                          | Domain -> CDN/inverted URLs, reduces cold fetches.                                                 |
| Blog cover map                          | `data/blog/cover-image-map.json`, generated by `scripts/sync-blog-cover-images.ts`                      | Maps local `/public/images/posts/**` names to S3 keys for MDX frontmatter.                         |
| Static image mapping                    | `lib/data-access/static-image-mapping.json`                                                             | Legacy placeholders resolved via `getStaticImageUrl`.                                              |
| Bookmark snapshots                      | `bucket/json/bookmarks/*.json`                                                                          | Provide `ogImage`, Karakeep IDs, screenshot metadata for selection helpers.                        |
| Logo blocklist & storage retry contract | `LOGO_BLOCKLIST_STORE_KEY`; [S3 retry scope and durability](./s3-storage.md#retry-scope-and-durability) | Suppress repeated logo-fetch attempts; defer storage retry semantics to the canonical S3 contract. |

## Core Modules & Responsibilities

- **`lib/services/unified-image-service.ts`** – orchestrates everything: domain session tracking, streaming fallback, CDN URL generation, Next cache invalidation (`revalidateTag`).
- **`lib/services/image/logo-fetcher.ts`** – logo fetch orchestration and source selection.
- **`lib/services/image/logo-source-priority.ts`** – single source of truth for logo source ordering.
- **`lib/image-handling/image-s3-utils.ts`** – idempotent persistence (checks existing S3 keys, handles base64 data), fallback recrawl triggers for Karakeep assets.
- **`lib/image-handling/shared-image-processing.ts`** – format detection, SVG sanitization, metadata-derived content types.
- **`lib/image-handling/twitter-image-policy.ts`** – canonical Twitter CDN root/format validation, upstream-path normalization, and storage category selection.
- **`lib/image-handling/image-analysis.ts` / `image-compare.ts`** – brightness estimation, placeholder detection, perceptual hashing for dedupe/globe detection.
- **`lib/image-handling/image-manifest-loader.ts`** – loads logo/OG/blog manifests directly from PostgreSQL during opt-in startup warm-up; `cached-manifest-loader.ts` owns only the request-time tagged logo-manifest cache. Unwarmed asynchronous logo lookups use that cache when enabled, then load directly from PostgreSQL if caching is disabled or fails.
- **`lib/services/image-streaming.ts`** – Node stream -> S3 upload pipeline with timeouts and byte monitoring.
- **`components/ui/logo-image.client.tsx`** – client watchdog: inlined placeholders, dev logging, on-error fetch triggers, CSS inversion toggles.
- **`components/features/*`** – feed selection helpers (bookmarks/blog/investments/education/experience) and ensure width/height/sizes align with Next config.

## Security & Reliability Invariants

1. **SSRF Defense** – `safeUrlSchema`, inherited by `openGraphUrlSchema` and `logoUrlSchema`, blocks private IP ranges, non-HTTP schemes, credentials, and suspicious ports. `sanitizePath` separately validates local paths.
2. **Image origins** – Next.js derives image patterns from `NEXT_PUBLIC_S3_CDN_URL` and `S3_SERVER_URL`, including the bucket hostname when `S3_BUCKET` is set. The remaining patterns cover known public image sources. CDN URL validation compares the parsed hostname and base path before proxying requests.
3. **Bounded IO Paths** – large fetch/upload flows use explicit size/time boundaries and streaming fallback paths.
4. **Streaming Re-fetch** – When a streaming upload consumes the response body and fails, the image service re-fetches before buffering; Response bodies are single-use, so buffering must use a fresh fetch.
5. **Circuit Breaker** – `FailureTracker` + session maps block domains after repeated failures for 30 minutes, preventing infinite loops (e.g., recursive redirects).
6. **Cache Safety** – Hashed filenames, `Cache-Control` invariants, and Next’s `minimumCacheTTL` ensure once persisted assets remain stable. Placeholders always available locally.
7. **SVG Hygiene** – `svg-transform-fix.ts` rewrites transforms; `dangerouslyAllowSVG` is acceptable because only vetted assets are stored and we treat user input as untrusted (validated + sanitized).
8. **Testing Hooks** – `DEV_DISABLE_IMAGE_PROCESSING`, `DEV_STREAM_IMAGES_TO_S3` allow safe local debugging without hammering S3.

## Operational Tasks

| Task                         | Command / File                                                                                                                               | Details                                                                                                                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sync blog covers -> S3       | `tsx scripts/sync-blog-cover-images.ts`                                                                                                      | Hashes local `/public/images/posts/**`, uploads via `writeBinaryS3`, updates manifest JSON.                                                                                                                                      |
| Warm manifests               | Automatic via `instrumentation-node.ts` / `loadImageManifests()`                                                                             | Set `LOAD_IMAGE_MANIFESTS_AT_BOOT=true` to enable process-start warm-up. In production runtime, request-path logo lookups do not lazy-load manifests from S3; warm-up failures fall back to placeholders until warm-up succeeds. |
| Purge logo cache             | `resetLogoSessionTracking()` / `invalidateLogoCache()`                                                                                       | Use via Node REPL or targeted script; ensures next request refreshes from origin.                                                                                                                                                |
| Investigate SSRF regressions | Review `url-utils` + `openGraphUrlSchema`; add tests under `__tests__/lib/validators`.                                                       | Confirm URL parsing and allowlist checks with explicit validator coverage before release.                                                                                                                                        |
| Add new CDN host             | Update env (`CALLAHAN_IMAGE_HOSTS` or `NEXT_PUBLIC_S3_CDN_URL`), rerun `pnpm run validate` to ensure lint rule `no-hardcoded-images` passes. | Verify the hostname is allowlisted for `<Image>` optimization and proxy SSRF policy before enabling traffic.                                                                                                                     |

## Integration with Adjacent Domains

- **S3 object storage**: Understand bucket layout, ACLs, and shared lock utility behavior in [`s3-object-storage.md`](./s3-object-storage.md).
- **Unified stack map**: The holistic flow (client -> Next -> API -> service -> S3/CDN) lives in [`image-stack.md`](./image-stack.md).
- **Next.js 16 policies**: See `docs/standards/nextjs-framework.md` for caching, cache components, and outlawed patterns before changing API routes or components.

## Idempotency & Determinism (Deep Dive)

Ensures education and experience domains fetch institution/company logos idempotently per normalized domain + source, so the same inputs produce the same CDN URL output, preventing duplicate fetches and ensuring consistent branding.

### Key Mechanisms

1.  **Deterministic S3 Keys**: `lib/utils/s3-key-generator.ts` generates deterministic keys from domain+source+hash (`unified-image-service.ts:575-582`).
2.  **In-Flight Deduplication**: `unified-image-service.ts:170-177` prevents concurrent fetches for the same domain by sharing Promises.
3.  **Pre-flight S3 Check**: `unified-image-service.ts:201-238` checks existing S3 keys before external fetch to avoid unnecessary API calls.
4.  **Domain Normalization**: `lib/utils/domain-utils.ts` normalizes URLs to consistent domains (case-insensitive) for consistent caching.

### Idempotency Risks & Mitigations

- **Non-Deterministic Hash**: Uses both SHA-256 (preferred) and MD5 (legacy support).
- **Multiple Sources**: Same domain may have different S3 keys for Google vs DuckDuckGo sources.
- **Session Tracking**: `unified-image-service.ts:48-52` prevents repeated failures in the same session (30-minute reset).

Keep this document synchronized with real code: every new image entry point, validator, or S3 directory must be recorded here with file references so future debugging starts from truth instead of guesswork.

## Image Optimization Decision Matrix (CANONICAL)

> Verified against Next.js 16.1.6. The optimizer serves WebP or AVIF (depending on browser `Accept` header) with `cache-control: public, max-age=315360000, immutable`.

| Image Source                                             | Direct URL or Proxy?          | `unoptimized`? | `sizes` Required?                      | Who Optimizes?           |
| -------------------------------------------------------- | ----------------------------- | -------------- | -------------------------------------- | ------------------------ |
| Our CDN (`*.callahan.cloud`, `*.digitaloceanspaces.com`) | **Direct URL**                | **No**         | Yes (responsive) / Recommended (fixed) | Next.js `/_next/image`   |
| External URL (Twitter, LinkedIn, etc.)                   | Proxy via `/api/cache/images` | **Yes**        | Yes (responsive) / Recommended (fixed) | API route streams bytes  |
| `/api/twitter-image/[...path]`                           | N/A (local API route)         | **Yes**        | Yes (responsive) / Recommended (fixed) | No Next.js optimization  |
| `/api/assets/[assetId]` (Karakeep proxy)                 | N/A (local API route)         | **No**         | Yes (responsive)                       | Next.js `/_next/image`   |
| Local static (`/public/images/**`)                       | Direct URL or static import   | **No**         | Yes (responsive) / Recommended (fixed) | Next.js                  |
| `/api/logo`                                              | Direct image bytes            | **No**         | Yes (responsive) / Recommended (fixed) | Next.js optimizer        |
| `/api/og-image`                                          | N/A (server-rendered)         | **Yes**        | Yes (responsive) / Recommended (fixed) | API route                |
| Tracking pixels (`<noscript>` analytics)                 | **Direct external URL**       | N/A            | N/A                                    | None (use plain `<img>`) |

### Why This Matters

- Direct CDN URLs → Next.js fetches, Sharp resizes to display size, converts to WebP/AVIF → **2MB → ~50KB**
- Proxied + `unoptimized` → Next.js does not resize or convert the response bytes

### `sizes` Prop Behavior (Next.js 16)

Per Next.js docs: without `sizes`, the browser assumes the image is viewport-width (`100vw`) and Next.js generates a limited `1x, 2x` srcset (suitable for fixed-size images with explicit `width`/`height`). With `sizes`, Next.js generates a full responsive srcset (`640w, 750w, ...`).

- **Responsive images** (using `fill`, CSS `width: 100%`, or viewport-relative sizing): MUST have `sizes` with breakpoint-aware values.
- **Fixed-size images**: SHOULD have `sizes` set to their display width (e.g., `sizes="48px"`) for precise srcset generation.

### Canonical Helpers

| Helper                    | Location                 | Purpose                                                                                                                                    |
| ------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `getOptimizedImageSrc()`  | `lib/utils/cdn-utils.ts` | Routes CDN URLs directly, external URLs through proxy. Use for all `<Image>` `src` values.                                                 |
| `shouldBypassOptimizer()` | `lib/utils/cdn-utils.ts` | Returns `true` for `/api/cache/images` routes and data URIs. `/api/assets` is excluded (optimized by Next.js). Use for `unoptimized` prop. |

### Next.js Optimizer Guardrails

- **`next.config.ts` is the source of truth.** `images.localPatterns` lists `/images/**`, `/api/assets`, `/api/cache/images`, `/api/logo`, `/api/logo/invert`, `/api/og-image`. Real CDN hostnames live in `images.remotePatterns`.
- **API routes stream bytes.** `/api/cache/images` resolves CDN redirects server-side, decodes double-encoded `url` params, and streams the body so `_next/image` never receives a 302.
- **API routes own cache policy.** `src/proxy.ts` adds security headers but does not replace `/api/*` cache headers; `/api/cache/images` therefore retains its route-owned immutable browser and CDN policy.
- **Placeholders stay static.** Anything under `/images/**` in `public/` is imported statically so Next infers width/height.
- **Tracking pixels use plain `<img>`.** Noscript analytics pixels (1x1 GIFs from domains not in `remotePatterns` like `simpleanalyticscdn.com`, `getclicky.com`) must use `<img>` to avoid failed optimizer requests.

**Detection Commands:**

```bash
# Find direct proxy path usage outside canonical helper (should return zero results)
rg "/api/cache/images" --type ts --type tsx src/ | rg -v "lib/utils/cdn-utils.ts"

# Find <Image> components missing sizes prop
rg "<Image" --type tsx -A5 | rg -v "sizes="

# Verify remotePatterns covers all CDN hosts
rg "remotePatterns" next.config.ts -A 50
```

Document every policy change here **before** merging code. If a future regression appears, first check this section and `image-stack.md` to keep the rules consistent.
