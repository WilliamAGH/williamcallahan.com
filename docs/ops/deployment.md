# Docker Deployment Guide

Production runs as **two containers built from this repository**:

| Container | Dockerfile             | Entrypoint                | Runs                                                                                                                                                        |
| --------- | ---------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web       | `Dockerfile`           | `scripts/entrypoint.sh`   | Next.js server only                                                                                                                                         |
| Scheduler | `scheduler/Dockerfile` | `scheduler/entrypoint.sh` | Database gate, then `scheduler/scheduler.ts`: cron jobs plus an initial data bootstrap, web-cache revalidation, and sitemap submission run as its first job |

Both entrypoints share the DATABASE_URL rewrite + readiness gate via `scripts/entrypoint-db-gate.sh`.

## Graceful Shutdown

Image deployment identity includes the configured runtime environment as well as the image
and revision labels. Correcting a runtime vault reference therefore submits a new deployment,
instead of returning an earlier failed deployment for the same image. Configuration is hashed
inside the deployment process and is never printed or passed as command-line arguments.

Scheduler bootstrap requires all three `AUDIOBOOKSHELF_*` settings already used by the web
application: `URL`, `API_KEY`, and `LIBRARY_ID`. Wire their existing production vault references
into the scheduler's Dokploy environment; do not replace a missing dependency with an empty
books/index success. An unreachable AudioBookShelf fails the books and search-index operations
(the previous dataset stays in place) and logs an error, but no longer stops the scheduler.

Each `CMD` invokes the real long-running program so that `exec "$@"` leaves it as PID 1:
`node --import ./scripts/web-shutdown.mjs ./node_modules/next/dist/bin/next start` for web,
`node --import tsx scheduler/scheduler.ts --bootstrap` for the scheduler. Neither may be wrapped in
`node --run <script>` or the `tsx` CLI. Both fork the script and register no signal handler of
their own, and Linux discards a signal sent to a PID 1 whose disposition is still the default — so
SIGTERM would be dropped and the container would idle until SIGKILL.

With the server as PID 1, `scripts/web-shutdown.mjs` (`scripts/lib/web-shutdown.mjs`) sets
`NEXT_MANUAL_SIG_HANDLE=1` and replaces Next.js's silent default handler
(`node_modules/next/dist/server/lib/start-server.js`, which omits shutdown logging and skips
`closeAllConnections()` when `isDev` is false): on `SIGTERM`/`SIGINT`, it logs shutdown start with
active request and open connection counts (never request contents), closes listening sockets and
idle keep-alive connections (including as in-flight responses finish), bounds HTTP drain at 15s
before closing remaining connections, flushes Next `after()` tasks (`nextServer.close()`), DB
connections, and Sentry (`src/lib/server/shutdown-cleanup.ts`), logs shutdown completion, and
exits 0 well inside Swarm stop grace periods (30s dev, 300s production).

`scheduler/scheduler.ts` installs the equivalent handler: it stops the node-cron tasks,
cancels pending jitter timers, and waits for an in-flight `update-data` child before exiting.
`scheduler/entrypoint.sh` traps SIGTERM for the pre-`exec` database gate and runs each long
step in the background so bash can act on the trap instead of deferring it. The data bootstrap
runs after `exec`, as a tracked child of the scheduler, so the same handler drains it.

## Node Runtime

`package.json` is the canonical Node runtime manifest: `engines.node` declares the
exact version and `runtime.node.linux` declares the architecture checksums. Both
Dockerfiles parse it with `jq`; each `node` stage supplies the current Node.js 24.22.1
projection to its descendant stages. It downloads the official Node archive for the
target architecture, checks it against the matching fixed
SHA-256 in Node's
[24.22.1 `SHASUMS256.txt`](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt), and rejects
unsupported architectures. Do not replace that stage with a floating NodeSource
`node_*.x` channel or application-level compatibility code.

Production builds in `.github/workflows/deploy.yml` resolve production vault
references into BuildKit secrets. The web Dockerfile mounts public build configuration as canonical files under
`/run/secrets/build`, then promotes only present values before `pnpm run build`. This
preserves ordinary `--build-arg` values when the corresponding optional secret is absent.

## Web Release Identity

