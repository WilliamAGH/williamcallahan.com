# Bookmarks Architecture

**Functionality:** `bookmarks`

## Core Purpose

The bookmarks system orchestrates fetching, processing, enriching, and serving bookmark data from an external API (Karakeep). It provides a rich, searchable, and performant bookmark collection with advanced features like pagination, tag filtering, and automatic metadata enrichment. **Alongside blog articles, bookmarks is our highest-traffic surface**, so every optimization described here is mandatory, not optional.

## Architecture Overview

### Data Flow

```
Karakeep API -> Selective Refresh Jobs -> Drizzle writes (bookmarks + taxonomy/index tables + bookmarks_tags + bookmarks_tags_links)
                                                   |
                              PostgreSQL read model (lists/pages/tags/index joins)
                                                   |
                                        Next.js Cache Components (pages, RSCs)
                                                   |
                                   Clients (lists, detail pages, related content)
```

### Key Components

1. **Refresh & Data Access Layer** (`lib/bookmarks/bookmarks-data-access.server.ts`)
   - Manages PostgreSQL-first runtime reads and PostgreSQL persistence
   - Uses in-process refresh locking for refresh operations and selective rewrites
   - Handles request coalescing and deduplication
   - Provides paginated and tag-filtered data access from PostgreSQL query modules

2. **Service Layer** (`lib/bookmarks/service.server.ts`)
   - Business logic orchestration
   - Coordinates between data access and external APIs
   - Manages refresh cycles and cache invalidation

3. **API Endpoints (request-time execution + explicit no-store headers)**
   - `/api/bookmarks` - Paginated bookmark retrieval with tag filtering and feed mode (`?feed=discover|latest`)
   - `/api/bookmarks/refresh` - Manual refresh trigger (secret protected)
   - `/api/engagement` - Client engagement event ingestion (impression, click, dwell, external_click)
   - `/api/og-image` - Unified OpenGraph image serving

4. **UI Components (Next.js cache consumers)**
   - Server components for initial data fetching (`"use cache"` + cache tags per page/tag slug)
   - Client components for interactivity and pagination
   - Tag navigation with URL-based routing
   - Share functionality with pre-generated URLs
   - Feed toggle (Discover/Latest) in BookmarksWindow title bar
   - Hero row and section breaks for magazine-style discover layout

### Scraped Content Normalization

- Refresh pagination requests `includeContent=true` from Karakeep so crawled page HTML is available during normalization.
- Crawled HTML from the Karakeep API is converted to clean plain text via `normalizeScrapedContentText()` during normalization.
- Normalized text is stored in PostgreSQL as `scraped_content_text`; raw HTML is explicitly excluded from the persisted `content` JSONB column.
- Embedding payload generation uses `scraped_content_text` as the content source (positioned last so server-side token truncation clips its tail first).

### Derived Columns

Derived columns are computed during normalization (`lib/bookmarks/normalize.ts`) and stored in PostgreSQL. The computation is deterministic and reusable for both ingestion and backfill.

- **`word_count`**: `text.trim().split(/\s+/).length` from `scraped_content_text`. Returns `undefined` when no scraped content exists.
- **`reading_time`**: `Math.ceil(wordCount / 200)` (200 WPM). Returns `undefined` when word count is 0 or undefined.
- **`og_title`**, **`og_description`**, **`og_image`**: Populated during OG enrichment (`lib/bookmarks/enrich-opengraph.ts`) or backfilled by fetching bookmark URLs and parsing `<meta property="og:*">` tags.
- **`logo_data`**: `{url, alt}` JSONB mapped from the S3 CDN logo manifest (`json/image-data/logos/manifest.json`) keyed by bookmark domain.

### Enrichment Preservation Contract

Enrichment-owned columns are listed once in `BOOKMARK_ENRICHMENT_FIELDS` (`lib/db/bookmark-record-mapper.ts`); all consumers bind that list:

