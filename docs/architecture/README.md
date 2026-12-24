# Project Architecture Entrypoint

`architecture/batch-processing.md` owns bookmark fetch deadlines, tag-child terminal diagnostics,
embedding cooldown deferral and the distinction between retained-data degradation and fresh success.

The root provider arrangement, with Clerk beside the page rather than around it, lives in
`architecture/state-management.md`; the live search and chat check lives in `ops/observability.md`.

Card image slot sizing belongs to the book and bookmark topic grids; the shared image helper
forwards their optional `sizes` without changing hero/feed defaults (see `image-handling.md`).

Cloudflare Accept-variant and degraded-OG caching contracts live in `ops/deployment.md`;
front-end SEO parity decisions and indexing/heading boundaries live in `features/seo.md`.

[Bookmark SEO Graduation](../features/bookmark-seo.md) complements
[SEO architecture](../features/seo.md) with stored-analysis, annotation, and canonical
topic-hub indexability gates, renamed-bookmark redirects, the segmented bookmark sitemap, and dual-sitemap submission.

Bookmark feed cache selection is governed by `features/bookmarks.md`; durable historical rows
are retained independently. `ops/deployment.md` owns hashed chunk/media retention, and
`architecture/ai-services.md` owns stable analysis warning/terminal execution correlation.

Image deployment, web graceful shutdown (`scripts/web-shutdown.mjs`), and scheduler dependency configuration live in `docs/ops/deployment.md`;
`__tests__/scripts/dokploy-deploy-image.test.ts` exercises the actual shell/API boundary so
runtime-reference changes cannot silently reuse an earlier failed deployment and non-API replies cannot start a deployment.

This document serves as the master index for all architectural documentation in the repository. It provides a high-level overview of each defined "functionality," its core objective, and direct links to its detailed documentation and visual diagrams.

**Start here** to understand the structure and responsibilities of different parts of the application.