The web `Dockerfile` derives the production release identity from the checked-out Git
`HEAD`; unavailable Git metadata is a build failure. The build exports that identity as both
`GIT_HASH` and `NEXT_DEPLOYMENT_ID` before `next build`, then writes it to
`/app/.next/RELEASE_ID`. That file sits inside `.next`, which the runtime stage already
copies wholesale, so it needs no separate `COPY` and no build argument. When `next start`
reloads `next.config.ts` in the Git-free runner, the configuration reads that file.

Do not reintroduce a `.next/BUILD_ID` fallback. Despite `generateBuildId: async () => releaseId`,
the built image's `BUILD_ID` is a Next-generated value unrelated to the release — measured as
`build-TfctsWXpff2fKS` across a local checkout and two unrelated production images. Because the
runner has neither `NEXT_DEPLOYMENT_ID` nor `.git`, that fallback was taken on every production
start and returned an id matching no commit, which `applyReleaseEnvironment` then assigned to
`NEXT_DEPLOYMENT_ID`, `NEXT_PUBLIC_GIT_HASH` and `SENTRY_RELEASE` (fixed 2026-09-18, `c0d0bbb6`).
A same-source-revision rebuild intentionally retains its `dpl` value. For native Dokploy deployments, prove that revision with the deployment's
recorded Git revision and the image's `.next/RELEASE_ID`. Scheduler deployments have no public
build ID, so prove their recorded Git revision, running image digest, and heartbeat together.
Recovery from an already cached bad asset requires a Cloudflare purge or a build with a new
identity. Do not replace this identity with a fixed package-version value or configure a
Cloudflare cache key that ignores the `dpl` query.

After deployment, run
`pnpm run deploy:smoke-test -- "$NEXT_PUBLIC_SITE_URL" --expected-release-id="$(cat .next/RELEASE_ID)"`
from the deployed web image or pass its recorded release ID explicitly. The smoke test fails unless
`/investments` advertises one shared nonempty deployment ID and every advertised script and
stylesheet loads successfully through the public Cloudflare URL with its JavaScript or CSS
content type.

## Static asset archive

Swarm's start-first rollout serves old and new web replicas side by side, and Traefik spreads
requests across them. A document one release rendered can therefore request a hashed
`/_next/static/chunks` or `/_next/static/media` file that only the other release's image holds. Every release renames at
least one stylesheet, because its font URLs embed the `dpl` release id; before the archive, that
request returned `404` and the page rendered unstyled until a reload.

- The web image build runs `scripts/archive-static-assets.ts` right after `next build`. It copies
  supported public chunk and media files to the CDN bucket at their same `_next/static/<kind>/<path>`
  key, with `Cache-Control: public, max-age=31536000, immutable`. A failed copy fails the build,
  so the archive holds a release's files before any of its replicas serve. Source maps and unsupported/private output are not published.
- `next.config.ts` `rewrites().fallback` sends a missing `/_next/static/chunks/:path*` or
  `/_next/static/media/:path*` request the
  replica's filesystem cannot answer to `src/app/api/static-archive/[...path]/route.ts`, which
  fetches the public file from `NEXT_PUBLIC_S3_CDN_URL` under a 10 s total deadline. The browser keeps
  the same relative URL, so no `assetPrefix` is involved and copied-HTML renderers (TRMNL) are
  unaffected. The handler sends no visitor cookies to the CDN, answers an archived chunk with the
  immutable header, an absent one with `404` and Next's own `no-store` header, and a timeout or
  upstream error with an uncacheable `503`.
- Media is retained alongside chunks, including hashed images and fonts. Fonts retain the CORS
  behavior needed by copied HTML. An old hash whose original bytes were never archived remains
  a truthful, uncacheable404; do not upload a guessed immutable alias.
- A replica relays only through its own configuration, so a release's old replicas cover the new
  release's chunks once the release before it carried this rewrite.
- The `linux/amd64` and `linux/arm64` builds of one commit emit partly different chunk names
  (release `45bab86`: 67 of 70 arm64 chunks matched amd64), so a document from a replica of one
  architecture can request a chunk only the other architecture's replicas hold, outside any
  rollout too. Each platform build archives its own chunks, so the relay covers that case. A name
  both builds produce carries the same content hash, so the second copy writes identical bytes.
  Archived files are never deleted. A `404` or `500` from a missing chunk is never stored at the
  edge by the `/_next/static` Cache Rule below.

Next's built-in skew protection (`deploymentId` routing) needs a version-pinned router; Traefik
routes by service, not by the `dpl` query, so it is not used here [IO0e].

