# Testing Configuration & Modernization Guide

**Functionality:** `testing-config`

This document defines the Vitest-based testing architecture for this project. It replaces legacy Jest guidance and aligns with Next.js 16 + React 19 on Node.

## Anti-Polyfill Mandate

This codebase forbids polyfills. Use native runtime APIs, ponyfills, or targeted mocks only. Do not patch `globalThis`, `window`, or `global` to emulate legacy browser environments.

## Core Principle: Vitest Only

All tests run through Vitest via `pnpm run test*` scripts so the correct configuration is loaded.

Required scripts:

```bash
pnpm run test
pnpm run test:watch
pnpm run test:coverage
pnpm run test:ci
pnpm run test:smoke
```

## Next.js 16 + Vitest Constraints

Vitest does not support rendering async Server Components. Unit tests may cover
synchronous Server and Client Components. Every async App Router route regression
requires Playwright E2E coverage at the actual route layer; do not substitute a
component/unit-test workaround for an async page, layout, or Server Action flow.

## Observable Boundaries, Probes, and the Cheapest Lane

### Assert at a boundary, or assert nothing ([TV0c])

A test earns its place only by asserting something a user or a caller can observe:

- rendered DOM through `@testing-library/react` — queries, roles, visible text
- what a route handler or Server Action returns — status, headers, parsed body
- the return value of a module under `src/lib/**`
- the live route in Playwright when the path is an async Server Component ([TST1g])

Internals are not boundaries. Spy call counts, private helper shapes, module export
lists, and the source text of the artifact under test all keep passing while the
behavior is broken.

When no boundary is reachable — the behavior lives only in Tailwind's compiled output,
only at the Cloudflare edge, or only in an async server path Vitest cannot render — write
no test and say so in the handoff. An honest zero is a real result. A manufactured
assertion is worse than none: it buys a green check and sells the next regression.

### Tautological tests are banned ([TV0c])

A test that reads the file whose behavior it claims to prove, then asserts on that
file's text, proves only that the file still contains the string it contains. Asserting
that `src/app/globals.css` holds a dark-mode media query, or that a config module
mentions a flag, is a spell-checker wearing a test's name.

Before writing any test, ask: **would this fail under a plausible regression implemented
with different text?** If a different property, a different selector, a different import
path, or a formatter pass could reintroduce the bug while the assertion still passes,
the test is tautological. Assert the computed style or the rendered output instead, or
take the honest zero.

Carve-out: gates where the file's text _is_ the governed surface — a generated artifact
checked against the inputs that generate it. `__tests__/lib/blog-cover-image-map.test.ts`
qualifies: it reads `data/blog/cover-image-map.json` because that manifest is the
shipped contract, and it compares the manifest against MDX frontmatter rather than
against itself.

### Probes are not tests ([TV0c])

An agent checking its own work is running a probe, not writing a test. Probes include
any assertion aimed at the inverse of a mistake just made — proof that this edit landed,
not proof that a contract holds. Run the probe, read the output, delete it before
committing. Only durable behavioral contracts get committed test files; a repository of
probes is a repository of noise that future changes must keep green for no reason.

### The cheapest-lane ladder ([VR1j], [TV0a])

Climb only when the rung below cannot answer the question:

1. **Types** — editor diagnostics, or `pnpm run type-check` / `pnpm run type-check:tests`.
2. **Lint** — `pnpm run lint:checks` (ast-grep rules via `pnpm run lint:ast-grep`).
3. **Scratch probe** — a throwaway `.ts` file kept _outside_ the repo (the session
   scratchpad, per [PX0h]) and executed with `pnpm exec tsx <scratchpad>/probe.ts`. tsx runs
   TypeScript directly; import repo modules by absolute path, because the `@/` alias
   resolves through `tsconfig.json` and is unavailable from outside the repo.
