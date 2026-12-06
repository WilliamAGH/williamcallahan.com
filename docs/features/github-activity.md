<!-- markdownlint-disable MD029 -->

# GitHub Activity Architecture

**Functionality:** `github-activity`

## Core Objective

To act as the high-level orchestration layer for fetching, processing, and storing comprehensive GitHub activity data. This system coordinates with underlying services to gather data from multiple GitHub API sources, process it into meaningful statistics, and persist it for fast retrieval.

## Architecture Diagram

See `github-activity.mmd` for a visual diagram illustrating how this feature orchestrates other core functionalities.

## Orchestration Flow

The GitHub Activity system coordinates several modules to produce its final output. **Like bookmarks (our other highest-traffic feature), GitHub activity is PostgreSQL-first for runtime JSON payloads plus Next.js Cache Components**—we do not hit the GitHub APIs from React components or public API routes.

1. **Data Fetching & Processing (`json-handling`)**:
   - A scheduler or authorized refresh endpoint kicks off `json-handling` to gather data from GitHub’s GraphQL API and REST API.
   - The module aggregates raw data into a structured JSON payload (trailing year + all time).
   - The resulting JSON is persisted to PostgreSQL (`github_activity_store`) before cache invalidation.

2. **Persistence (`data-access` + `db`)**:
   - Runtime GitHub documents (`activity`, `summary`, `aggregated-weekly`, `repo-weekly-stats`, and `csv-checksum`) are upserted in PostgreSQL.
   - Repository-weekly repair reads PostgreSQL records, serializes them only while checking or normalizing data, and writes repaired records and checksums back to PostgreSQL.

3. **Caching (`caching`)**:
   - To ensure performance, server read paths use Next.js Cache Components with `cacheTag("github-activity")`.
   - This allows the application to serve complex GitHub statistics rapidly without re-fetching upstream APIs on every request.

This orchestration model allows the GitHub Activity feature to focus on its specific domain—presenting GitHub statistics—while delegating the complex, reusable tasks of data fetching, processing, and storage to the appropriate core services.

## Data Flow & Caching

The system uses a durable-source plus tagged-cache hierarchy:

```text
GitHub APIs -> Refresh jobs / authorized POST -> PostgreSQL github_activity_store -> Next.js Cache Components -> UI
                                                                                   |
                                                    API routes (request-time execution + no-store response headers)
```

| Layer                                | Purpose                                                                                  |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| PostgreSQL (`github_activity_store`) | Source of truth for activity, summary, aggregate, repository-weekly, and checksum rows   |
| Next.js Cache Components             | `cacheTag("github-activity")` with ~30 min lifetime for pages/cards                      |
| API (`GET /api/github-activity`)     | Uses `connection()` plus no-store headers and reads PostgreSQL-backed activity documents |

## API & Data Source Strategy

A hybrid approach is used to gather comprehensive data:

- **GraphQL API**: Contribution totals come exclusively from GitHub's contribution calendar, including the private contribution counts GitHub makes visible to the configured token. The trailing calendar contains 365 UTC dates including today. `contributionYears` discovers history; disjoint calendar-year queries cover every earlier date, including leap years and the partial year ending immediately before the trailing calendar. Lifetime is the sum of these same-metric periods, not a repository commit estimate. Contributions include commits, issues, pull requests and reviews; they are not raw commits across all branches.
- **REST API**: Used for granular, repository-specific data like contributor stats and language breakdowns.
- **Repository-weekly repair**: Normalizes an in-memory CSV serialization of PostgreSQL repository-weekly records, compares its PostgreSQL checksum, and persists the repaired record. When no record exists, it fetches GitHub contributor data and creates the PostgreSQL record.

Repository discovery follows every recent GraphQL cursor page and supplements it with commit-contribution repositories from every contribution year. Canonical repository IDs deduplicate years and renames. Historical windows returning 100 repositories with a larger reported total split into disjoint UTC-day windows; discovery stops after 64 historical requests. Restricted contributions, unresolved count mismatches, failed windows, and budget exhaustion mark LOC incomplete rather than certifying a partial inventory. Coverage is relative to history GitHub exposes to the token, not inaccessible or deleted projects. The inventory supports LOC statistics, never lifetime contribution counts. `allPriorYearCommits`/public `priorYearCommits` remains a limited repository-weekly commit breakdown, not the historical contribution total; weeks can straddle the calendar boundary. The UI's earlier-contribution subtotal is lifetime minus trailing contributions, displayed only for `contributionCountSource = "github-calendar"` records. Legacy records are replaced by the next successful refresh, with no schema migration.