- **Upsert** (`lib/db/mutations/bookmarks.ts`): preservation uses existing rows inside the locked write transaction. Healthy fields hydrate partial captures; proven challenge fields do not. The resulting explicit NULLs remain NULL rather than resurrecting rejected content. A failed archive read aborts the write.
- **Hydration** (`lib/bookmarks/enrichment-hydration.ts`): freshly normalized Karakeep payloads are merged with prior persisted rows before enrichment, so unchanged bookmarks skip image work and partial refreshes carry enrichment forward.
- **Refresh gate** (`lib/bookmarks/refresh-helpers.ts`): compare the complete fetched source IDs with their persisted rows using the canonical `calculateBookmarksChecksum`. Retained historical rows do not force a miss or enter the returned feed snapshot; no durable row, enrichment, or legacy slug is deleted. Missing/duplicate IDs, inconsistent index counts, or stale selected rows reject reuse. In updater mode only selected source members are checked for pending Karakeep-to-S3 image upgrades.
- **Scheduled refresh operation** (`lib/bookmarks/data-fetch-refresh.server.ts`): compares against PostgreSQL without triggering an external read, then performs the explicit Karakeep refresh through `service.server.ts` and returns the batch-operation summary. Refresh coalescing and locking belong to the bookmark service, not a separate job queue.
- **Runtime split**: only the data updater (`IS_DATA_UPDATER=true`) downloads Karakeep assets and persists them to S3; the web runtime keeps the relative `/api/assets/<id>` proxy URL (never passed to `persistImageToS3`, which rejects app-relative URLs) until the next updater run upgrades it.
- **Asset downloads**: `fetchKarakeepImage()` retries one transient failure across headers and body transfer. Each attempt retains its deadline through body consumption; exhaustion emits one final error line with the underlying cause.

Publisher verification screens are not articles. `isAccessChallenge()` in `lib/opengraph/validation.ts` is shared by parsing, normalization, and enrichment. Normalization marks captures `blocked`, uses an honest saved-link title/description, and clears bogus summary, body, screenshot, and OG data. Hydration rejects prior challenge content but preserves genuinely healthy prior article enrichment. `isBookmarkSourceUnavailable()` in `lib/bookmarks/analysis/extract-context.ts` suppresses cached article-analysis UI only when a blocked bookmark has no retrieved body; healthy archives and analysis version history remain intact.

### Backfill Scripts

All backfill scripts are Node (`#!/usr/bin/env node`) scripts. Scripts that write through a Drizzle mutation run inside `scripts/lib/with-database.node.mjs`, which registers the TypeScript loader and closes the shared connection; the mutation's `assertDatabaseWriteAllowed` is the production write guard. The embedding backfill supports `--dry-run` (with `--max-rows`), `--batch-size`, `--max-rows`, and `--bookmark-ids`; older `postgres`-client scripts keep their own `--dry-run`, `--force`, and `--ids` flags.

```bash
# Source env and run any backfill script
set -a && source .env && set +a

# Derived fields (word_count, reading_time) from scraped_content_text
DEPLOYMENT_ENV=production NODE_ENV=production node scripts/backfill-computed-fields.node.mjs

# OG metadata by fetching bookmark URLs
DEPLOYMENT_ENV=production NODE_ENV=production node scripts/backfill-og-metadata.node.mjs

# Logo data from S3 CDN manifest
DEPLOYMENT_ENV=production NODE_ENV=production node scripts/backfill-logo-data.node.mjs

# Embeddings (Qwen3-Embedding-4B, 2560-d halfvec)
unset NEXT_PUBLIC_SITE_URL  # write guard resolves a localhost site URL as development
DEPLOYMENT_ENV=production NODE_ENV=production node scripts/backfill-bookmark-embeddings.node.mjs --batch-size 4
```

### Tag Alias Canonicalization Ingestion