## Cloudflare Workers Static Assets & Copied-HTML Snapshots

Cloudflare Workers serves `.open-next/assets/*` directly from `ASSETS` without executing Next.js `headers()` in `next.config.ts`. `public/_headers` (copied into `.open-next/assets/_headers`) maintains the matching `Cache-Control` / `CDN-Cache-Control` policies plus `Access-Control-Allow-Origin: *` on `/_next/static/media/*` and `/fonts/*`, keeping overlapping patterns header-key disjoint so Workers Static Assets never comma-joins duplicate headers. In `src/app/layout.tsx`, `buildCopiedHtmlSnapshotScript()` (`src/lib/seo/copied-html-snapshot.ts`) prepends `<base>` and keeps `webpackChunk_N_E` / `TURBOPACK` chunk queues inert when `window.location.protocol` is neither `http:` nor `https:` (e.g., `about:blank` screenshot services), while leaving standard HTTP(S) hydration untouched.

## Edge Cache And Placement In Front Of The Worker

The Worker route runs before the zone cache, so Cache Rules never see a response the Worker returns.
Workers Caching (`cache.enabled` in `wrangler.jsonc`) sits in front of the Worker and obeys only the
headers the Worker sends. It also stores responses that carry no `Cache-Control`, and its key ignores
cookies and host, so `src/lib/worker-edge-cache.mjs` marks every response `no-store` unless a rule
there names its path. Add a path only when every visitor may see the same bytes.

The sitemaps, `robots.txt`, `llms.txt` and the feed are served from the edge and refresh in the
background; hashed assets, optimized images and social images are stored under longer rules. A
response that says `no-store`, sets a cookie, or arrives on an alternate host is never stored. Entries
survive a deployment (`cross_version_cache`). Local runs do not exercise this cache: request a path
twice on the development site and read `cf-cache-status`.

`src/lib/worker-placement.mjs` tries the home origin first. Worker-local execution takes over at once
when home fails, and starts beside it after a delay when home is only slow; the first answer wins and
`x-wc-placement` names it. A home origin that stays silent while the Worker also fails is abandoned at a
fixed deadline.

## Worker AI gateway connection

The web release renders its private inference binding from `AI_GATEWAY_VPC_SERVICE_ID`, the masked release setting for the existing gateway service. This is a service identifier, not an API key. The Worker continues to authenticate itself with its existing gateway credential. Local and scheduler callers keep their normal connection; the public gateway allowlist is unchanged.

To verify a Worker release, exercise both book and bookmark analysis with source text and no entity ID, so the result is not saved. Check the served revision, the model named by the stream, and the final validated JSON.

## Cloudflare Tunnel Connector Peers

When the site is reached through a Cloudflare Tunnel, the last `x-forwarded-for` hop is the
connector, not a Cloudflare edge address, so `validateCloudflareHeaders` would answer 403
`untrusted_proxy`. Set `CLOUDFLARE_TUNNEL_CONNECTOR_IPS` on the hosting application to a
comma-separated list of connector IPs or CIDRs (for example `192.0.2.10,198.51.100.0/24`).
A request whose last hop is a listed connector is accepted as Cloudflare-proxied when `cf-ray`
and `cf-connecting-ip` are present, and its client IP is `CF-Connecting-IP`. Invalid entries are
ignored. Unset, the last hop must be a Cloudflare edge address.

## Cloudflare Cache Rules

These rules apply only to traffic that reaches the origin without passing through the Worker, such as
after the Worker route is removed. The section above owns Worker responses.

The optimized-image rule keys raw `Accept` variants whenever Next emits `Vary: Accept`,
normalizes encoding, and bypasses unexpected Vary fields. This uses general Cache Rules Vary
(available on Free), not paid extension-based Vary for Images. AVIF and WebP clients must never
share a negotiated representation. The OG redirect rule respects origin cache headers so
terminal failure placeholders marked no-store do not become a day-long cached outage.

`infra/cloudflare/cache-rules.json` is the declarative Cache Rules owner, validated by
`infra/cloudflare/cache-rules.schema.json`. Preview the live diff before applying it, then deploy
the same configuration:

```bash
pnpm run deploy:cf-cache-rules:dry-run
pnpm run deploy:cf-cache-rules
```

