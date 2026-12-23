# SEO Architecture

## Crawler-visible index shells

The `/books` and `/bookmarks` headings and introductions sit outside their data-grid Suspense
boundaries. Segment loading boundaries live under book details and bookmark tags, not bookmark
details (see [Renamed bookmarks](bookmark-seo.md#renamed-bookmarks)) or the collection roots: a root `loading.tsx` can outline the whole collection into a
hidden React segment even when its heading is synchronous. Verify visible `<main>` content in
non-JavaScript HTTP HTML as well as the hydrated page.

Legacy `/bookmarks/domain/[domainSlug]` redirects use a GET Route Handler, not a suspended page:
successful resolutions return an actual HTTP308 with a relative Location, rather than HTTP200
with a streamed meta refresh. Explicit IDs resolve from the current slug mapping even when the
separately cached feed is stale; missing IDs, unmatched domains, and unavailable mappings remain
temporary307 redirects rather than permanently pinning a lookup failure to the hub.

Thoughts metadata and content derive from one cached snapshot, so their empty/nonempty decisions
cannot expire independently. Bookmark detail graphs contain one canonical WebPage with the
third-party CreativeWork in `about`, not two WebPage identities for the same URL. The static
bookmark collection heading is page-level context outside the optional Latest window; its
Discover/Latest navigation copy applies to either feed mode.

Indexability headers use the HTTP Host authority, not a client-supplied `X-Forwarded-Host` value.
The canonical production hostname is the only public indexable host; an unredirected `www` alias
is excluded too. No custom forwarded-host cache variation is needed.

IndexNow runs once at scheduler startup, not every two-hour data refresh. Its default temporary
announcement ledger deduplicates repeated commands within that container; it is not durable across
replacement containers (the production scheduler has no filesystem mounts). The seven-day sitemap
change filter remains the cross-deployment selection rule; this does not promise exactly-once
announcements or demonstrate historical submission abuse.

## Verified front-end parity contracts

- Blog collection JSON-LD lists published article URLs, not breadcrumb navigation. Blog listing
  OpenGraph uses `website`; actual article pages retain supported article publication dates.
- Contact's existing public heading/introduction renders before window-registry effects; book
  window chrome does not duplicate the reading-list content H1. Privacy-card guards remain.
- IndexNow can run with its own configuration independently of Google credentials. A real dry-run
  previews without submission POSTs; known failures return a nonzero command outcome while scheduler
  startup remains available. `--debug` is not a dry-run.
- `/books` omits sitemap `lastmod` until its runtime content owner supplies a true change watermark;
  a fixed page metadata date is not a reading-list freshness signal.

Do not copy platform-scale image-derivative or sitemap machinery without measured demand. The
registered eight-URL audit is a bounded sample; GSC and personal-zone traffic analytics were not
available for ranking or cost claims.

**Functionality:** `seo`

## Core Purpose

Provides comprehensive search engine optimization through metadata generation, structured data (JSON-LD), dynamic sitemap/robots.txt, automated submissions, and a universal OpenGraph image API with multi-tier fallback. Features Zod validation for metadata quality and idempotent operations throughout.

## Architecture Overview

### Data Flow

```
1. Content (Blog/Pages) -> Metadata Generation -> Next.js Head
2. External URLs -> OG Fetch -> Multi-tier Fallback -> S3 Persistence
3. Sitemap Build -> Automated Submission -> Search Engines
4. Social Crawlers -> og-image API -> Optimized Delivery
```

### Key Design Decisions

1. **Universal OG Image API** - Single endpoint normalizes all image sources
2. **Idempotent Persistence** - Hash-based keys prevent duplicate uploads
3. **Environment-Aware** - Async for web runtime, sync for batch processing
4. **X.com Mitigation** - vxtwitter.com proxy for reliable Twitter cards

## Key Components

### Core Infrastructure

- **`lib/seo/*` modules**: Direct module imports (barrel removed)
  - Entry imports now target concrete modules like `metadata.ts`, `schema.ts`, and `utils.ts`
  - Core functions remain: `getStaticPageMetadata`, `getBlogPostMetadata`, `getProfilePageMetadata`
  - Integrates metadata, validation, and schema generation without a barrel surface

- **`lib/seo/metadata.ts`** (293 lines): Metadata generation engine
  - Creates platform-specific metadata (Twitter, OpenGraph, Dublin Core)
  - Character limit enforcement per platform requirements
  - Fallback chains for missing metadata
  - Integration points for JSON-LD schema graph

- **`data/metadata.ts`** (213 lines): Single source of truth
  - All site-wide constants (name, author, social handles)
  - Image registry with TODO tracking for missing assets
  - Environment-aware URL construction
  - Type-safe exports with validation

## Image Asset Management

### Centralized Registry

All SEO images defined in `data/metadata.ts` via `SEO_IMAGES` constant:

| Constant                   | Purpose                                      | Source path                                     |
| -------------------------- | -------------------------------------------- | ----------------------------------------------- |
| `SEO_IMAGES.ogDefault`     | Site-wide default OpenGraph and Twitter card | `/images/og/default-og.png`                     |
| `SEO_IMAGES.ogBookmarks`   | Bookmarks collection card                    | `/images/og/bookmarks-og.png`                   |
| `SEO_IMAGES.ogProjects`    | Projects collection card                     | `/images/og/projects-og.png`                    |
| `SEO_IMAGES.ogBlogIndex`   | Blog index card                              | `/images/og/blog-og.png`                        |
| `SEO_IMAGES.ogExperience`  | Experience and CV card                       | `/images/og/experience-og.png`                  |
| `SEO_IMAGES.ogEducation`   | Education card                               | `/images/og/education-og.png`                   |
| `SEO_IMAGES.ogInvestments` | Investments card                             | `/images/og/investments-og.png`                 |
| `SEO_IMAGES.ogContact`     | Contact card                                 | `/images/og/contact-og.png`                     |
| `SEO_IMAGES.faviconIco`    | Favicon (ICO multi-size)                     | `/images/favicons/favicon.ico`                  |
| `SEO_IMAGES.appleTouch`    | Apple touch icon 180x180                     | `/images/favicons/apple-180x180-touch-icon.png` |
| `SEO_IMAGES.android192`    | Android/manifest 192x192                     | `/images/favicons/android-chrome-192x192.png`   |
| `SEO_IMAGES.android512`    | Android/manifest 512x512                     | `/images/favicons/android-chrome-512x512.png`   |

**URL Processing**: All relative paths converted to absolute HTTPS URLs via `ensureAbsoluteUrl()` ensuring crawler compatibility.

### Structured Data Generation

- **`lib/seo/schema.ts`** (456 lines): JSON-LD schema graph builder
  - Generates interconnected Schema.org entities
  - Entity creators: `Person`, `Article`, `WebSite`, `WebPage`, `ProfilePage`, `CollectionPage`
  - Automatic `@graph` relationship linking
  - Date/time formatting for search engines
  - Author and publisher entity deduplication
  - Collection `ItemList` members come only from explicit actual items; omit the list when unavailable, never derive members from breadcrumbs
  - Profile graphs do not fabricate interaction statistics; individual bookmark detail graphs use `bookmark-item`, not a collection
  - Founder facts use JSON-LD `@reverse.founder`: each Organization was founded by the Person, not the other way around. `/llms.txt` reuses the factual organization list without changing its meaning.

- **`types/seo/schema.ts`** (234 lines): Schema.org type definitions
  - Comprehensive interfaces for all entity types
  - Type-safe `SchemaParams` for generation
  - Strict compliance with Schema.org specifications
  - Support for extensions (breadcrumbs, search actions)

### OpenGraph Implementation

- **`lib/seo/opengraph.ts`** (178 lines): OpenGraph metadata builder
  - Article-specific OpenGraph with publish/modified times
  - Multi-image support with fallback chains
  - Platform-specific formatting (Twitter vs Facebook)
  - Integration with og-image API endpoints

- **`lib/seo/og-validation.ts`** (289 lines): Validation & cache management
  - Image dimension validation (min 144x144, optimal 1200x630)
  - Required tag verification with helpful errors
  - Cache-busting URL generation for forced refreshes
  - Platform compliance checks (Twitter Cards, OpenGraph Protocol)

- **`types/seo/opengraph.ts`** (141 lines): OpenGraph type system
  - Zod schemas for external data validation
  - Type-safe interfaces: `ArticleOpenGraph`, `ProfileOpenGraph`, `WebsiteOpenGraph`
  - Karakeep fallback data structures
  - Cache entry schemas with timestamps

### OpenGraph Validation & Cache Management

#### Validation System

The OpenGraph validation system ensures all social media metadata meets platform requirements and provides consistent previews across Twitter, Facebook, LinkedIn, and other social platforms.

**Core Features:**

- **Image Validation**: Checks dimensions (minimum 144x144px, recommended 1200x630px), format compatibility, and URL accessibility
- **Metadata Validation**: Verifies required tags (`og:title`, `og:description`, `og:image`, `og:url`) and character limits
- **Cache Busting**: Generates cache-busted URLs to force social media crawlers to refresh content
- **Platform Compliance**: Follows Twitter Cards and OpenGraph protocol specifications

#### Testing & Continuous Validation

**Automated Testing:**

- **`__tests__/lib/seo/og-validation.test.ts`**: Comprehensive test suite that runs in CI/CD
  - Validates all page metadata for consistency
  - Tests image URL processing and cache busting
  - Verifies asset consistency and fallback dimensions
  - Warns about missing image files without failing builds

**Manual Cache Clearing:**

- **`scripts/validate-opengraph-clear-cache.ts`**: Utility for forcing Twitter cache refresh
  - Validates OpenGraph metadata for key pages
  - Submits cache clearing requests to Twitter's Card Validator API
  - Handles rate limiting and API response errors gracefully
  - Takes 5-10 minutes for changes to propagate across Twitter's CDN

#### Usage Examples

```bash
# Run OpenGraph validation tests
pnpm run test __tests__/lib/seo/og-validation.test.ts

# Manual cache clearing after metadata updates
pnpm run scripts/validate-opengraph-clear-cache.ts

# Add to package.json for convenience
{
  "scripts": {
    "validate-opengraph": "pnpm run scripts/validate-opengraph-clear-cache.ts"
  }
}
```

#### Integration with Metadata Generation

The validation system integrates seamlessly with the existing metadata pipeline:

```typescript
// Automatic validation in development
import { validateOpenGraphMetadata } from "@/lib/seo/og-validation";

// In lib/seo/opengraph.ts - validation runs automatically in development
if (process.env.NODE_ENV === "development") {
  const validation = validateOpenGraphMetadata(ogMetadata);
  if (!validation.isValid) {
    console.error("OpenGraph validation errors:", validation.errors);
  }
}
```

## Universal OpenGraph Image API

### Overview

The `/api/og-image` endpoint serves as the single source of truth for ALL OpenGraph images in the application, providing a unified interface that handles multiple image sources with comprehensive fallback logic.

### Image Source Hierarchy

The API processes images through a strict priority hierarchy:

1. **Memory Cache** (removed) - Now relies on HTTP cache headers and CDN
2. **S3 Storage** - Pre-persisted images for optimal performance
3. **External Fetch** - Direct HTTP fetch with retry logic
4. **Karakeep Fallback** - Bookmarking service assets (for bookmarks)
5. **Domain Fallback** - Platform-specific default images
6. **Generic Fallback** - Site-wide default OpenGraph image

### API Parameters

- **`url`** (required): S3 key, external URL, or domain URL
- **`assetId`** (optional): Karakeep asset ID for priority handling
- **`bookmarkId`** (optional): Enables domain-specific fallbacks

### Key Features

#### Idempotent Image Persistence

The system ensures reliable, idempotent image storage through:

- **Idempotency Keys**: Generated from URL hash to prevent duplicate S3 uploads
- **Background Persistence**: Non-blocking image uploads to S3
- **Environment-Aware**: `IS_DATA_UPDATER=true` enables synchronous persistence for batch jobs

```typescript
// Example from og-image/route.ts
const urlHash = url.replace(/[^a-zA-Z0-9.-]/g, "_");
const idempotencyKey = `og-image-${urlHash}`;
scheduleImagePersistence(url, OPENGRAPH_IMAGES_S3_DIR, "OG-Image-API", idempotencyKey, url);
```

#### Docker Environment Fix

The API includes a critical fix for Docker environments where `request.url` contains `0.0.0.0`:

```typescript
// Uses getBaseUrl() instead of request.url for redirects
const baseUrl = getBaseUrl();
return NextResponse.redirect(new URL(assetUrl, baseUrl).toString(), { status: 302 });
```

### Reliability Issues with X.com/Twitter

#### Known Issues

1. **Direct Fetch Failures**: X.com frequently blocks or rate-limits OpenGraph scrapers
2. **Inconsistent Metadata**: Twitter's OpenGraph tags are often incomplete or missing
3. **Cache Staleness**: Twitter aggressively caches images, making updates unreliable
4. **API Deprecation**: Twitter's API changes have broken traditional OpenGraph fetching

#### Mitigation Strategies

1. **Proxy Services**: Uses `vxtwitter.com` as fallback (fxtwitter.com no longer returns profile metadata)
2. **Multi-Tier Retry**: Attempts direct fetch first, then proxy, then Karakeep fallback
3. **S3 Persistence**: Stores successful fetches to avoid repeated failures
4. **Cache Busting**: Implements versioned URLs to force re-fetches

```typescript
// From lib/opengraph/fetch.ts
if (normalizedUrl.includes("twitter.com/") || normalizedUrl.includes("x.com/")) {
  const proxyUrl = normalizedUrl.replace(
    /https:\/\/(twitter\.com|x\.com)/,
    "https://vxtwitter.com",
  );
  // Only use vxtwitter.com - fxtwitter.com returns empty metadata for profiles
}
```

### Image Persistence Flow

```
External URL -> Fetch -> Validate -> Transform -> S3 Upload -> CDN Serve
                 | (fail)
             Proxy Fetch
                 | (fail)
            Karakeep Assets
                 | (fail)
            Domain Fallback
```

### Performance Optimizations

1. **302 Redirects**: Avoids proxying image data through the API
2. **S3 CDN Priority**: Always prefers direct CDN URLs when available
3. **Background Processing**: Non-blocking persistence for web runtime
4. **Idempotent Storage**: Prevents duplicate uploads and wasted bandwidth

### Site Indexing & Submission

#### Generation

- **`app/robots.ts`**: Dynamically generates the `robots.txt` file using a server-side route handler
  - Production: Allows all crawlers everywhere except private API endpoints. Pages are kept out of
    search with `noindex`, never `Disallow`: a crawler that may not fetch a URL cannot read its
    `noindex`, its redirect, or its 404
  - Non-production: Blocks all crawlers to prevent indexing of staging sites
- **`app/sitemap.ts`**: Cache Components orchestrator for domain sitemap collectors
  - Includes: static pages, project detail pages, blog posts and published thoughts
  - Priorities: Home (1.0), Investments/Projects (0.9), Experience/Education (0.8), Blog/Bookmarks (0.7)
  - Uses trimmed, validated frontmatter slugs for blog URLs and frontmatter dates for `lastModified` when available
- **`lib/seo/search-exclusion.ts`**: Blog tag pages, book detail pages, thin or paginated bookmark tag
  pages, and bookmarks without a stored analysis or a substantive note serve `noindex, follow` and stay
  out of the sitemaps. They repeat third-party metadata or only list other pages, and searchers did not
  use them. [Bookmark SEO Graduation](bookmark-seo.md) owns the bookmark gates and their evidence.
- **`next.config.ts` `htmlLimitedBots`**: Next streams metadata into `<body>` for any user agent
  its bot list misses, and Google ignores a `rel=canonical` outside `<head>`. Extending
  `HTML_LIMITED_BOT_UA_RE` across search, AI, SEO-audit and CLI user agents renders `<title>`,
  canonical, robots and OpenGraph tags synchronously in `<head>` for crawlers, unfurlers and HTTP
  probes while keeping partially prerendered static shells for interactive browsers (installed
  source: `node_modules/next/dist/server/lib/streaming-metadata.js`,
  `node_modules/next/dist/build/templates/app-page-runtime.js:347-348`; docs:
  nextjs.org/docs/app/api-reference/config/next-config-js/htmlLimitedBots).
- **Non-canonical hosts**: Responses served from any host other than `williamcallahan.com` carry
  `X-Robots-Tag: noindex`, so preview, staging and alternate hostnames never compete with the
  canonical URL.
- **`app/llms.txt/route.ts`**: Serves `/llms.txt`, a plain-text index of the canonical pages for
  LLM crawlers and answer engines.
- **Rendered HTML contracts**: Every page renders exactly one semantic `<h1>`; window chrome titles
  are not headings, and MDX post bodies start at `##` because `BlogHeader` renders the post title.
  `/bookmarks` and `/books` render their `<main>`, `<h1>` and introduction outside `<Suspense>`, so
  the prerendered shell carries them. `images.deviceSizes` stops at `1920`, so no `srcset`
  candidate exceeds the widest rendered layout.
- **Structured data**: Pages reference one `Person` entity by `@id` (`/#person`) as author and
  publisher, the Knowledge Graph identity for the site owner. Bookmark pages describe the saved
  third-party page as a `WebPage`/`CreativeWork` and never claim authorship of it.
- **`next.config.ts` `LEGACY_URL_REDIRECTS`**: Permanent redirects for URLs search engines still
  hold: posts first published under their MDX filename, projects slugged before the current
  name-derived scheme, and WordPress-era posts with a migrated equivalent. Without them a renamed
  slug answers 200 with `noindex` and a WordPress-era URL answers 404, so the old URL leaves the
  index without passing its links to the current page.

#### Automated Submission

- **`scheduler/submit-sitemap.ts`**: Submits the sitemap once per scheduler start, which is once
  per deploy (`scheduler/entrypoint.sh`); static pages change only when a deploy
  ships them, while a bookmark that gains an analysis or a note between deploys is announced at the
  next start and appears in `/bookmarks-sitemap.xml` within its one-hour cache
  - **Google Search Console**: Uses Webmasters API v3 with Service Account authentication
  - **Bing IndexNow**: POSTs only sitemap URLs modified within the last week, and nothing when none
    changed; IndexNow is for recently added or updated URLs, not the full URL list. A ledger in
    `os.tmpdir()` records each accepted URL with its `lastModified`, so a later run re-announces
    only URLs whose `lastModified` moved (the `/bookmarks` feed refresh included); entries older
    than 14 days are pruned. The ledger lives in the container's writable layer, so a new
    container starts with an empty one
  - Production-only execution (checks `NEXT_PUBLIC_SITE_URL`)
  - Command line options: `--google-only`, `--indexnow-only`, `--debug`
- **`scheduler/scheduler.ts`**: Orchestrates automated tasks
  - Bookmark refresh: Every 2 hours; it submits nothing; the next scheduler start announces changed bookmark URLs
  - GitHub activity: Daily at midnight PT
  - Logo updates: Weekly on Sunday at 1 AM PT
  - Uses `node-cron` with jitter for load distribution

### Metadata Validation

- **`types/seo/metadata.ts`**: Now includes comprehensive Zod validation schemas alongside type definitions:
  - **SEO_LIMITS**: Constants defining optimal character lengths for various metadata fields
  - **Validation Schemas**: `metadataSchema`, `profilePageMetadataSchema`, `collectionPageMetadataSchema`, etc.
  - **Validation Functions**: `validateMetadata()`, `safeValidateMetadata()`; page-specific validation calls the profile or collection schema directly
  - **Benefits**: Ensures metadata adheres to SEO best practices, enforces character limits, validates URLs, and provides helpful error messages
  - Enhanced with URL security validation to prevent SSRF attacks in metadata URLs

### Supporting Files

- **`lib/seo/dynamic-metadata.ts`** and **`lib/seo/url-utils.ts`**: Shared metadata/url constants and helpers used across SEO builders.
- **`lib/seo/utils.ts`**: Provides helper functions for date formatting (`formatSeoDate`) and URL normalization (`ensureAbsoluteUrl`). `formatSeoDate` formats using Pacific time via `Intl.DateTimeFormat` so server timezone does not skew SEO timestamps.
- **`components/seo/json-ld.tsx`**: The canonical renderer for a native, parseable `JSON-LD` `<script>` element in page markup.
- **Type Definitions (`types/seo/*.ts`)**: A suite of type files that ensure type safety across the entire SEO module. `types/seo.ts` serves as an aggregator, re-exporting types from the other files in its directory.

## Data Flow for a Blog Post

1. `[slug]/page.tsx` calls `getBlogPostMetadata` from `lib/seo/metadata.ts`.
2. `getBlogPostMetadata` fetches post data and calls `createArticleMetadata` in `lib/seo/metadata.ts`.
3. `createArticleMetadata` orchestrates calls to:
   - `generateSchemaGraph` (`lib/seo/schema.ts`) to build the `JSON-LD` graph.
   - `createArticleOgMetadata` (`lib/seo/opengraph.ts`) to get OpenGraph data.
   - `formatSeoDate` (`lib/seo/utils.ts`) to format timestamps.
4. The aggregated metadata is returned as a `Next.js` `Metadata` object to the page, which Next.js then uses to render the final `<head>` section of the HTML document.

This modular architecture ensures a clear separation of concerns, making the SEO system robust and maintainable.

## Example Usage

### Importing from Concrete Modules

```typescript
import { createArticleMetadata } from "@/lib/seo/metadata";
import { safeValidateMetadata } from "@/types/seo/metadata";

// Validate metadata configuration
const validationResult = safeValidateMetadata(metadata);
if (!validationResult.success) {
  console.error("Metadata validation errors:", validationResult.errors);
}
```

### Validating Page Metadata

```typescript
import { profilePageMetadataSchema } from "@/types/seo/metadata";

// This will throw if validation fails
const validatedHomeMetadata = profilePageMetadataSchema.parse({
  title: "My Personal Site",
  description: "A great website",
  dateCreated: "2026-01-01T00:00:00Z",
  dateModified: "2026-01-02T00:00:00Z",
  bio: "Welcome to my site",
});
```

## Sitemap Generation Details

### Content Sources

The `app/sitemap.ts` file aggregates content from multiple sources:

1. **Static Pages**: Manually defined routes with fixed priorities
2. **Project Detail Pages**: `/projects/[slug]` entries derived via `getAllProjectSlugs()` (`src/lib/projects/slug-helpers.ts`), matching the route's canonical slugs; query-variant URLs (`/projects?tag=...`) canonicalize to `/projects` and are excluded
3. **Blog Posts**: `src/lib/sitemap/blog-collector.ts` projects the canonical inventory from `getAllPostsMeta()`, so sitemap URLs use the same frontmatter slugs as blog routes and static params
4. **Thoughts**: `src/lib/sitemap/content-collectors.ts` lists published thoughts; `/thoughts` itself is listed only once a thought exists
5. **Bookmarks listing**: `/bookmarks` takes its `lastModified` from the bookmark index (`src/lib/sitemap/bookmark-collectors.ts`)

Bookmark detail, bookmark tag, blog tag and book detail pages are excluded (see `lib/seo/search-exclusion.ts` above).

Bookmark freshness belongs to `src/lib/bookmarks/content-dates.ts`: the latest valid
`modifiedAt`, `dateCreated`, or `dateBookmarked`. Generic `getSafeDate`/`getLatestDate`
belong to `src/lib/utils/date-format.ts`; `lib/sitemap/date-utils.ts` retains sitemap
path/error handling, not date compatibility exports. Missing content dates do not
become “now” merely because a fetch or index rebuild ran.

### Canonical Routes and Native Content

- Latest bookmarks render the requested `/bookmarks?feed=latest&page=N` slice with native anchors. Pages above 1 self-canonicalize with that query; page 1 canonicalizes to `/bookmarks`. Invalid/out-of-range Latest pages return not-found/noindex metadata. Discover retains full topic counts for “See all” and links to Latest.
- Book aliases permanently redirect to the slug generated from the resolved book; metadata uses that same canonical slug. Unknown and draft-only blog tags use `notFound()` and noindex metadata without a self-canonical. This does not change direct draft-article visibility (see [`blog.md`](blog.md#notes)).
- Project text and destination links stay server-owned, outside optional short-lived analysis reads; contact windows/cards render normal initial HTML without effect-mount gates. Keep Cache Components and metadata streaming (see [`nextjs-framework.md`](../standards/nextjs-framework.md#essential-html-and-optional-short-lived-caches)).
- `isAccessChallenge()` (`lib/opengraph/validation.ts`) rejects publisher verification screens as article/OG content. Blocked captures remain honest saved links; healthy prior archives are preserved, while blocked sources without retrieved bodies suppress cached article-analysis UI (see [`bookmarks.md`](bookmarks.md#enrichment-preservation-contract)).
- `e2e/native-content.spec.ts` checks no-JavaScript project/contact DOM; `e2e/seo-output.spec.ts` checks missing/draft-only versus published blog tags. The existing production smoke calls `scripts/native-content-smoke.ts` to validate visible native headings, descriptions, and normalized destination URLs, excluding Flight scripts and hidden streamed segments.

### URL Construction

```typescript
// Example URL patterns generated
https://site.com/                    // Home (priority: 1.0)
https://site.com/projects/[slug]     // Project detail pages (priority: 0.7)
https://site.com/blog/post-slug      // Blog posts (priority: 0.7)
https://site.com/thoughts/[slug]     // Published thoughts (priority: 0.6)
```

## Automated Submission Workflow

### Architecture

```mermaid
graph TD
    subgraph "Data Sources"
        A[Blog Posts] --> B[app/sitemap.ts]
        C[Projects and Thoughts] --> B
        D[Static Routes] --> B
    end

    subgraph "Build Process"
        B -->|Next.js Build| E[/sitemap.xml]
    end

    subgraph "Scheduler start (scheduler/entrypoint.sh)"
        F[Deploy] --> H[Submit Sitemap]
    end

    subgraph "Submission (scheduler/submit-sitemap.ts)"
        H --> I{Production Check}
        I -->|Yes| K[Google Client]
        I -->|Yes| L[IndexNow: URLs changed in the last week]
    end

    subgraph "External APIs"
        K -->|Service Account| M[Google Search Console]
        L -->|API Key| N[Bing IndexNow]
    end

    style F fill:#f9f,stroke:#333,stroke-width:2px
    style I fill:#ccf,stroke:#333,stroke-width:2px
```

### Environment Configuration

| Variable                                | Description                   | Example                                                           | Required For      |
| --------------------------------------- | ----------------------------- | ----------------------------------------------------------------- | ----------------- |
| `GOOGLE_PROJECT_ID`                     | GCP project identifier        | `my-project-123`                                                  | Google submission |
| `GOOGLE_SEARCH_INDEXING_SA_EMAIL`       | Service account email         | `sa@project.iam.gserviceaccount.com`                              | Google submission |
| `GOOGLE_SEARCH_INDEXING_SA_PRIVATE_KEY` | Full private key with headers | `"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"` | Google submission |
| `INDEXNOW_KEY`                          | Bing IndexNow API key         | `abc123def456`                                                    | Bing submission   |
| `NEXT_PUBLIC_SITE_URL`                  | Production site URL           | `https://williamcallahan.com`                                     | All submissions   |
| `NODE_ENV`                              | Environment indicator         | `production`                                                      | Production check  |

### Setup Requirements

#### Google Search Console

1. Enable "Google Search Console API" in GCP
2. Create Service Account with JSON key
3. Add Service Account email to Search Console property with "Owner" permission
4. Store credentials in environment variables

#### Bing IndexNow

1. Generate unique key for `INDEXNOW_KEY`
2. Create verification file: `public/[KEY].txt` containing only the key
3. Ensure file is accessible at `https://site.com/[KEY].txt`

### Execution Flow

1. **Trigger**: The scheduler container starts (each deploy) and runs `submit-sitemap` once
2. **Production Check**: Verifies `NEXT_PUBLIC_SITE_URL` matches the canonical production URL
3. **Submission**:
   - Google: PUT to the Webmasters API sitemaps endpoint
   - IndexNow: POST of the sitemap URLs modified within the last week and not already in the ledger; skipped when there are none

## Operations & Maintenance

### Monitoring

- **Submission Logs**: Check console output from scheduler process
- **Google Search Console**: Verify sitemap status in web interface
- **Bing Webmaster Tools**: Monitor IndexNow submission results

### Manual Testing

```bash
# Test sitemap generation
pnpm run build
curl http://localhost:3000/sitemap.xml

# Test submission (dry run)
NODE_ENV=development pnpm run submit-sitemap -- --debug

# Force production submission (use with caution)
FORCE_SITEMAP_SUBMIT=true NODE_ENV=production NEXT_PUBLIC_SITE_URL=https://williamcallahan.com pnpm run submit-sitemap
```

### Common Issues

1. **Missing Environment Variables**: Check all required vars are set
2. **Invalid Service Account**: Verify JSON key formatting and permissions
3. **IndexNow 403 Error**: Ensure verification file is publicly accessible
4. **Stale Sitemap**: Build process must complete before submission

## Special Character Handling in URLs

### Tag Slug Generation

The `tagToSlug` function handles special characters in tags to generate SEO-friendly URLs:

| Original Tag | Generated Slug | URL Path                      |
| ------------ | -------------- | ----------------------------- |
| `AI & ML`    | `ai-and-ml`    | `/bookmarks/tags/ai-and-ml`   |
| `C++`        | `c-plus-plus`  | `/bookmarks/tags/c-plus-plus` |
| `C#`         | `c-sharp`      | `/bookmarks/tags/c-sharp`     |
| `.NET`       | `dotnet`       | `/bookmarks/tags/dotnet`      |
| `Node.js`    | `nodedotjs`    | `/bookmarks/tags/nodedotjs`   |
| `Vue@3`      | `vue-at-3`     | `/bookmarks/tags/vue-at-3`    |

### URL Safety

- All generated slugs are URL-safe (lowercase alphanumeric with hyphens)
- Unicode control characters are stripped
- Leading/trailing special characters are handled gracefully
- Empty or whitespace-only tags are filtered out

## External Dependencies & Versions

### Production Dependencies

| Package               | Version | Purpose      | Usage in SEO                               |
| --------------------- | ------- | ------------ | ------------------------------------------ |
| `next`                | 15.1.5  | Framework    | Metadata API, App Router, dynamic routes   |
| `react`               | 19.1.0  | UI library   | Server components for SEO tags             |
| `zod`                 | 3.25.67 | Validation   | Metadata validation, external data parsing |
| `cheerio`             | 1.1.0   | HTML parsing | OpenGraph tag extraction from HTML         |
| `node-cron`           | 4.2.0   | Scheduling   | Scheduled data refresh jobs                |
| `@aws-sdk/client-s3`  | 3.840.0 | S3 client    | OG image persistence, metadata storage     |
| `google-auth-library` | 10.1.0  | Google APIs  | Search Console API authentication          |
| `schema-dts`          | 1.1.5   | Schema types | TypeScript types for Schema.org            |

### Platform-Specific Requirements

#### Google Search Console

- Service Account with JSON key required
- Search Console API v3 enabled in GCP
- Owner permission on verified property

#### Bing IndexNow

- API key stored as `INDEXNOW_KEY`
- Verification file at `/public/[KEY].txt`
- No authentication beyond key verification

#### S3 Configuration

- Bucket with public read access for images
- CDN configured via `NEXT_PUBLIC_S3_CDN_URL` (canonical CDN env var for both server and client)
- Proper CORS headers for image serving

## Comprehensive OpenGraph Architecture

### Data Flow Overview

```
1. Page Request -> Next.js Metadata API
2. Metadata Generation -> Schema.org JSON-LD + OpenGraph tags
3. Image Resolution -> og-image API -> Multi-tier fallback
4. Social Platform -> Crawler -> Cache -> Display
```

### Critical Design Decisions

#### 1. Universal Image API (`/api/og-image`)

**Problem**: Multiple image sources (S3, external URLs, Karakeep assets) with varying reliability
**Solution**: Single endpoint that normalizes all sources with intelligent fallback
**Trade-offs**: Additional hop for some images, but ensures reliability and consistency

#### 2. Idempotent Persistence

**Problem**: Duplicate S3 uploads wasting bandwidth and storage
**Solution**: Hash-based idempotency keys ensuring each unique image uploaded once
**Trade-offs**: Slightly more complex key generation, but prevents resource waste

#### 3. Environment-Aware Processing

**Problem**: Memory constraints in edge runtime vs batch processing needs
**Solution**: `IS_DATA_UPDATER` flag switches between async (web) and sync (batch) modes
**Trade-offs**: Different code paths, but optimizes for each environment

#### 4. X.com/Twitter Proxy Strategy

**Problem**: Direct OpenGraph fetching frequently blocked by X.com
**Solution**: Fallback to vxtwitter.com proxy service
**Trade-offs**: Dependency on third-party service, but enables reliable Twitter previews

### Memory and Performance Characteristics

- **Image Processing**: Streaming transforms to avoid large buffer allocations
- **Background Persistence**: Non-blocking in web runtime to maintain low latency
- **S3 Direct Serving**: 302 redirects avoid proxying image bytes through API
- **Cache Headers**: Proper HTTP caching reduces redundant fetches

### Monitoring and Operations

#### Health Indicators

- S3 image persistence success rate
- OpenGraph fetch success/failure by domain
- Cache hit rates for persisted images
- API response times and error rates

#### Manual Operations

```bash
# Validate and clear social media caches
pnpm run scripts/validate-opengraph-clear-cache.ts

# Refresh all bookmark OpenGraph images
pnpm run scripts/refresh-opengraph-images.ts

# Force sitemap resubmission
FORCE_SITEMAP_SUBMIT=true NODE_ENV=production NEXT_PUBLIC_SITE_URL=https://williamcallahan.com pnpm run submit-sitemap
```

## Performance Characteristics

### Response Times

- **Metadata Generation**: <5ms server-side
- **OG Image API**: ~50-200ms (CDN hit) / ~300-500ms (external fetch)
- **Sitemap Generation**: ~100-200ms for 1000+ URLs
- **Cache Propagation**: 5-10 minutes for social platforms

### Memory Usage

- **No memory caching** for OG images (relies on HTTP/CDN)
- **Streaming HTML parsing** for external OpenGraph
- **Batch processing** uses sync mode to control memory

## Bugs & Improvements Inventory

### Type/Validation Issues (HIGH PRIORITY)

1. **Duplicate Type Definition** - `types/seo/metadata.ts:33-38`
   - Impact: `ArticleMetadata` extends `ExtendedMetadata` but redefines `other` property
   - Fix: Remove duplicate property, rely on base type

2. **Missing Zod Validation** - `app/api/og-image/route.ts:159`
   - Impact: Bookmark payloads can be consumed without runtime validation
   - Current: PostgreSQL-backed bookmark reads flow into route helpers without a dedicated schema parse checkpoint in this path
   - Fix: Add `UnifiedBookmarkSchema.array().parse()` at the route boundary
   - **PARTIAL**: Created schema directory at `types/schemas/` with initial validation schemas. Full route-boundary validation remains pending.

3. **Confusing Type Re-exports** - `types/seo/metadata.ts:18-30`
   - Impact: Aliased imports create confusion (e.g., `ProfilePageSchema as ProfileSchema`)
   - Fix: Use direct imports without aliasing

### Performance Issues (MEDIUM PRIORITY)

4. **Synchronous Cheerio Parsing** - `lib/opengraph/parser.ts:58-172`
   - Impact: Large HTML documents block event loop
   - Current: Synchronous `cheerio.load(html)`
   - Fix: Consider streaming HTML parser for large documents

5. **No Request Deduplication** - `lib/opengraph/fetch.ts`
   - Impact: Duplicate OG fetches for same URL
   - Fix: Implement request coalescing like S3 utils

### Missing Features (LOW PRIORITY)

6. **No Dynamic OG Images** - Throughout
   - Impact: Can't generate custom OG images per page
   - Current: Static images only
   - Future: Consider @vercel/og or satori integration

7. **Limited Schema.org Types** - `lib/seo/schema.ts`
   - Impact: No support for Product, Event, Recipe schemas
   - Fix: Add commonly needed schema types

### VERIFIED SECURE

- **Environment Variables**: All use server-only patterns
- Server and client code use `NEXT_PUBLIC_S3_CDN_URL` as the canonical CDN variable
- **No Hydration Issues**: SEO is server-side only
- **No Memory Leaks**: Removed memory caching for OG images
- **Async Handling**: No blocking operations found
- **URL Validation**: All external URLs validated against SSRF attacks
- **Path Traversal Protection**: All file paths sanitized

## Operations & Monitoring

### Health Indicators

- **OG Fetch Success Rate**: Track by domain in logs
- **S3 Persistence**: Monitor failed uploads in error logs
- **Sitemap Submission**: Check scheduler logs for API responses
- **Cache Hit Rates**: Available via CDN analytics

### Manual Operations

```bash
# Validate OpenGraph metadata
pnpm run test -- __tests__/lib/seo/og-validation.test.ts

# Clear social media caches (Twitter/X)
pnpm run scripts/validate-opengraph-clear-cache.ts

# Force sitemap resubmission
FORCE_SITEMAP_SUBMIT=true NODE_ENV=production NEXT_PUBLIC_SITE_URL=https://williamcallahan.com pnpm run submit-sitemap

# Refresh bookmark OpenGraph images
pnpm run scripts/refresh-opengraph-images.ts

# Check for missing SEO assets
grep -n "TODO" data/metadata.ts
```

### Common Issues & Solutions

1. **"OG image not updating"**
   - Run cache clear script
   - Check S3 for persisted image
   - Verify og-image API response

2. **"Sitemap not indexed"**
   - Check Google Search Console for errors
   - Verify robots.txt allows crawling
   - Ensure production environment vars set

3. **"Twitter card broken"**
   - Fallback to vxtwitter.com proxy active
   - Check Twitter Card Validator
   - May need manual cache clear

4. **"Missing favicon/OG image"**
   - Create assets marked TODO in data/metadata.ts
   - Follow exact filename conventions
   - Deploy to public/ directory

## Related Documentation

- **[`opengraph.md`](./opengraph.md)**: Deep dive into OG system
- **[`s3-storage.md`](../architecture/s3-storage.md)**: Image persistence details
- **[`caching.md`](../architecture/caching.md)**: Cache strategies for SEO
- **[`react-patterns.md`](../standards/react-patterns.md)**: Server component patterns