4. **Running app** — `pnpm run dev`, then exercise the real route.
5. **Committed test** — an assertion at the observable boundary. This is the only
   persistent rung; everything above it is deleted when the question is answered.

## Blog Render Gate

`config/blog-render-canaries.ts` is the sole owner of the two representative blog
articles and their assertions. `e2e/blog-render.spec.ts` and
`scripts/blog-render-smoke.ts` import that catalog; neither may recreate its slugs,
titles, markers, or declared interactions. The browser test is required because it
exercises the async route, hydrated MDX, browser errors, same-origin request failures,
and each declared interaction. Its isolated `config/playwright.config.ts` environment
starts Next dev with the dependency-supported `--webpack` option and
`WATCHPACK_POLLING=true`; polling prevents macOS's low file-descriptor watcher ceiling
from making the gate unreliable. Installed-source evidence:
`node_modules/next/dist/bin/next:114` defines the dev `--webpack` option and
`node_modules/watchpack/lib/DirectoryWatcher.js:31-36` reads the polling environment
variable. `test:e2e:blog` runs `scripts/verify-next-types.mjs` on exit because Next dev
rewrites tracked `next-env.d.ts` to its development-types path. The same script runs
before `type-check`. It gives Next the project's config, routes, and dependencies
in a temporary root without the checkout's dotenv files. Next still writes
`.next/types` and `next-env.d.ts` to the checkout.

Run the complete local browser-free gate with:

```bash
pnpm run verify
```

The automated GitHub gate in `.github/workflows/verification.yml` runs for pull
requests targeting `main` (with `workflow_dispatch` reserved for manual runs). It uses
Playwright's version-matched Noble image, which already contains the browsers and
system dependencies, and installs pinned ripgrep and jq from their checksum-verified
official releases for the existing script tests. The job does not fetch Ubuntu
packages. Keep the image version paired with
`@playwright/test`; mismatched versions cannot locate the expected browser binaries.
It invokes `pnpm run verify:browser`, which adds the blog E2E test after the
browser-free gate. The pre-push hook in `.config/lefthook.yml` runs `pnpm run verify`
for branch pushes; `refs/wip/*` pushes skip it. Deploy builds the release images with
Dokploy's build configuration. The hook does not build against a local `.env`.

## MDX Toolchain Compatibility

The blog compiler uses `remark-gfm@4.0.1` with MDX 3. Do not restore
`remark-gfm@2.0.0`: its use of Unified's removed `this.setData` API breaks the MDX
pipeline. Preserve the real-MDX smoke and integration coverage when changing this
dependency boundary.

## Configuration Files (Source of Truth)

- `config/vitest.config.ts` defines plugins, jsdom environment, and aliasing for Next.js internals.
- `config/vitest/setup.ts` registers `@testing-library/jest-dom/vitest`, core DOM mocks, and console suppression.
- `config/vitest/env-setup.ts` installs synthetic database and S3 settings for tests.
- `config/vitest/global-mocks.ts` provides global cache API stubs.

## Live Integration Tests (Opt-In)

Some tests exercise real external services and are gated by environment variables with
`describe.runIf(...)`. These tests must remain opt-in and should be run explicitly in
controlled environments.

The scheduler smoke defaults to `DRY`, including in CI. It starts the real updater under
`NODE_ENV=test` with no service credentials and exits before doing any updates.
It does not read the checkout's dotenv files or establish connectivity.

For a write check, run `NORMAL` from the website checkout on a local Docker host
with OpenSSL 3 available.
Cache these fixture images before running; the test itself never pulls images or
uses an inherited Docker context:

```bash
docker --host unix:///var/run/docker.sock pull docker.io/pgvector/pgvector:0.8.2-pg17-bookworm
docker --host unix:///var/run/docker.sock pull docker.io/dxflrs/garage:v2.6.0
S3_TEST_MODE=NORMAL pnpm run test __tests__/smoke/update-data.smoke.test.ts
```

