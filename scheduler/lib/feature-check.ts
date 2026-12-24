/**
 * Live Feature Check
 *
 * Asks the public site one search and one chat question, the way a visitor's browser does. The
 * uptime probe only proves the site answers; this proves the two features that depend on outside
 * AI services do. Alerting watches for the "passed" lines, so a failed check and a scheduler that
 * stopped running both raise the alert.
 *
 * @module scheduler/feature-check
 */

import { NEXT_PUBLIC_SITE_URL } from "@/lib/constants/client";
import { getMonotonicTime } from "@/lib/utils";
import logger from "@/lib/utils/logger";
import { readSseMessages } from "@/lib/utils/sse";
import {
  aiChatResponseSchema,
  aiTokenResponseSchema,
} from "@/types/schemas/ai-openai-compatible-client";
import { searchResultsSchema } from "@/types/schemas/search";
import { z } from "zod/v4";

const CHECK_TIMEOUT_MS = 60_000;

/** Identifies these requests in the site's chat log. */
const USER_AGENT = "williamcallahan-feature-check/1.0";

/**
 * Shares no word with the site's content, so only the embedding half of search can answer it.
 * Word matches alone would hide a broken embedding service.
 */
const MEANING_ONLY_QUERY = "nurturing houseplants";

const searchResponseSchema = z.object({ results: searchResultsSchema });

async function fetchOk(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Origin", NEXT_PUBLIC_SITE_URL);
  headers.set("User-Agent", USER_AGENT);
  const response = await fetch(new URL(path, NEXT_PUBLIC_SITE_URL), { ...init, headers });
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response;
}

async function checkSearch(signal: AbortSignal): Promise<void> {
  const query = new URLSearchParams({ q: MEANING_ONLY_QUERY });
  const response = await fetchOk(`/api/search/all?${query}`, { signal });
  const { results } = searchResponseSchema.parse(await response.json());
  if (results.length === 0) throw new Error("search returned no results");
}

async function checkChat(signal: AbortSignal): Promise<void> {
  const tokenResponse = await fetchOk("/api/ai/token", { signal });
  const { token } = aiTokenResponseSchema.parse(await tokenResponse.json());
  const cookie = tokenResponse.headers
    .getSetCookie()
    .map((setCookie) => setCookie.split(";", 1)[0])
    .join("; ");

  const response = await fetchOk("/api/ai/chat/terminal_chat", {
    method: "POST",
    headers: {
      Accept: "text/event-stream",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }] }),
    signal,
  });
  if (!response.body) throw new Error("chat answered without a body");

  for await (const { event, data } of readSseMessages(response.body, signal)) {
    if (event === "error") throw new Error(`chat failed: ${data}`);
    if (event !== "done") continue;
    const { message } = aiChatResponseSchema.parse(JSON.parse(data));
    if (!message.trim()) throw new Error("chat answered with an empty message");
    return;
  }
  throw new Error("chat ended before its answer was complete");
}

const FEATURE_CHECKS = { search: checkSearch, chat: checkChat } as const;

/** Run every check and log one line for each. Never rejects: a failure is this job's result. */
export async function runFeatureChecks(): Promise<void> {
  await Promise.all(
    Object.entries(FEATURE_CHECKS).map(async ([feature, check]) => {
      const startedAt = getMonotonicTime();
      try {
        await check(AbortSignal.timeout(CHECK_TIMEOUT_MS));
        const elapsedMs = Math.round(getMonotonicTime() - startedAt);
        console.log(`[FeatureCheck] ${feature} passed in ${elapsedMs}ms`);
      } catch (error) {
        logger.warn(`[FeatureCheck] ${feature} failed:`, error);
      }
    }),
  );
}