A missing/failed current calendar, year inventory, or historical calendar aborts publication rather than recording a zero. An empty repository list does not erase historical calendar activity. Fully fetched calendar counts carry `contributionCountSource = "github-calendar"` and can publish even when independent LOC collection is incomplete; `dataComplete` continues to describe repository-stat completeness, which the UI discloses. Anonymous (`author: null`) contributor entries are skipped without discarding other contributors. Failed repository batches mark LOC statistics incomplete. Repository identifiers remain excluded from public responses.

When repository statistics or the subsequent weekly-aggregate reads are incomplete, publication retains the previous coherent LOC snapshot (activity fields, summary/category metrics, and weekly aggregate) under the same transaction lock while updating calendar counts. These retained LOC figures remain explicitly incomplete until a complete repository refresh replaces them. This avoids erasing good statistics when a renamed repository has no cache under its new name and GitHub's stats endpoint is pending.

GitHub returns zero additions/deletions for repositories with at least 10,000 commits. When the requested contributor has commits but exclusively zero LOC, the shared contributor fetch checks the unfiltered default-branch history count. A count at or above the limit, or inaccessible history, leaves LOC unavailable and preserves cached data; it is not an authoritative zero. Genuine zero LOC below the limit remains valid. Scheduled processing, missing-record repair, and `scripts/force-refresh-repo-stats.ts` all use this boundary. Existing corrupt zeros cannot reconstruct lost LOC; preserved figures remain disclosed as incomplete.

## Storage Model

Canonical runtime records live in PostgreSQL table `github_activity_store`:

- `data_type = "activity", qualifier = "global"`: combined trailing-year and all-time payload.
- `data_type = "summary", qualifier = "global"`: all-time summary-card payload.
- `data_type = "aggregated-weekly", qualifier = "global"`: aggregated weekly chart payload.
- `data_type = "repo-weekly-stats", qualifier = "owner/repo"`: per-repo weekly cache payload (includes `pushedAt` and `etag` when available).
- `data_type = "csv-checksum", qualifier = "owner/repo"`: checksum used to skip unchanged repository-weekly repair work.
- `data_type = "prior-year-contributions", qualifier = "<username>"`: immutable completed UTC prior-year contribution calendar totals.
- `data_type = "historical-repo-inventory", qualifier = "<username>"`: weekly cache of completed historical year commit-repository inventories.
- `data_type = "rate-limit-cooldown", qualifier = "global"`: active upstream GitHub rate-limit reset window persisted across runs and restarts.

No active GitHub runtime or repair path falls back to S3. If historical GitHub CSV artifacts are retained, they are legacy migration or archival material only.

A confirmed empty current repository set **and zero current/historical calendar contributions** is intentionally persisted as complete zero activity and an empty weekly aggregate. This requires the canonical explicit replacement intent; nonzero or incomplete payloads are rejected. Each accepted refresh commits its activity, all-time summary, and weekly aggregate in one database transaction, so a calendar failure, refusal, or persistence failure leaves all three prior records intact.

## Scheduled Data Refresh

A cron job automatically refreshes the data from GitHub's APIs to ensure it remains up-to-date.

- **Schedule**: Daily at midnight Pacific Time (`0 7 * * *` in UTC).
- **Mechanism**: A `scheduler.ts` script uses `node-cron` to trigger the `data-updater.ts` script. A lock is acquired to prevent multiple concurrent refresh operations.

