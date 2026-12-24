---
description: "AI Shared Services - OpenAI SDK-backed gateway with per-feature config, queueing, and abuse controls"
alwaysApply: false
---

# AI Shared Services

**Functionality:** `ai-shared-services`

## Core Objective

Provide a reusable, server-only AI client layer and Next.js Route Handlers that call OpenAI SDK APIs (`chat.completions` and `responses`) against OpenAI or OpenAI-compatible providers without exposing upstream credentials to the browser.

The chat gateway is SSE-first and SSE-only: browser clients always consume `text/event-stream`, and the server route no longer maintains a JSON fallback path.

This system is designed to support multiple AI-backed site features where each feature can use its own:

- `OPENAI_BASE_URL` equivalent
- API key
- model (`LLM_MODEL`)
- upstream concurrency (`MAX_PARALLEL`)

## What Was Implemented

### Shared client

- `src/lib/ai/openai-compatible/openai-compatible-client.ts` — Native `openai` npm SDK transport for both `chat.completions` and `responses`, including native reasoning-delta forwarding.
- `src/lib/ai/openai-compatible/harmony-sanitizer.ts` — Marker-based cleanup for leaked Harmony channel-control sequences in completed output.
- `src/lib/ai/openai-compatible/feature-config.ts` — Per-feature env resolution + URL builder + shared upstream queue-key builder.
- `src/lib/ai/openai-compatible/browser-client.ts` — Minimal browser helper that mints `/api/ai/token` then calls `/api/ai/chat/[feature]`.
- `src/types/schemas/ai-openai-compatible.ts` — Zod schemas for API mode, chat payload validation, and normalized upstream response parsing.
- `src/types/schemas/ai-chat.ts` — Request validation for chat routes.
- `src/types/schemas/ai-feature.ts` — Shared feature identifier schema for request validation, logging, and gateway workload attribution.
- `src/lib/ai/openai-compatible/upstream-request-queue.ts` — Per-upstream (model + URL) priority queue with configurable max parallelism.
- `src/app/api/ai/chat/[feature]/upstream-runner.ts` — Multi-turn upstream orchestration for tool calls, model fallback, and deterministic post-processing.
- `src/app/api/ai/chat/[feature]/analysis-output-config.ts` — Analysis feature schema/field metadata used by structured-output validation.
- `src/app/api/ai/chat/[feature]/analysis-output-validation.ts` — Structured analysis output parsing, normalization, prompt-leakage checks, and schema validation.
- `src/app/api/ai/chat/[feature]/analysis-persistence.ts` — Persists the validated analysis for the request's `analysisEntityId` through `writer.server.ts`. The SSE handler drops an analysis request still waiting in the queue when the browser disconnects, but once the upstream has started it keeps the run (and its queue slot) until completion and persists the result inside `after()` (Next flushes the analysis cache tags only there once the handler has returned), so a visitor leaving mid-stream never wastes the generation. Non-analysis features still stop when the client disconnects.

### Public API routes (App Router Route Handlers)

- `GET /api/ai/token`
  - Issues a short-lived signed token and sets an `HttpOnly` `SameSite=Strict` cookie to bind subsequent requests.
  - Rate limited per IP.
- `POST /api/ai/chat/[feature]`
  - Requires:
    - `Authorization: Bearer <token>` from `/api/ai/token`
    - `__Host-ai_gate_nonce` cookie set by `/api/ai/token`
  - Rate limited per IP + feature.
  - Queued per upstream model (see "Upstream Queuing" below).
  - Calls upstream via native OpenAI SDK:
    - default mode: `chat.completions` (maps to `/v1/chat/completions`)
    - optional mode: `responses` (maps to `/v1/responses`)
  - API mode selection:
    - request field `apiMode?: "chat_completions" | "responses"`
    - default is `chat_completions` for compatibility with provider SSE/chat semantics
  - Supports request-supplied generation controls:
    - `temperature?: number` (0–2). If omitted, the server applies a central default.
  - Supports request-supplied queuing controls:
    - `priority?: number` (integer -100..100). Higher values run sooner when multiple requests target the same upstream model.
  - SSE is mandatory (no JSON fallback response path).
  - Browser helper `aiChat()` always sends `Accept: text/event-stream`.
  - SSE forwards normalized model streaming events from upstream:
    - `message_start` with `{ id, model, apiMode }`
    - `message_delta` with `{ delta }`
    - `message_done` with `{ message }`
  - Book and bookmark analysis send the validated result as `message_done` without exposing draft deltas.
  - The existing terminal contract remains stable:
    - queue lifecycle: `queued`, `queue`, `started`
    - queue payloads do not expose internal upstream topology keys
    - final payload: `done` with `{ message, ragContext? }`