Each case creates its own loopback-only PostgreSQL instance and Garage bucket, exports
and applies the current Drizzle schema to the empty database, and removes its containers
and storage afterward. Each container carries an expiry label, and every fixture start
removes expired containers that an interrupted run left behind. Setup and the updater
share a 180-second budget, so a case ends within its 210-second Vitest timeout. No parent database, S3, GitHub, or audiobook settings enter
the child, and neither do inherited bookmark settings: the production updater uses the
same names, so the child only ever reads a loopback HTTP server that holds its own bearer
token and serves only the authorized synthetic bookmark-list request. The fixture always supplies favicon
bytes without contacting external providers. Both the one-logo
run and the two-logo control exercise `--bookmarks --logos --testLimit=N`, check both
bookmarks and their tags in PostgreSQL, check that exactly N bookmarks gained OpenGraph
enrichment from the fixture's offline pages, and read the newly stored logo bytes from S3.
If fixture setup fails, the updater is not started.

The read-only check against the real bookmark service is
`pnpm run test __tests__/smoke/bookmarks-api.smoke.test.ts` with authorized settings.
`FULL` is rejected; use the operational scheduler updater for an intentional full refresh.

## Mocking Patterns (Vitest)

Use Vitest primitives:

```typescript
import { vi } from "vitest";

vi.mock("@/lib/data", () => ({
  fetchData: vi.fn<() => Promise<string[]>>(),
}));

const spy = vi.spyOn(console, "error").mockImplementation(() => {});
```

Prefer `vi.importActual` and `vi.importMock` for module factories that need real exports. Avoid CommonJS-specific Jest patterns.

### `setupFiles` Static Imports and Dependency Injection

`config/vitest.config.ts` loads `config/vitest/env-setup.ts` in `setupFiles` before any test file runs, and `env-setup.ts` statically imports `config/vitest/scheduler-smoke.ts`. Top-level bindings created during setup evaluation (such as `promisify(execFile)` in `scheduler-smoke.ts`) remain bound on static imports, and `vi.doMock` on externalized `node:*` builtins does not intercept `execFile` in `scheduler-smoke.ts` under Vitest's module runner even after `vi.resetModules()`.

- Prefer an optional injector parameter on test helpers (`runDrySchedulerSmoke({ runFile })` and `runNormalSchedulerSmoke(limit, { runFile })`) when tests need to swap the child runner without touching global module state.
- Reserve `process.execPath` redirection (`__tests__/scripts/scheduler-smoke-endpoint.test.ts`) for proving what the real `execFile` call passes to the OS child process.
- When swapping an internal collaborator module that `setupFiles` already loaded, call `vi.resetModules()` and `vi.doMock(...)` before dynamically `await import(...)`-ing the target module, then clean up with `vi.doUnmock(...)`.

### Mock Placement (Enforced)

Dedicated mock modules must live under `__tests__/__mocks__/`. Do not place mock files directly under `__tests__/` (for example, `**/*mock*.ts` outside `__tests__/__mocks__`). This is enforced by the ast-grep rule `[TST2]`.

## React 19 Testing Notes

Use `act` or `waitFor` when state updates are async. If `React.act` is missing in tests, it is registered in `config/vitest/setup.ts`.

## Troubleshooting

`ReferenceError: vi is not defined` means Vitest ran without `config/vitest.config.ts`. Use `pnpm run test` so Vitest config loads.

`document is not defined` means the jsdom environment or setup files did not load. Confirm `config/vitest.config.ts` and `config/vitest/setup.ts` are referenced correctly.

## Official Docs

- Next.js 16.1.6 Vitest setup and async-Server-Component E2E guidance: https://github.com/vercel/next.js/blob/v16.1.6/docs/01-app/02-guides/testing/vitest.mdx
- Vitest config: https://vitest.dev/config/
- React Testing Library: https://testing-library.com/docs/react-testing-library/intro/