Both commands load `.env` when present and require `CF_ZONE_ID` plus the recommended scoped
`CF_API_TOKEN` (Zone > Cache Rules > Edit). The only supported alternative is
`CLOUDFLARE_API_KEY` together with `CLOUDFLARE_EMAIL`.

The pin fixes production failures with
`controller[kState].transformAlgorithm is not a function`. Node
[issue #62036](https://github.com/nodejs/node/issues/62036) identifies the Web
`TransformStream` cancel/write race; Node [pull request #62040](https://github.com/nodejs/node/pull/62040)
fixes it. The repair shipped in Node 24.15.0 and remains present in the pinned
[24.22.1 LTS release](https://nodejs.org/en/blog/release/v24.22.1). The runtime upgrade
is the repair; do not add retries, polyfills, or error suppression around the application
stream path.

For a runtime update, change `package.json`'s version and both architecture checksums
together from the matching official release manifest, then verify each projected stage
before deploying:

Both Dockerfiles require `BASE_REGISTRY`. Run these inside an Infisical shell for the
site's production environment so it is set:

```bash
docker buildx build --target node --build-arg BASE_REGISTRY="${BASE_REGISTRY:?}" --load \
  -t williamcallahan-com-node-runtime-check:24.22.1 .
docker run --rm williamcallahan-com-node-runtime-check:24.22.1 node --version
docker buildx build --target node --build-arg BASE_REGISTRY="${BASE_REGISTRY:?}" --load \
  -f scheduler/Dockerfile -t williamcallahan-scheduler-node-runtime-check:24.22.1 .
docker run --rm williamcallahan-scheduler-node-runtime-check:24.22.1 node --version
```

## Multi-platform image pipeline

`.github/workflows/deploy.yml` publishes one `linux/amd64` + `linux/arm64` image index per
deployable to `<IMAGE_REGISTRY>/williamcallahan/williamcallahan-com-{web,scheduler}` and
deploys it to Dokploy by digest. Dokploy's native Dockerfile build emits a single-platform
image, so ARM64 hosts need this publisher.

- Each platform builds natively (`ubuntu-24.04`, `ubuntu-24.04-arm`) and pushes by digest;
  `publish_and_deploy` joins the digests with `docker buildx imagetools create` and tags
  `<branch>-<sha>` plus `<branch>`.
- Every platform image carries `org.opencontainers.image.revision=<github.sha>`; the deploy
  script refreshes `otel.service.version` to that commit while preserving other application labels.
- A push to `dev` deploys the web image to the GitHub `development` environment; a push to
  `main` deploys web and scheduler to `production`. `DOKPLOY_APPLICATION_ID` (and, in
  production, `DOKPLOY_SCHEDULER_APPLICATION_ID`) are GitHub environment variables.
- Registry hostnames live only in the site’s Infisical project: `IMAGE_REGISTRY`
  receives the pushed images and `BASE_REGISTRY` serves the base images, in both `dev` and
  `prod`. No repository file, GitHub secret, or GitHub variable holds a registry hostname.
- Each job reads `INFISICAL_DOMAIN` from repository secrets and uses GitHub OIDC to read the Infisical environment bound to its GitHub environment.
- The registries refuse GitHub-hosted runners' public addresses (HTTP 403 at `docker login`).
  Each job that logs in or pulls joins the tailnet as an ephemeral node with its GitHub OIDC token
  (`.github/actions/nexus-tailnet`, `scripts/nexus-tailnet.sh`; no stored credential) and sends HTTPS
  for the registry names, and only those names, to a registry-only listener on one tailnet peer (each name maps in the runner's
  hosts file to its own address that is redirected, so a co-hosted name keeps its normal route, and the BuildKit
  builder runs on the host network to read that mapping), then leaves
  (`.github/actions/nexus-tailnet/leave`). The token is written to a `0600` file and passed to
  `tailscale up --id-token=file:...`, never as an argument. Each GitHub environment holds
  `NEXUS_TAILNET_PEER` and, for `push` and for `workflow_dispatch`,
  `NEXUS_TAILNET_CLIENT_ID_<EVENT>` and `NEXUS_TAILNET_AUDIENCE_<EVENT>` (variables; neither value is secret).
  A job whose trust credential is missing fails with that message before any registry call.
- Runtime bookmarks require `BOOKMARKS_API_URL` in Dokploy environment settings; Plausible analytics loads only when `NEXT_PUBLIC_PLAUSIBLE_URL` is configured at build time.
- Each build reads `buildArgs` and `buildSecrets` from its Dokploy application. Only vault
  references assigned to that deployment environment are resolved; build secrets are not copied
  into GitHub. Both build and rollout use `scripts/dokploy-get.sh`.
  If the reply is not HTTP 200 with a JSON media type, check the curl exit code, HTTP status,
  and media classification in the job log before retrying. The helper does not follow redirects
  or print the response body, request parameters, or API key.
- Cloudflare Access authenticates the workflow before Dokploy checks the release key.
  Store only a key from the dedicated non-Owner website release account in
  `DOKPLOY_RELEASE_API_KEY`. GitHub supplies it only to the two steps that call Dokploy.
  After changing this credential, verify the new image in development before promoting to production.
  The expiring Access identity lives in a separate Infisical project readable only by the two
  branch- and workflow-bound GitHub identities. Only the masked project reference lives in GitHub.
  Its grant covers the application and deployment operations the workflow uses, not the dashboard.
  Both jobs load the identity immediately before use and clear it for subsequent steps. Neither
  reads nor writes follow redirects. A refused write is not replayed.
- `scripts/dokploy-deploy-image.sh` switches the application to `sourceType: docker` with the
  exact `<tag>@<digest>` reference, deploys it, waits for the deployment row, then waits until
  consecutive uncached requests all advertise `dpl=<short sha>`.

## Production Control Plane (Dokploy)

The production Dokploy environment owns the web and scheduler applications. Look up application IDs,
placement, resource limits, and rollout settings in Dokploy. The image workflow disables native Git
push builds and deploys the published digest.

Infisical owns production configuration. Dokploy stores vault references; never copy secret values
into application settings, build arguments, repository files, or deployment commands. The stopped
Coolify applications are rollback sources only; do not delete them or re-enable source deployments.

## Scheduler Service

The scheduler image does **not** run `next build` — it installs dependencies and runs
TypeScript directly via tsx, so its builds take minutes, not tens of minutes. No ports
are exposed. Docker allows 15 minutes for startup work; afterward, health requires the
scheduler heartbeat to be no more than two minutes old.

Scheduler startup waits for the database gate and hands PID 1 to `scheduler/scheduler.ts
--bootstrap`, whose first job runs `node --run update-data` with no operation flags. When endpoint-compatible embeddings are enabled, startup first verifies that
migration `0024_embedding-failures` has created `public.embedding_failures` and fails with an
explicit migration error before bootstrap if it is missing. Bootstrap processes at most one
canonical bookmark embedding batch; later data-updater cycles drain due checkpoints. The data
updater owns the default operation set, including books and search indexes. The scheduler next
reuses its canonical authenticated endpoint inventory to invalidate
bookmark, books, and GitHub web caches, then submits sitemaps. The cron jobs and heartbeat are
already running, so a bootstrap or cache revalidation failure logs an error and leaves the
scheduler up; sources that failed keep their stored data and are retried by their own cron
schedule. Cron jobs skip a run while the bootstrap is still in progress.

Local build + one-shot data prefetch:

```bash
pnpm run docker:build:scheduler
pnpm run docker:prefetch
```

## Quick Start

Run the web container locally with `BASE_REGISTRY` set (Infisical key of the same name; the
`docker:build` scripts and the scheduler Compose file read it from the environment too):

```bash
docker build --build-arg BASE_REGISTRY -t williamcallahan-com .
docker run -d -p 3000:3000 --name williamcallahan-com williamcallahan-com
```

## Health Checks

- **Application Health**: `curl http://localhost:3000/api/health`

## Database Startup Safeguards

Web and scheduler containers check `DATABASE_URL` before starting. The gate preserves loopback
and direct routes (private IPs, tailnet IPs, `*.ts.net` Tailscale DNS names, or internal DNS names). Other URLs require both
`INTERNAL_DATABASE_HOST` and `INTERNAL_DATABASE_PORT`; the gate switches the endpoint without
changing the credentials, database name, or query parameters. Set `EXTERNAL_PRODUCTION_DB_HOST`
and optionally `EXTERNAL_PRODUCTION_DB_PORT` to identify a proxy listener that would otherwise
look like a direct route. Off-network builds can explicitly select their reachable endpoint
using the same host and port settings.

Startup then waits for the selected database endpoint to accept TCP connections.