[Testing configuration](../standards/testing.md#blog-render-gate) owns how Next route types are generated during verification without checkout dotenv files.
The [scheduler smoke](../standards/testing.md#live-integration-tests-opt-in) checks the updater against disposable PostgreSQL and S3 storage without using deployment credentials.

## CRITICAL: TypeScript, Next.js & React Guidance

This project enforces **100% strict TypeScript type safety** and adherence to modern Next.js and React best practices. All code must pass `pnpm run validate` before any commit. This is non-negotiable.

**Framework guardrails live in [`nextjs-framework.md`](../standards/nextjs-framework.md).** Read it before changing anything tied to Next.js 16, React 19, or Vitest 4.

For a comprehensive guide on how to diagnose and fix type errors, and for crucial framework guidance, see the master playbook:

**[Architecting for 100% Type Safety: A Guide for Developers & LLMs](../standards/coding-standards.md)**

This guide is the **single source of truth** for code quality and covers:

- Foundational TypeScript & ESLint rules.
- Runtime validation with Zod.
- **The Next.js & React Frontend Playbook**: Top 10 common infrastructure issues and their solutions.
- **Tool-Assisted Debugging**: How to use MCP tools like Context7 and web search to resolve issues.
- A visual map of the entire validation and development pipeline.

### Zod Schema Organization

**All Zod schemas MUST be placed in `/src/types/schemas/` directory**. This is enforced by ESLint rules. The pattern ensures:

- Centralized validation logic
- Consistent type generation
- Easy discovery and reuse
- Clear separation of concerns

Example schemas:

- `/src/types/schemas/url.ts` - URL validation with SSRF protection
- `/src/types/schemas/education.ts` - Education data validation
- `/src/types/schemas/experience.ts` - Experience data validation
- `/src/types/schemas/blog-frontmatter.ts` - Zod single owner of MDX frontmatter and canonical blog slugs; runtime MDX and Node seed ingestion parse through it
- `/src/types/schemas/related-content.ts` - Related content debug param validation
- `/src/types/schemas/og-image.ts` - OG image entity types and per-entity param validation

---

## Verification Notes

- Request-time API freshness is owned jointly by `connection()` and explicit no-store response
  headers; `unstable_noStore()` is not the route-level contract under Cache Components.
- Blog runtime content comes from `data/blog/posts/*.mdx`, with frontmatter, slug syntax, and
  ingestion inputs owned by `src/types/schemas/blog-frontmatter.ts`.
- Draft visibility and the sitemap/IndexNow article's example scope are documented in
  [`features/blog.md`](../features/blog.md#notes); draft status does not restrict direct URLs.
- `config/blog-render-canaries.ts` owns the two blog article render canaries. The
  Chromium E2E test and production smoke helper import that one catalog; `pnpm run verify`
  is the local browser-free gate and GitHub CI owns `pnpm run verify:browser`.
- Production blog smoke validates server HTML, then focused production-browser dogfood
  verifies client rendering and declared article interactions; see `docs/ops/verification.md`.
- Bookmark refresh pipelines preserve embedded slugs during metadata-only updates to avoid URL churn (see `bookmarks.md`).
- Scheduled bookmark refresh summaries are owned by `src/lib/bookmarks/data-fetch-refresh.server.ts`; the batch manager orchestrates that operation through the bookmark service's refresh locking, without a separate job queue.
- Search indexes load from PostgreSQL `search_index_artifacts` and hydrate with build-time MiniSearch options for consistent scoring (see `search.md`).
- Image streaming fallbacks re-fetch before buffering to respect single-use Response bodies (see `image-handling.md`).
- `/api/logo` and `/api/logo/invert` share bounded first-party byte delivery in `lib/image-handling/logo-response.server.ts`; optimizer errors are never given immutable proxy caching.
- ABS refresh/index callers distinguish upstream failure from an authoritative empty library and preserve prior persisted data on failure (see `features/books.md`).
- AI analysis request schemas, initial/repair prompts, and server checks share character budgets from `src/types/schemas/ai-analysis-common.ts`.
- Asset tee consumers report timeout/size errors without awaiting sibling cancellation; both failed branches cancel upstream (see `image-handling.md`).
- Twitter image roots, formats, normalized upstream paths, and storage categories share one policy owner in `src/lib/image-handling/twitter-image-policy.ts`, covered by `__tests__/app/api/twitter-image/route.test.ts`.
- ESLint project-specific rules live under `config/eslint/rules/` and are wired from `config/eslint.config.ts`.
- Oxlint JS plugins live under `config/oxlint/js-plugins/` and are wired from the root `.oxlintrc.json` (experimental; not supported in the language server/editor integrations).
- The canonical S3 retry scope and durability contract is [`s3-storage.md`](s3-storage.md); CDN usage remains explicit at call sites.
- Runtime JSON persistence is PostgreSQL-backed across all environments via domain tables (`github_activity_store`, `content_graph_artifacts`, `search_index_artifacts`, `books_latest`/`books_snapshots`, etc.); the legacy `lib/s3/json.ts` layer has been removed.
- Bookmark runtime reads and bookmark/index/tag writes are PostgreSQL-only; S3 is reserved for binary assets (see `bookmarks.md`).
- Karakeep asset downloads retry the complete bounded transfer through the existing HTTP and retry owners (see `features/bookmarks.md`).
- Callback pagination uses the caller's loading state and leaves no navigation timer after unmount (see `features/bookmarks.md`).
- Seeded bookmark pagination retains SWR page keys; pathname synchronization belongs only to URL pagination (see `features/bookmarks.md`).
- PostgreSQL bookmark runtime modules live under `src/lib/db/` and now manage `bookmarks`, `bookmark_tag_links`, `bookmarks_tags`, `bookmarks_tags_links`, `bookmark_index_state`, and `bookmark_tag_index_state` through Drizzle query/mutation modules.
- Books use a PostgreSQL-first architecture: `lib/books/generate.ts` consolidates ABS data + manual enrichments + AI summaries into versioned `books_snapshots` rows with `books_latest` pointer updates; runtime reads come from DB-backed books queries, never calling ABS directly at request time. The scheduler container first runs `node --run update-data` to bootstrap its canonical default dataset and revalidates affected web caches before cron; the recurring `--books` job runs daily at 6 AM PT with cache invalidation through `/api/revalidate/books`.
- GitHub contribution totals use disjoint GraphQL calendars across every contribution year; repository-weekly LOC/commit breakdowns are independent. LOC discovery includes historical years, detects restricted/truncated inventories, and refuses GitHub's unsupported large-repository zero LOC. Calendar failures preserve the published snapshot; incomplete LOC does not block verified counts (see `features/github-activity.md`).
- Scheduled GitHub refreshes enter through `src/lib/server/github-activity-refresh.ts`, which returns a successful no-op outside the production write environment and preserves Sentry reporting for unexpected production failures.
- OpenGraph data access delegates Next.js cache and refresh workflows to focused modules (`opengraph-next-cache.ts`, `opengraph-refresh.ts`) with shared cache guards (`opengraph-cache-context.ts`) (see `features/opengraph.md`).
- Dynamic OG image generation uses a unified `/api/og/[entity]` route with per-entity layout renderers in `lib/og-image/layouts/`, SSRF-protected image fetching, and shared design tokens. All page `generateMetadata()` functions use `buildOgImageUrl()` from `lib/og-image/build-og-url.ts` (see `features/opengraph.md`).
- Route protections: `src/proxy.ts` applies sitewide rate limiting for matched traffic and
  directly returns same-origin `/stats/**` assets with final browser/CDN no-store headers, covered by `__tests__/lib/middleware/proxy-analytics.test.ts`.
- `/api/health` returns only a lightweight public status/timestamp payload; raw system telemetry is available only through bearer-authenticated `/api/health/metrics`, with no `/status` page.
- Test-only mock modules live under `__tests__/__mocks__/` and are enforced via linting (see `standards/testing.md`).
- Terminal AI chat queues are handled by `src/components/ui/terminal/use-ai-chat-queue.client.tsx` to serialize requests and cap client-side pending messages (see `features/terminal.md`).
- Opt-in image manifest warm-up reads PostgreSQL directly at startup; unwarmed logo lookups use the tagged logo cache when enabled, falling back to direct PostgreSQL loading on cache failure (see `image-handling.md`).
- AI chat gateway contracts are SSE-only end-to-end (`/api/ai/chat/[feature]` plus `aiChat()` browser client), with shared feature identifiers, native reasoning-delta forwarding, and marker-based Harmony channel-control sanitation centralized in `ai-shared-services` (see `architecture/ai-services.md`). Work and education questions are answered from complete lists (`profile-lists.ts`) rather than word matches.
- Endpoint-compatible embeddings (Qwen3-Embedding-4B, 2560-d `halfvec`) are stored in the unified `embeddings` table (primary key: domain + entity_id) with one HNSW cosine index. Terminal upstream batch failures are checkpointed in `embedding_failures` until their retry time, so bookmark persistence continues. Dedicated data-updater cycles process one canonical batch and drain due checkpoints across later cycles instead of blocking scheduler health on the full backlog. Backfill via `node scripts/backfill-bookmark-embeddings.node.mjs` (with `NEXT_PUBLIC_SITE_URL` unset) and `node scripts/backfill-domain-embeddings.node.mjs`. All database scripts MUST run under Node.js per `AGENTS.md [RT1]`.
- Hybrid search (FTS + trigram + pgvector) is wired for both **bookmarks** and **thoughts** via `src/lib/db/queries/hybrid-search.ts`; the `/api/search/bookmarks` route uses hybrid scoring in production with FTS fallback; thoughts search (`src/lib/search/searchers/thoughts-search.ts`) always uses hybrid. Every domain returns reciprocal-rank scores (see `docs/features/search.md`), so the site-wide route sorts them on one scale; experience and education use MiniSearch.
- Related content uses pgvector cosine ANN exclusively: `findSimilarByEmbedding()` (HNSW single-query) → `rankEmbeddingCandidates()` (0.70 cosine + 0.10 recency + 0.10 diversity + 0.10 quality) → `hydrateRelatedContent()` (batch domain hydration from 6 domain tables). The legacy heuristic engine (`content-similarity/`) has been removed.
- AI analysis latest/history reads and writes are PostgreSQL-backed through `ai_analysis_latest` and `ai_analysis_versions`; S3 is not part of the runtime analysis cache path. Present analysis rows use a non-expiring Next.js cache profile, missing rows are cached briefly, and successful writes immediately expire the analysis tags.
- Bookmarks support Discover/Latest feeds. Discover preserves full topic counts for “See all” links and links to Latest; `/bookmarks?feed=latest&page=N` serves the requested slice with native pagination anchors (see `features/bookmarks.md`).
- Bookmark refresh now requests Karakeep `includeContent=true`, normalizes crawled HTML to plain text, stores it in `bookmarks.scraped_content_text`, and uses that field in embedding payloads before any legacy HTML fallback.
- Bookmark normalization computes `word_count` and `reading_time` from `scraped_content_text` during each ingestion cycle; standalone Node backfill scripts populate these and other derived columns (`og_title`, `og_image`, `logo_data`) for existing records (see `bookmarks.md`).
- Bookmark tag reads share terminal/cycle-safe alias SQL in `src/lib/db/bookmark-tag-aliases.mjs`. The ingestion CLI validates proposed graphs under serialized writer locks; scoped cycle repair is read-only by default and retains tag identities/member links (see `features/bookmarks.md`).
- Barrel export files were removed from features/UI/SEO/types/lib surfaces; callers now import concrete modules directly.
- AI upstream pipeline tests are split by responsibility (streaming, tools, analysis validation) and share a dedicated harness module for DRY fixture/mocking (`__tests__/api/ai/upstream-pipeline-test-harness.ts`).
- OpenAI-compatible request policy is per call: interactive streams use one 180-second attempt while cached client identity remains independent of timeout and retry behavior (see `architecture/ai-services.md`).
- RAG inventory catalogs for terminal chat are assembled server-side from repo data and dynamic sources with explicit token-bound truncation (`src/lib/ai/rag/inventory-*.ts`).
- Sitemap generation uses domain collectors under `src/lib/sitemap/` and the thin cached `src/app/sitemap.ts` orchestrator. The core sitemap omits bookmark detail, tag and book detail URLs; graduated bookmarks and tags use `/bookmarks-sitemap.xml`. The bookmark hub uses meaningful index dates. Content freshness belongs to `src/lib/bookmarks/content-dates.ts`, generic date helpers to `src/lib/utils/date-format.ts`. `src/app/llms.txt/route.ts` serves `/llms.txt`, the plain-text index of canonical pages for LLM crawlers; IndexNow re-announces only URLs whose `lastModified` changed since the ledger in `scheduler/lib/indexnow-submit.ts` recorded them (see `features/seo.md`).
- Project detail text/links remain server-owned; optional analysis streams under its own Suspense boundary and parallax is an image-only client leaf. Contact windows/cards render their normal initial HTML without effect-mount gates (see `standards/nextjs-framework.md`).
- SEO graphs use actual collection members or omit the member list, never breadcrumb substitutes or fabricated profile statistics. Book aliases redirect to generated canonical slugs; unknown/draft-only blog tags use not-found/noindex metadata (see `features/seo.md`).
- Publisher challenges are detected by `src/lib/opengraph/validation.ts`; normalization clears failed-capture enrichment while hydration preserves genuinely healthy archives. Blocked bookmarks without retrieved bodies do not display cached article analysis (see `features/bookmarks.md`).
- Bounded subrequest throttle policy: `document`, `rsc`, `prefetch`, and `image` classes share the `page` profile, while `api` requests use API-specific profiles (`src/lib/utils/request-utils.ts`, `src/lib/middleware/sitewide-rate-limit.ts`).
- Deterministic throttle/load-shed contracts: document requests return HTML `429/503`; API and framework subrequests return standardized JSON `RATE_LIMITED|SERVICE_UNAVAILABLE` payloads with `Retry-After` + `Cache-Control: no-store` (`src/lib/utils/api-utils.ts`, `src/types/schemas/api.ts`).
- Worker request path: Workers Caching, then `src/lib/worker-placement.mjs` (home origin first, Worker beside it when home is slow), then `src/lib/worker-edge-cache.mjs`, which marks every response `no-store` unless a rule names its path. Module state on Workers holds finished values only; a request never awaits a promise another request started (see `ops/deployment.md`).
- Copied-HTML screenshot support on Cloudflare Workers: `public/_headers` configures edge static-asset CORS (`Access-Control-Allow-Origin: *` on `/_next/static/media/*` and `/fonts/*`) and cache TTLs because Workers Static Assets bypass `next.config.ts` `headers()`, while `src/lib/seo/copied-html-snapshot.ts` injects a non-HTTP(S)-only `<base>` + inert chunk-queue bootstrap in `src/app/layout.tsx` so `about:blank` renderers keep server HTML without tripping client router `new URL(..., "about:blank")` errors.

## Core Architectural Patterns

### Isomorphic URL Resolution (`lib/utils/get-base-url.ts`)

To ensure API calls work seamlessly on both the client and the server, the application uses a `getBaseUrl()` utility.

- **On the Client**: Returns an empty string (`''`), allowing `fetch` to use relative paths (e.g., `/api/bookmarks`), standard browser behavior.
- **On the Server**: Returns absolute URL (e.g., `https://williamcallahan.com`), necessary for server-side fetches. Reads from `NEXT_PUBLIC_SITE_URL`.

### Server/Client Boundary Management

Runtime guards enforce proper code execution contexts in Next.js (`lib/utils/runtime-guards.ts`):

- `assertServerOnly()`: Ensures code only runs on the server
- `assertClientOnly()`: Ensures code only runs in the browser
- `useIsClient()`: Hook to check if code is running on the client
- `safeClientOnly()`: Wrapper for browser-specific API calls

### Provider Localization

TerminalProvider is localized to the terminal subtree in `app/layout.tsx` for resilience. See "Provider Location & Resilience" in [terminal.md](../features/terminal.md).

## Functionality Map

| Functionality                  | Core Objective                                                                                                                                             | Documentation                                           | Diagram                                      |
| :----------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------ | :------------------------------------------- |
| `accessibility`                | Provide reusable components and utilities to enhance accessibility and ensure WCAG compliance.                                                             | [accessibility.md](../features/accessibility.md)        | [Diagram](../features/accessibility.mmd)     |
| `ai-shared-services`           | OpenAI SDK-backed AI gateway (`chat.completions` + `responses`) with tool calling, and per-feature upstream configuration.                                 | [ai-services.md](ai-services.md)                        |                                              |
| `next-js-16-usage`             | Governs Next.js 16, React 19, Vitest 4, and release-versioned static asset URLs.                                                                           | [nextjs-framework.md](../standards/nextjs-framework.md) |                                              |
| `analytics`                    | Load Simple Analytics and Clicky asynchronously, plus Plausible when configured.                                                                           | [analytics.md](../features/analytics.md)                |                                              |
| `app-layout`                   | Provide the root layout wrapper with global styles, providers, and a consistent UI structure for all pages.                                                | [app-layout.md](app-layout.md)                          | [Diagram](app-layout.mmd)                    |
| `batch-fetch-update`           | Outline the automated background refresh schedule and batch processing architecture for production data.                                                   | [batch-processing.md](batch-processing.md)              |                                              |
| `blog`                         | Encompass blog display, interaction, data handling, and the shared browser/production render canary gate.                                                  | [blog.md](../features/blog.md)                          | [Diagram](../features/blog.mmd)              |
| `blog-article`                 | Provide all necessary components to render a single blog post page, including content, metadata, and interactive UI elements.                              | [blog-article.md](../features/blog-article.md)          | [Diagram](../features/blog-article.mmd)      |
| `bookmarks`                    | Act as the primary orchestration layer for fetching, processing, enriching, and storing bookmark data from external APIs.                                  | [bookmarks.md](../features/bookmarks.md)                | [Diagram](../features/bookmarks.mmd)         |
| `caching`                      | Own multi-tier caching, targeted invalidation, release-scoped CDN keys, and negative static-asset cache prevention.                                        | [caching.md](caching.md)                                | [Diagram](caching.mmd)                       |
| `code-block`                   | Provide interactive code display and window controls; the MDX wrapper owns SVG transform processing.                                                       | [code-blocks.md](../features/code-blocks.md)            |                                              |
| `config`                       | Provide centralized configuration management for environment variables, build tools, linting, formatting, and framework settings.                          | [coding-standards.md](../standards/coding-standards.md) | [Diagram](config.mmd)                        |
| `css`                          | Map the CSS architecture and styling system, which uses Tailwind CSS, custom component styles, and Prism.js for syntax highlighting.                       | [styling.md](../standards/styling.md)                   | [Diagram](../standards/styling.mmd)          |
| `data-access`                  | Outline the data access layer, detailing how data retrieval and storage operations are managed.                                                            | [data-access.md](data-access.md)                        |                                              |
| `education`                    | Display a comprehensive list of university degrees, recent courses, and professional certifications using a server-centric rendering approach.             | [education.md](../features/education.md)                | [Diagram](../features/education.mmd)         |
| `experience`                   | Showcase professional work history and a categorized list of skills, pre-rendered on the server for performance.                                           | [experience.md](../features/experience.md)              | [Diagram](../features/experience.mmd)        |
| `github-activity`              | Act as the high-level orchestration layer for fetching, processing, and storing comprehensive GitHub activity data.                                        | [github-activity.md](../features/github-activity.md)    | [Diagram](../features/github-activity.mmd)   |
| `home`                         | Comprise the components responsible for rendering the main landing page (`/`).                                                                             | [home.md](../features/home.md)                          |                                              |
| `hooks`                        | Provide essential React utilities for UI interactions, state management, and browser API integration with SSR safety.                                      | [react-hooks.md](react-hooks.md)                        | [Diagram](react-hooks.mmd)                   |
| `image-handling`               | Provide a robust, centralized system for fetching, processing, and serving images with memory-safe operations.                                             | [image-handling.md](image-handling.md)                  | [Diagram](image-handling.mmd)                |
| `instrumentation-monitoring`   | Track asynchronous operation status and diagnose memory growth in deployed development.                                                                    | [monitoring.md](../ops/monitoring.md)                   | [Diagram](../ops/monitoring.mmd)             |
| `interactive-containers`       | Comprise UI components that act as interactive wrappers for other content, managing visibility and layout (e.g., dropdowns).                               | [interactive-ui.md](../features/interactive-ui.md)      |                                              |
| `investments`                  | Keep portfolio text and values native; partition optional logo markup into leaf Suspense boundaries.                                                       | [investments.md](../features/investments.md)            | [Diagram](../features/investments.mmd)       |
| `json-handling`                | Show how external JSON payloads are validated, persisted to PostgreSQL, cached, and projected to consumers.                                                |                                                         | [Diagram](json-data.mmd)                     |
| `linting-formatting`           | **[CRITICAL]** The master guide for code quality, formatting, and **100% strict TypeScript type safety**.                                                  | [coding-standards.md](../standards/coding-standards.md) | [Diagram](../standards/coding-standards.mmd) |
| `log-error-debug-handling`     | Provide comprehensive logging, error handling, debugging, network resilience, and monitoring capabilities.                                                 | [observability.md](../ops/observability.md)             | [Diagram](../ops/observability.mmd)          |
| `macos-gui`                    | Encompass components that emulate the macOS graphical user interface style.                                                                                | [macos-gui.md](../features/macos-gui.md)                | [Diagram](../features/macos-gui.mmd)         |
| `navigation`                   | Encompass components and utilities that manage user navigation, including responsive menus and anchor scrolling.                                           | [navigation.md](../features/navigation.md)              |                                              |
| `opengraph`                    | Provide resilient OpenGraph metadata extraction and image processing for any URL, with comprehensive fallbacks and caching.                                | [opengraph.md](../features/opengraph.md)                | [Diagram](../features/opengraph.mmd)         |
| `overview`                     | Provide a high-level architectural overview of the repository, focusing on core application structure and patterns.                                        | [system-overview.md](system-overview.md)                | [Diagram](system-overview.mmd)               |
| `projects`                     | Display SSR project cards through the window's imported list, with client-side tag filtering.                                                              | [projects.md](../features/projects.md)                  | [Diagram](../features/projects.mmd)          |
| `rate-limit-and-sanitize`      | Encompass utilities for API rate limiting, input/output sanitization, and Cloudflare origin guards for sensitive endpoints.                                | [security-rate-limiting.md](security-rate-limiting.md)  | [Diagram](security-rate-limiting.mmd)        |
| `react-server-client`          | Provide comprehensive guidance for React 19 Server Components, Next.js 16 server/client boundaries, streaming patterns, and environment variable security. | [react-patterns.md](../standards/react-patterns.md)     |                                              |
| `s3-object-storage`            | Provide centralized, S3-compatible object storage with layered abstraction and CDN optimization.                                                           | [s3-storage.md](s3-storage.md)                          | [Diagram](s3-storage.mmd)                    |
| `search`                       | Provide site-wide and section-specific search capabilities with fuzzy matching, caching, and security features.                                            | [search.md](../features/search.md)                      | [Diagram](../features/search.mmd)            |
| `seo`                          | Metadata generation and schema validation, JSON-LD, sitemaps, and the universal OpenGraph image API.                                                       | [seo.md](../features/seo.md)                            | [Diagram](../features/seo.mmd)               |
| `social-links`                 | Outline the architecture of the Social Contact feature, which displays social media profiles and links.                                                    | [social-links.md](../features/social-links.md)          |                                              |
| `state-theme-window-providers` | Provide centralized provider composition for application-wide state, including theme, terminal, and window management.                                     | [state-management.md](state-management.md)              | [Diagram](state-management.mmd)              |
| `string-manipulation`          | Contain generic utilities for formatting and converting strings (e.g., `kebabCase`).                                                                       | [utils.md](utils.md)                                    |                                              |
| `terminal`                     | Encompass components and utilities that manage the display, interaction, and state of the application's terminal interface.                                | [terminal.md](../features/terminal.md)                  | [Diagram](../features/terminal.mmd)          |
| `testing-config`               | Configure Vitest checkout and environment isolation, opt-in live smoke checks, and version-matched Playwright CI.                                          | [testing.md](../standards/testing.md)                   | [Diagram](../standards/testing.mmd)          |

### Provider Localization Note

- TerminalProvider is localized to the terminal subtree in `app/layout.tsx` for resilience. See "Provider Location & Resilience" in [terminal.md](../features/terminal.md) for details and guarantees.
- `/src/types/schemas/ai-feature.ts` - AI feature identifiers shared by request validation, logging, and gateway workload attribution

# Collection loading boundaries

Book and bookmark index shells own grid-level Suspense; detail/tag `loading.tsx` files do not
wrap the collection heading. See [SEO architecture](../features/seo.md#crawler-visible-index-shells).

Person graphs express founder facts through JSON-LD `@reverse.founder`, retaining the direction
Organization → founder → Person; the factual organization list also feeds `/llms.txt`.

Thoughts metadata/content share a cached snapshot. Bookmark details enrich one canonical WebPage,
and legacy ID redirects use the fresh slug map without relying on independently cached feed data.