- `scripts/ingest-bookmark-tag-aliases.node.mjs` asks `muse-glimmer-1.5-self-hosted` to propose equivalent tags using the seed bookmark and its embedding-nearest neighbors. The job does not inherit the model used for interactive bookmark analysis.
- Each run can process one seed bookmark (plus up to 8 similar bookmarks by default), ask the LLM for alias-to-canonical tag mappings, and write results to `bookmarks_tags` + `bookmarks_tags_links`.
- Alias tags are stored in `bookmarks_tags` (`tag_status='alias'`) and mapped to canonical primary tags through `bookmarks_tags_links`.
- Runtime taxonomy reads and the CLI share terminal/cycle-safe SQL in `src/lib/db/bookmark-tag-aliases.mjs`. Existing cycles resolve deterministically by primary status, member count, creation time, then slug; tag identities and bookmark member links are retained.
- The planner rejects proposed cycles and only applies mappings between tags from the supplied context and their established targets. It keeps distinct labels with the same namespace separate and does not change existing aliases or redirect their canonical tags. Preview and ingest use the same planner; writes serialize with refresh through the bookmarks/taxonomy table locks.
- Incremental mode: `node scripts/ingest-bookmark-tag-aliases.node.mjs --limit=1`
- Retrofit mode: `node scripts/ingest-bookmark-tag-aliases.node.mjs --retrofit --limit=1`
- One-bookmark test run: `node scripts/ingest-bookmark-tag-aliases.node.mjs --bookmark-id=<bookmark-id>`
- Dry-run preview: append `--dry-run` to print before/after without writes.
- Scoped repair: `node scripts/ingest-bookmark-tag-aliases.node.mjs --repair-cycles=canonical-slug,...` selects exactly one representative per selected cycle. Repair is read-only by default (and with `--dry-run`); `--apply` requires the production write environment. Repair makes no AI call and changes alias edges/statuses, not tag identities or bookmark member links.

### Scheduler / Cron Pipeline

- `scheduler/data-updater.ts` now accepts:
  - `--bookmark-tags`
  - `--bookmark-tags-retrofit`
- `scheduler/scheduler.ts` schedules:
  - `S3_BOOKMARK_TAGS_CRON` (default `30 */4 * * *`, every 4 hours)
  - `S3_BOOKMARK_TAGS_RETROFIT_CRON` (default `45 3 * * *`, daily at 3:45 AM PT)
- Both tag alias cron jobs trigger bookmark cache revalidation via `/api/revalidate/bookmarks`.

### Runtime Fetch Strategy

- Builds no longer hydrate bookmark JSON locally. Docker images and workstation builds read bookmarks from PostgreSQL in runtime paths.
- `lib/sitemap/bookmark-collectors.ts` reads the bookmark index date for the `/bookmarks` hub. The core sitemap omits detail/tag URLs; indexable ones go to `/bookmarks-sitemap.xml` (see [Bookmark SEO Graduation](bookmark-seo.md)). Per-tag indexes still derive counts and dates from deduplicated canonical members; the global index fallback uses compact content-date rows rather than inventing freshness.
- All bookmark data is served from PostgreSQL at runtime; no local JSON snapshot step is required.
- `lib/bookmarks/content-dates.ts` owns meaningful bookmark freshness: the latest valid `modifiedAt`, `dateCreated`, or `dateBookmarked`. Index rebuilds and canonical tag `lastModified` derive from member content; source-update, fetch, and attempt timestamps are operational, not freshness. Generic parsing/comparison belongs to `lib/utils/date-format.ts`, without compatibility exports from `lib/sitemap/date-utils.ts`.

### Rendering Strategy

- Bookmark detail routes (`app/bookmarks/[slug]/page.tsx`) keep Cache Components enabled and rely on a `<Suspense>` boundary around `RelatedContent` to stream recommendations. `RelatedContent` does **not** call `connection()`; it avoids build-time execution by returning `null` during the production build phase and performs PostgreSQL-backed precomputed lookups (`content_graph_artifacts`) at request time, with an in-process cache fallback to avoid repeated similarity computation. Slug-resolution helper `findBookmarkBySlug` remains cache-tagged for memoization.
- Bookmark tag routes (`app/bookmarks/tags/[...slug]/page.tsx`) can display a “Discover More” related-content section sourced from the first bookmark on the page, with the active tag excluded from recommendations.