## Environment Variable Scheme (Per-Feature)

For a route param `feature`, the server resolves configuration with this precedence:

1. Feature-specific variables:
   - `AI_<FEATURE>_OPENAI_BASE_URL`
   - `AI_<FEATURE>_LLM_MODEL`
   - `AI_<FEATURE>_OPENAI_API_KEY` (optional)
   - `AI_<FEATURE>_MAX_PARALLEL` (optional; default: 1)
2. Default variables:
   - `AI_DEFAULT_OPENAI_BASE_URL`
   - `AI_DEFAULT_EMBEDDING_MODEL` (optional; endpoint-compatible `/v1/embeddings` model id)
   - `AI_DEFAULT_OPENAI_API_KEY` (optional for config resolution; required before upstream calls when no feature key is set)
   - `AI_DEFAULT_MAX_PARALLEL` (optional; default: 1)
3. Built-in non-secret defaults:
   - Every feature uses `muse-glimmer-1.5` unless its own `AI_<FEATURE>_LLM_MODEL` is set. The gateway owns which providers serve that alias and in what order, so when one is off the next answers without a change here. There is no shared model variable: a stale one named an alias with no provider left and took chat down.
   - `maxParallel = 1`
   - no API key

Set a feature-specific URL or `AI_DEFAULT_OPENAI_BASE_URL` before calling the gateway
(for example, `https://llm.example.com`). There is no built-in upstream URL.

`<FEATURE>` is normalized server-side as: uppercase, non-alphanumerics replaced with `_`.

Book analysis uses the first usable catalog genre or `Unclassified`; the model does not set that field. Book and bookmark prompts use the source description and metadata rather than a previous generated summary. Bookmark format and access terms are nullable when the source does not state them.

### Endpoint-Compatible Embeddings

- `AI_DEFAULT_EMBEDDING_MODEL` enables endpoint-compatible embeddings generation with the same upstream origin used by chat.
- `AI_DEFAULT_EMBEDDING_MODEL` is treated as a **provider model id** (routing string), not the canonical model identity.
  - The app maps known provider aliases (for example, `text-embedding-qwen3-embedding-4b` and `qwen/qwen3-embedding-4b`) onto a single canonical embedding space id (`qwen3-embedding-4b`) so provider naming differences do not imply different vector spaces.
- Required alongside that model variable:
  - `AI_DEFAULT_OPENAI_BASE_URL`
  - `AI_DEFAULT_OPENAI_API_KEY`
- Used for:
  - PostgreSQL bookmark embedding backfill (`pnpm run bookmarks:embeddings:backfill`, executed via Node script `scripts/backfill-bookmark-embeddings.node.mjs`)
- The shared app/server embeddings client sends OpenAI-style array inputs and splits oversized logical inputs into endpoint-safe chunks before posting. Chunk vectors are pooled back into one vector per original input so callers keep stable count/order parity. Because service time scales with total input size, a caller that does not pass an explicit `timeoutMs` gets a request timeout derived from the planned input length (2 000 chars/s budgeted, floor 30 s); a fixed timeout silently capped how much text one batch could carry and parked large bookmark batches in `embedding_failures`. Scheduler batch callers opt into bounded retries for timeouts, network errors, rate limits, and 5xx responses; interactive callers retain one attempt. Each dedicated data-updater cycle processes at most one canonical bookmark embedding batch. Terminal batch failures are persisted with a retry checkpoint, and future cycles drain due checkpoints without delaying scheduler health on the full backlog.