The refresh has one **10-minute total collection budget**, including CSV repair, repository discovery,
contribution history, REST statistics, permit waits, and retries. This is over twice the observed
266-second successful refresh and below the scheduler's 15-minute startup allowance; it is not the
old 300-second per-repository monitor. Scheduler preserved-data retries share the same budget;
direct refresh calls create their own. Expiry aborts active GitHub requests and retry timers, drains
the active repository batch, and prevents another page, year, repository batch, or publication.
Publication checks cancellation inside its existing transaction, including after the insert so
an expired transaction rolls back. Database commands/commit are not HTTP-abortable and must finish
under the database's own limits; this is not a hard wall-clock bound on an unavailable database.
With validated retained activity, collection expiry returns a typed degraded `refresh-deadline`
outcome without advancing freshness or invalidating caches. A missing/invalid retained record or
configuration/schema/persistence failure remains a failure. Per-request upstream timeout is a
separate `upstream-timeout` reason, not a label applied to total-budget cancellation.

## API Endpoints

- `GET /api/github-activity`: Retrieves the currently cached GitHub activity data. The public response includes the contribution calendar and aggregate totals; repository identifiers and per-repository metrics remain private.
- `POST /api/github-activity/refresh`: Runs a protected refresh only in the production write environment. Read-only deployments return an explicit successful no-write result. When a production refresh preserves existing healthy data, it returns an expected, retryable HTTP 503 instead of reporting a server fault.
- `POST /api/github-activity/refresh-production`: Requires a Clerk user in a non-production environment, relays the production refresh with `GITHUB_REFRESH_SECRET` in the `x-refresh-secret` header, and forwards non-OK responses.

## Key Files & Responsibilities

### Core Data Layer

- **`src/lib/data-access/github.ts`**
  - Fetches from GitHub APIs (GraphQL + REST)
  - Manages durable persistence and caching orchestration
  - Orchestrates per-repo processing, commit totals, and summary writes
- **`src/lib/data-access/github-storage.ts`**
  - PostgreSQL-first activity persistence interface (`read*Record`/`write*Record`)
  - Delegates runtime JSON reads/writes to PostgreSQL query/mutation modules
  - Exposes activity metadata for public refresh timestamps
- **`src/lib/data-access/github-repo-stats.ts`**
  - Batch processes repository stats with PostgreSQL cache recovery and category aggregation
- **`src/lib/data-access/github-contributions.ts`**
  - Fetches the trailing calendar and sums all earlier contribution-year calendars
- **`src/lib/data-access/github-csv-repair.ts`**
  - PostgreSQL repository-weekly integrity checks, checksum comparison, and repair workflow
- **`src/lib/data-access/github-activity-summaries.ts`**
  - Builds the single all-time summary-card payload for the atomic refresh write
- **`src/lib/data-access/github-processing.ts`**
  - Shared processing helpers (category stats, weekly aggregation, and in-memory repository-weekly normalization)

### API Endpoints

- **`src/app/api/github-activity/route.ts`**
  - Read-only request-time endpoint with explicit no-store response headers
  - Never triggers refresh
- **`src/app/api/github-activity/refresh/route.ts`**
  - Production-only protected refresh endpoint with an explicit read-only response elsewhere
- **`src/app/api/github-activity/refresh-production/route.ts`**
  - Authenticated non-production relay to the production refresh endpoint

### UI Components

- **`src/components/features/github/github-activity.client.tsx`**
  - Main activity display (consumes cached JSON via `cacheTag("github-activity")`)
  - Contribution calendar

- **`src/components/features/github/cumulative-github-stats-cards.tsx`**
  - Simple stats display cards

### Supporting Files

- **`scheduler/scheduler.ts`**: Cron job scheduling
- **`scheduler/data-updater.ts`**: Data refresh script
- **`src/types/schemas/github-storage.ts`**: Canonical persisted/public activity schemas, projections, and write intents
- **`src/types/github.ts`**: Upstream GitHub API and orchestration input types

## Environment Variables

```bash
# Set one API token; aliases are checked in this order
GITHUB_ACCESS_TOKEN_COMMIT_GRAPH=ghp_xxxxxxxxxxxx
GITHUB_API_TOKEN=ghp_xxxxxxxxxxxx
GITHUB_TOKEN=ghp_xxxxxxxxxxxx

# Optional; defaults to WilliamAGH
GITHUB_REPO_OWNER=username

# SECURITY WARNING: DO NOT USE NEXT_PUBLIC_ PREFIX
# This exposes the secret in client-side code!
# WRONG: NEXT_PUBLIC_GITHUB_REFRESH_SECRET=secret
# RIGHT: GITHUB_REFRESH_SECRET=secret (server-only)
```