### Engagement Tracking & Discovery Feed

The discovery feed ranks bookmarks by blended engagement and recency signals rather than pure chronological order.

**Feed Modes** (`?feed=discover|latest`):

- **Discover** (default): Recency-primary ranking (82% recency + 18% engagement). Client-side SWR fetch with `fallbackData: undefined` triggers a loading skeleton while the API returns engagement-ranked results. Falls back to latest order when discovery scores are unavailable.
- **Latest**: `/bookmarks?feed=latest&page=N` renders the requested chronological slice using server-provided `initialData` via SWR `fallbackData`, with native pagination navigation so the address, history and server selection agree. Pages above 1 self-canonicalize with that query; page 1 canonicalizes to `/bookmarks`. Invalid/out-of-range Latest pages use `notFound()` and noindex metadata.
- **Discover navigation**: Topic deduplication retains full `totalCount` values for “See all” links, and the feed exposes a native Latest link.

**Data Flow**:

```text
Client events → POST /api/engagement → content_engagement table
                                              ↓
                        getDiscoveryRankedBookmarks() joins bookmarks + engagement aggregation
                                              ↓
                        applyCategoryDiversity() prevents 3+ consecutive same-category items
                                              ↓
                        Client SWR receives ranked bookmarks
```

Engagement collection runs only on the canonical production hostname. Development and preview
deployments remain read-only and do not send engagement requests.

**Engagement Events** (validated by Zod schema in `types/schemas/engagement.ts`):

- `impression`: Bookmark enters viewport (IntersectionObserver)
- `click`: User clicks bookmark card
- `dwell`: Time spent on detail page
- `external_click`: User follows external link

**Key Modules**:

- `src/lib/db/schema/content-engagement.ts`: Drizzle schema for `content_engagement` table
- `src/lib/db/schema/bookmark-taxonomy.ts`: Includes `bookmarks_tags` + `bookmarks_tags_links` for primary/alias tag canonicalization
- `src/lib/db/queries/discovery-scores.ts`: `computeDiscoveryScore()`, `getDiscoveryRankedBookmarks()`
- `src/hooks/use-engagement-tracker.ts`: Client-side hook for batching and flushing events
- `src/components/features/bookmarks/impression-tracker.client.tsx`: IntersectionObserver wrapper
- `src/components/features/bookmarks/feed-toggle.client.tsx`: Discover/Latest segmented control
- `src/components/features/bookmarks/hero-row.client.tsx`: Top-3 hero cards in discover mode
- `src/components/features/bookmarks/section-break.client.tsx`: Thematic section dividers

## Key Features

### Pagination System

- **Root Discover Feed**: `/bookmarks` uses auto-scroll loading for topic sections
- **Root Latest Feed**: Query pagination renders the correct server slice and native next/previous/page links without requiring JavaScript
- **Tag Pages**: URL-based pagination remains on `/bookmarks/tags/[tagSlug]/page/[n]`
- **Efficient Loading**: 24 items per page, served from PostgreSQL pagination + RSC cache
- **Dual Modes**: Tag pagination controls or infinite scroll where explicitly enabled
- **Callback controls**: The selected page updates immediately; `isLoading` owns the loading indicator and disabled state. Navigation schedules no cosmetic state-reset timer after unmount.
- **Seeded pages**: Server-provided bookmarks seed SWR without disabling its first-page key, so later pages can load. Only URL pagination synchronizes the current page from the pathname; root callback pagination keeps its selected page.
- **SEO Optimized**: Canonical tag pagination URLs in sitemap generation

### Tag System