## OpenAI SDK Notes

Every OpenAI-compatible request carries the existing `X-Tier` routing header and
the stable internal `X-User-ID` workload label. Labels use
`williamcallahan.com:<purpose>:<tier>`. Generation uses the feature identifier
owned by `src/types/schemas/ai-feature.ts`. Embedding purposes distinguish
domain search from indexing; shared site-wide search and RAG retain their own
purposes. The bookmark alias job uses `bookmarkTagAliases`. Background jobs use
the `batch` suffix, while user-facing generation and search embeddings use `live`.

Every gateway request also names its sending machine in `X-LGW-Client-Host`
(`src/lib/ai/openai-compatible/gateway-client-host.mjs`, read once per process).
A native run sends its short host name. Inside the web or scheduler image the
container's host name is its container id, so the value comes only from the
`/run/aventure/node-name` bind mount; without a valid mount the header is
omitted and one error is logged. The header never fails a request.

- Dependency: `openai@6.18.0` from npm.
- SDK base URL is normalized to include `/v1`, so both OpenAI and OpenAI-compatible providers (including LM Studio) can be configured with or without a trailing `/v1`.
- If no API key is configured, the server fails before constructing the SDK client; set `AI_DEFAULT_OPENAI_API_KEY` or a feature-specific key.
- The gateway honors `reasoning_effort: "none"` (reasoning OFF) only for GENERAL-class API keys; unauthenticated or other key classes are clamped to reasoning-ON.
- Streaming adapter:
  - Uses SDK stream helpers (`chat.completions.stream(...)` and `responses.stream(...)`) and finalizes each turn via `finalChatCompletion()` / `finalResponse()`.
  - Forwards real upstream token deltas through `onDelta` callbacks.
  - Uses synthesized `message_delta` only as a compatibility fallback when an upstream stream yields final text without deltas.
  - Keeps explicit tool-turn orchestration (instead of `runTools`) to preserve deterministic bookmark-link allowlisting and parity across `chat.completions` and `responses`.
- Tools are always offered with `tool_choice: "auto"`, because some gateway models reject a forced choice. When the question names a kind of content (`getForcedToolName()`), only that search is offered on the first turn, but the model may answer without it. Its answer stands, with or without links or matches, unless it is empty or has a link the model was never given: not in the search results, its instructions, or the site's sections. In that case the server shows the search results, running the search itself if needed.
- `search_experience` and `search_education` return their whole list (`profile-lists.ts`), because a question such as "Where has William worked?" shares no word with any entry. The site search box still returns only matches.
- Orchestration concerns are split across `upstream-pipeline.ts` (assembly), `upstream-runner.ts` (turn loop), `upstream-turn.ts` (single-turn executors), and `analysis-output-validation.ts` (analysis JSON validation) so each module remains focused and under the 500-line ceiling.

## Structured Output Contract

- Analysis flows now use OpenAI-compatible structured output primitives (`response_format: { type: "json_schema", ... }`) in `chat_completions` mode.
- `response_format` is validated in request schemas and rejected for `responses` mode to avoid silent no-op behavior.
- Server-side analysis validation applies layered parsing (`JSON.parse` first, then `jsonrepair`) before schema validation retries; client-side analysis parsing still relies on standard `JSON.parse` after token stripping.

## Abuse Controls (Anonymous Visitors)

Because the endpoints are available to anonymous visitors, they are still callable by determined scripts. The goal here is to make abuse harder without adding third-party dependencies:

- Same-origin checks using `Origin` / `Referer` host allowlist (`williamcallahan.com` and `*.williamcallahan.com`).
- Token + cookie binding step (`/api/ai/token` → `/api/ai/chat/[feature]`).
- Per-IP rate limiting using `src/lib/rate-limiter.ts`.
- Server-side logging via `src/lib/utils/logger.ts`.
- Each chat pipeline allocates its existing message ID once, before execution. Analysis repair
  warnings and the terminal success, error, or cancellation record use that same ID; a conversation
  ID is not a request identity. Actual upstream cancellation is recorded as499 atINFO severity,
  never successful generation or an application-error alert. A started persisted analysis can
  outlive its disconnected viewer and records its real completion with that same ID. No prompt/body
  logging is added for correlation.