## Debugging

```bash
# Verify the configured GitHub API token (same alias precedence as the application)
curl -H "Authorization: bearer ${GITHUB_ACCESS_TOKEN_COMMIT_GRAPH:-${GITHUB_API_TOKEN:-${GITHUB_TOKEN:?Set one of GITHUB_ACCESS_TOKEN_COMMIT_GRAPH, GITHUB_API_TOKEN, or GITHUB_TOKEN}}}" https://api.github.com/user

# Manually trigger a data refresh
curl -X POST -H "x-refresh-secret: $GITHUB_REFRESH_SECRET" localhost:3000/api/github-activity/refresh

# Inspect PostgreSQL GitHub activity rows
psql "$DATABASE_URL" -c "select data_type, qualifier, updated_at from github_activity_store order by updated_at desc limit 20;"

# Inspect PostgreSQL repository-weekly records and their repair checksums
psql "$DATABASE_URL" -c "select data_type, qualifier, checksum, updated_at from github_activity_store where data_type in ('repo-weekly-stats', 'csv-checksum') order by updated_at desc limit 20;"
```

## Handling GitHub 202 "stats still generating" responses

GitHub's `/stats/contributors` endpoint often returns **HTTP 202** for several minutes while it prepares a repository's statistics.  
Our pipeline now recognizes this explicitly:

- `fetchContributorStats` performs a configurable retry loop (env vars `GITHUB_STATS_PENDING_MAX_ATTEMPTS`, `GITHUB_STATS_PENDING_DELAY_MS`).
  - If the endpoint keeps returning 202 after the configured attempts it throws `GitHubContributorStatsPendingError`.
- The repo-processing batch marks the repository status as `pending_202_from_api` (instead of `fetch_error`).
  - This allows the refresh job to reuse any existing PostgreSQL repository-weekly record and keep partial data flowing.
- `detectAndRepairCsvFiles` treats 202 as informational and defers repair until the next run.

This guarantees that a temporary 202 cannot derail the entire refresh while still ensuring that new data is picked up automatically on subsequent cycles.

### Handling authoritative empty contributor responses

A successful contributor response that omits the configured owner, has no weeks for that owner, or returns HTTP 204 is complete no-contribution evidence. The refresh replaces that repository's `repo-weekly-stats` record with `status = "empty_no_user_contribs"` and an empty stats array; it never reuses prior stats. PostgreSQL cache reuse is limited to pending and failure states.

```env
# Optional tuning (defaults shown)
GITHUB_STATS_PENDING_MAX_ATTEMPTS=4
GITHUB_STATS_PENDING_DELAY_MS=10000  # 10s starting delay, doubles each retry
```

### Handling GitHub 403/429 rate-limit responses

If GitHub GraphQL or REST `/stats/contributors` returns HTTP **403** (with `Retry-After`, `X-RateLimit-Remaining: 0`, or rate-limit message) or **429**:

- `github-rate-limit.ts` parses `Retry-After` and `X-RateLimit-Reset` into a shared scoped `GitHubRateLimitTracker` (`github-api.ts`, `github-graphql.ts`) and aborts retries immediately when the reset window exceeds the short transient backoff.
- `processSingleRepository` and `processRepositoryStats` short-circuit remaining uncached repositories using existing PostgreSQL cache without hitting GitHub again, while unchanged repositories skip REST calls via cached `pushedAt` and conditional `If-None-Match` ETags (`304 Not Modified`).
- `github.ts` persists active cooldowns to `rate-limit-cooldown` in PostgreSQL so subsequent runs and scheduler `--bootstrap` skip GitHub refreshes until reset; `POST /api/github-activity/refresh` returns HTTP `503` with `Retry-After`.
- Rate-limited preserved refreshes set `retryable = false` so `runGitHubActivityRefresh` does not retry immediately.

```env
# Optionally tune global delay/retry with the same envs used for 202 handling
GITHUB_STATS_PENDING_MAX_ATTEMPTS=4
GITHUB_STATS_PENDING_DELAY_MS=10000
```

---