- **URL Routes**: `/bookmarks/tags/[tagSlug]`
- **Slug Handling**: Converts between slug and display formats
- **Special Characters**: Handles &, +, and other characters gracefully
- **DB Join Path**: Tag routes are served from `bookmark_tag_links` joins with deterministic sort/order.
- **Index Metadata**: Canonical counts/pages and `lastModified` are computed across alias-resolved members; persisted index state supplies operational/checksum metadata, not canonical member freshness.

### Memory & Cache Management

- **Health Monitoring**: `/api/bookmarks/diagnostics` reports PostgreSQL bookmark/index-state health and slug mapping status.
- **Next.js Cache Tags**: Bookmark lists/tag pages use `cacheTag("bookmarks")` plus slug-specific tags with 15–60 minute lifetimes. Detail routes tag `bookmark-${slug}`. Related content uses its own tags while reading PostgreSQL-backed content-graph artifacts.
- **API Responses**: `/api/bookmarks`, `/api/search/*`, and `/api/related-content*` use `connection()` where request-time execution is required and return `Cache-Control: no-store`, keeping fresh DB-backed reads outside the Cache Components layer.
- **Legacy Map Cache**: Still used for metadata (slug lookups, stats) but never stores full bookmark arrays or buffers.

### Memory Management

- **Tag Caching Controls**:
  - `ENABLE_TAG_CACHING`: Emergency shutoff
  - `MAX_TAGS_TO_CACHE`: Limits to top N tags
- **Buffer Management**: No raw buffers in cache, only metadata

### Performance Optimizations

- **Request Coalescing**: Prevents duplicate API calls
- **Multi-layer Caching**: Memory -> PostgreSQL -> External API
- **Bookmark Detail Cache**: `/bookmarks/[slug]` uses Next.js segment caching with a 2-hour revalidate window and tag-based invalidation tied to `bookmark-${id}` tags, so detail pages are reused across requests without sacrificing freshness
- **Singleton Pattern**: One initialization per process
- **Background Refresh**: Non-blocking with 15-minute cooldown

## Data Structures

### UnifiedBookmark

Core data model with fields for:

- Basic metadata (`id`, `url`, `title`, `description`); `bookmarkUrlSchema` permits HTTP(S) or the canonical URL-less `about:blank` sentinel
- Tags (supports both string[] and object[] formats)
- Timestamps (created, updated, bookmarked)
- Enrichment data (OpenGraph, assets, logos)
- Content from Karakeep (screenshots, metadata)
- Normalized scraped text (`scrapedContentText`) derived from Karakeep HTML content

### Bookmark Slug Storage

Bookmark arrays, list/page/tag indexes, and slug lookups are PostgreSQL-backed. Detail routes resolve a slug with one indexed lookup, then check the same value as a bookmark ID with a second indexed lookup.

Embedded slugs are treated as the source of truth during refreshes; metadata-only updates preserve existing slugs
to avoid URL churn when titles or OpenGraph descriptions change.

`bookmarkDetailSlugSchema` owns detail route segments: URL-unreserved characters are valid; the `.` and `..` segments, path separators, query delimiters, and fragment delimiters are rejected.
`buildBookmarkPath(slug)` encodes the segment for `internalHref`; bookmark `url` remains external.

## Critical Design Decisions

### 1. Title-Based Slug Generation for Content-Sharing Domains

**Problem**: Slug collisions on content-sharing platforms (YouTube, Reddit, etc.) where multiple pieces of content share the same URL structure.

**Solution**: Domain whitelist (`lib/config/content-sharing-domains.ts`) generates title-based slugs via `titleToSlug()` instead of domain+path. E.g. `youtube.com/watch?v=abc123` + "How to Use OpenAI" → `youtube-how-to-use-openai`. Regular domains continue using domain+path slugs. Numeric suffixes (`-2`, `-3`) handle remaining collisions.

### 2. Callback Pattern for Circular Dependencies

**Problem**: Circular dependency between business logic and data access layers