## Required Secret

- `AI_TOKEN_SIGNING_SECRET` (required for token issuance and verification)

Without this secret, the AI token/chat endpoints return a `503` configuration error.

## Terminal Chat Integration

The terminal UI uses the shared gateway via:

- Feature key: `terminal_chat` (maps to env overrides like `AI_TERMINAL_CHAT_OPENAI_BASE_URL`)
- Browser entrypoint: `src/lib/ai/openai-compatible/browser-client.ts` (`aiChat(feature, request)`)
- Server routes: `GET /api/ai/token` and `POST /api/ai/chat/[feature]`

If no per-feature variables are set for `terminal_chat`, it falls back to `AI_DEFAULT_*` and then safe built-in defaults (see `src/lib/ai/openai-compatible/feature-config.ts`).

## RAG Inventory Catalog

Terminal chat injects a full inventory catalog of repo-local and dynamic content so list questions can be answered from real data.

- `src/lib/ai/rag/inventory-context.ts` orchestrates inventory assembly.
- `src/lib/ai/rag/inventory-static.ts` builds sections from `data/*` and MDX metadata.
- `src/lib/ai/rag/inventory-dynamic.ts` builds sections from bookmarks, books, tags, AI analysis, and thoughts.
- `src/lib/ai/rag/inventory-format.ts` formats and token-bounds the catalog with explicit truncation markers.

## Upstream Queuing

All requests to `POST /api/ai/chat/[feature]` are queued by upstream target so we do not exceed provider concurrency limits.

- **Queue key:** `{upstreamUrl}::${primaryModel}` built by `buildUpstreamQueueKey(...)`, where `upstreamUrl` is mode-specific and `primaryModel` is the first model in the configured model list.
- **Max parallelism:** `AI_<FEATURE>_MAX_PARALLEL` (or `AI_DEFAULT_MAX_PARALLEL`), defaulting to `1`. Features resolving to the same queue key must configure the same value; conflicting capacity fails explicitly instead of mutating a live shared queue.
- **Priority:** request body `priority` (higher runs sooner). We use this to keep interactive terminal chat responsive while allowing background analyses to wait their turn.
- **UI feedback:** the route emits queue lifecycle events (`queued` / `queue` / `started`) plus model stream events (`message_start` / `message_delta` / `message_done`) and final `done`.

## Test Coverage

- `__tests__/api/ai/chat-rag-helpers.test.ts` covers retrieval query shaping, abort classification, and chat-route request validation.
- `__tests__/api/ai/upstream-pipeline-test-harness.ts` centralizes upstream-pipeline mock wiring and fixture builders for DRY test setup.
- `__tests__/api/ai/chat-upstream-pipeline-streaming.test.ts` checks queue mode selection, normalized stream events, and model-neutral gateway controls.
- `__tests__/api/ai/chat-upstream-pipeline-tools.test.ts` asserts tool-call rounds and deterministic search fallback behavior.
- `__tests__/api/ai/chat-upstream-pipeline-analysis-validation.test.ts` verifies JSON/schema retry paths, coercion, and fallback normalization for bookmark analysis.
- `__tests__/components/ui/terminal/commands.test.ts` confirms terminal one-shot flow against the SSE-only contract.
- `__tests__/lib/ai-openai-compatible.test.ts` exercises browser SSE parsing, OpenAI-compatible transport behavior, and analysis JSON parsing.
- `__tests__/api/ai/chat-analysis-finish-after-disconnect.test.ts` proves a started analysis becomes readable, with its cache tags revalidated inside `after()`, after the browser disconnects, and a still-queued one is dropped.
- `__tests__/lib/ai-harmony-sanitizer.test.ts` covers marker-based Harmony channel-control cleanup.
- `__tests__/lib/ai-openai-compatible-client-timeout.test.ts` verifies that cached clients do not own request policy: non-stream calls retain bounded retries while Chat and Responses streams receive one 180-second attempt.