**Solution**: Data access layer accepts refresh callback via `setRefreshBookmarksCallback`

### 3. In-Process Refresh Locking

**Problem**: Race conditions with concurrent refresh operations. **Solution**: `refresh-logic.server.ts` keeps a process-local lock and in-flight promise gate (one app container per environment).

### 4. Refresh Memory Protection

**Problem**: Metadata refresh/enrichment bursts can exhaust memory under load.

**Solution**:

- Memory headroom checks before operations
- Non-blocking refresh with immediate response
- Selective metadata refresh strategy to avoid unnecessary full rewrites

### 5. Client-Server Data Consistency

**Problem**: Client filtering conflicting with server-filtered data

**Solution**:

- Server provides pre-filtered data for tag pages
- Client skips redundant filtering on tag routes
- Pagination hook respects server-provided initial data

### 6. Slug Uniqueness Guarantees

**Strategy**:

```text
1. Primary: Title-based slugs for content-sharing domains (YouTube, Reddit, etc.)
2. Secondary: Domain + path-based slugs for regular domains
3. Fallback: Numeric suffixes when identical slugs detected (-2, -3, etc.)
```

**Deterministic Ordering**:

- Bookmarks sorted by ID before slug generation
- Ensures consistent slug assignment across refreshes
- First bookmark with a given slug gets no suffix
- Subsequent bookmarks with same base slug get -2, -3, etc.

**Edge Cases Handled**:

- Empty titles on content-sharing domains -> Fall back to domain + path
- Identical titles on same platform -> Numeric suffix applied
- Very long titles -> Truncated at 60 characters at word boundary
- Special characters in titles -> Sanitized to URL-safe format

## Security Considerations

1. **XSS Protection**: React's default escaping for OpenGraph data
2. **Asset Proxying**: Bearer token authentication for Karakeep assets
3. **Rate Limiting**: API endpoints protected against abuse
4. **Input Validation**: Tag slugs sanitized and validated

## Monitoring & Operations

- `/api/health` endpoint with system health checks; refresh lock state reported by runtime diagnostics
- `/api/bookmarks/refresh` for manual refresh trigger (secret protected)
- Detailed logging, cache hit/miss metrics, and external API error tracking

## Related Documentation

- See `bookmarks.mmd` for visual architecture diagram
- See `s3-object-storage.md` for storage patterns
- See `opengraph.md` for metadata enrichment

## Data Requirements & Regression Warnings

### Critical: Image Data Requirements by Use Case

**The most common regression in this codebase is missing images in UI components due to `includeImageData: false`**

#### UI Components (MUST include image data)

1.  **RelatedContent Component** (`components/features/related-content/`):
    - Data sources: pgvector cosine ANN search (`findSimilarByEntity`) with batch hydration (`hydrateRelatedContent`) that fetches preview metadata and best image URL from domain tables.
    - Why: Displays bookmark thumbnails in "Discover Similar Content".

2.  **Bookmark Cards/Lists**: Any component rendering bookmark cards with visual previews.

#### Build-Time Operations (can exclude image data)

These operations only need metadata and can safely use `includeImageData: false`:

1.  **Sitemap Generation** (`app/sitemap.ts`): Only needs URLs and slugs.
2.  **Slug Mapping Generation**: Only needs bookmark IDs and titles.
3.  **Search Index Building**: Only needs text content.

**Common regression**: Adding `includeImageData: false` to optimize build memory causes UI components to lose thumbnails. NEVER change `includeImageData` without checking all consumers.

## Deployment & Automatic Data Population

Background population belongs to the scheduler container. The web entrypoint only gates database readiness and starts the Next.js server; `scheduler/entrypoint.sh` runs the canonical `node --run update-data` bootstrap, revalidates affected web caches, and starts cron scheduling only after both succeed.

### Manual Ops

```bash
# Force data update
pnpm run update-data -- --bookmarks --force

# Check status
curl http://localhost:3000/api/bookmarks/diagnostics
```
