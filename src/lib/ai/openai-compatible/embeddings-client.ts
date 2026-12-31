import {
  endpointCompatibleEmbeddingsRequestSchema,
  endpointCompatibleEmbeddingsResponseSchema,
} from "@/types/schemas/ai-openai-compatible";
import { buildOpenAiApiBaseUrl } from "@/lib/ai/openai-compatible/feature-config";
import { gatewayClientHostHeaders } from "@/lib/ai/openai-compatible/gateway-client-host.mjs";
import { fetchInference } from "./gateway-transport";
import { retryWithThrow } from "@/lib/utils/retry";
import type {
  EndpointCompatibleEmbeddingConfig,
  OpenAiCompatibleTier,
  OpenAiCompatibleWorkload,
} from "@/types/schemas/ai-openai-compatible";

const DEFAULT_TIMEOUT_MS = 30_000;
const HTTP_RATE_LIMITED = 429;
const HTTP_SERVER_ERROR_MIN = 500;
/**
 * Service time on the batch tier scales with total input size, so a fixed
 * timeout silently caps how much text a request may carry. Measured against
 * the configured endpoint with real bookmark prose: 32 768 chars in 8.5 s,
 * 131 072 in 32.5 s, 262 144 in 73.7 s — a linear ~3 400 chars/s. Budgeting
 * 2 000 chars/s keeps ~1.7x headroom over that measurement.
 */
const TIMEOUT_MS_PER_INPUT_CHAR = 0.5;
const RECOMMENDED_INPUT_TOKENS = 8_192;
const APPROXIMATE_CHARS_PER_TOKEN = 4;
const INPUT_CHUNK_CHAR_LIMIT = RECOMMENDED_INPUT_TOKENS * APPROXIMATE_CHARS_PER_TOKEN;
const ERROR_RESPONSE_BODY_CHAR_LIMIT = 512;

class EndpointCompatibleEmbeddingRequestError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
    responseSummary?: string,
    readonly shouldRetry?: boolean,
  ) {
    super(
      `[endpoint-compatible-embeddings] HTTP ${status} while embedding${responseSummary ? `: ${responseSummary}` : "."}`,
    );
    this.name = "EndpointCompatibleEmbeddingRequestError";
  }
}

function parseShouldRetryHeader(value: string | null): boolean | undefined {
  if (!value) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "false") return false;
  if (normalized === "true") return true;
  return undefined;
}

function summarizeErrorResponse(body: string): string | undefined {
  const normalized = body.replaceAll(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return normalized.length > ERROR_RESPONSE_BODY_CHAR_LIMIT
    ? `${normalized.slice(0, ERROR_RESPONSE_BODY_CHAR_LIMIT)}…`
    : normalized;
}

function parseRetryAfterMilliseconds(value: string | null): number | undefined {
  if (!value) return undefined;

  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  }

  const retryAt = Date.parse(trimmed);
  return Number.isNaN(retryAt) ? undefined : Math.max(retryAt - Date.now(), 0);
}

export function getEndpointCompatibleEmbeddingRetryAfterMilliseconds(
  error: unknown,
): number | undefined {
  return error instanceof EndpointCompatibleEmbeddingRequestError ? error.retryAfterMs : undefined;
}

/**
 * Request deadline for one embeddings call. An explicit caller value wins so
 * interactive search keeps its short bound; otherwise the deadline follows the
 * size of the payload actually being sent, never a fixed constant.
 */
export function resolveEndpointCompatibleEmbeddingTimeoutMs(
  input: readonly string[],
  explicitTimeoutMs?: number,
): number {
  if (typeof explicitTimeoutMs === "number" && Number.isFinite(explicitTimeoutMs)) {
    return explicitTimeoutMs;
  }
  const totalChars = input.reduce((total, text) => total + text.length, 0);
  return Math.max(DEFAULT_TIMEOUT_MS, Math.ceil(totalChars * TIMEOUT_MS_PER_INPUT_CHAR));
}

function isRetryableEmbeddingRequestError(error: unknown): boolean {
  if (error instanceof EndpointCompatibleEmbeddingRequestError) {
    if (error.shouldRetry === false) return false;
    return error.status === HTTP_RATE_LIMITED || error.status >= HTTP_SERVER_ERROR_MIN;
  }
  if (error instanceof DOMException) {
    return error.name === "TimeoutError";
  }
  return error instanceof TypeError;
}

function findChunkEnd(text: string, start: number, hardEnd: number): number {
  if (hardEnd >= text.length) return hardEnd;
  for (let index = hardEnd; index > start; index -= 1) {
    const char = text[index - 1];
    if (char && /\s/.test(char)) return index;
  }
  return hardEnd;
}

function splitEmbeddingInput(text: string): string[] {
  if (text.length <= INPUT_CHUNK_CHAR_LIMIT) return [text];

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    const hardEnd = Math.min(start + INPUT_CHUNK_CHAR_LIMIT, text.length);
    const end = findChunkEnd(text, start, hardEnd);
    const chunk = text.slice(start, end).trim();
    if (chunk.length > 0) chunks.push(chunk);
    start = end;
    while (start < text.length && /\s/.test(text.charAt(start))) start += 1;
  }
  return chunks;
}

function buildEmbeddingInputPlan(input: string[]): {
  input: string[];
  ranges: Array<[number, number]>;
} {
  const plannedInput: string[] = [];
  const ranges: Array<[number, number]> = [];

  for (const text of input) {
    const start = plannedInput.length;
    plannedInput.push(...splitEmbeddingInput(text));
    ranges.push([start, plannedInput.length]);
  }

  return { input: plannedInput, ranges };
}

function validateEmbeddingVector(
  embedding: number[],
  itemIndex: number,
  expectedWidth: number | undefined,
): number {
  if (embedding.length === 0) {
    throw new Error(`Embedding vector at index ${itemIndex} is empty.`);
  }
  if (expectedWidth !== undefined && embedding.length !== expectedWidth) {
    throw new Error(
      `Inconsistent embedding dimensions at index ${itemIndex}. Expected ${expectedWidth}, received ${embedding.length}.`,
    );
  }
  for (let i = 0; i < embedding.length; i += 1) {
    const value = embedding[i];
    if (value === undefined || !Number.isFinite(value)) {
      throw new TypeError(`Embedding at index ${itemIndex} contains non-finite value at ${i}.`);
    }
  }
  return embedding.length;
}

function orderResponseEmbeddings(
  data: Array<{ index: number; embedding: number[] }>,
  expectedCount: number,
): number[][] {
  const ordered: number[][] = [];
  for (const item of data) {
    if (item.index >= expectedCount || ordered[item.index]) {
      throw new Error(`Invalid embedding response index: ${item.index}.`);
    }
    ordered[item.index] = item.embedding;
  }
  const complete: number[][] = [];
  let expectedWidth: number | undefined;
  for (let index = 0; index < expectedCount; index += 1) {
    const embedding = ordered[index];
    if (!embedding) {
      throw new Error(
        `Embedding count mismatch. Expected ${expectedCount}, received ${data.length}.`,
      );
    }
    expectedWidth = validateEmbeddingVector(embedding, index, expectedWidth);
    complete.push(embedding);
  }
  return complete;
}

function poolChunkEmbeddings(embeddings: number[][]): number[] {
  const first = embeddings[0];
  if (!first) throw new Error("Cannot pool empty embedding chunks.");
  if (embeddings.length === 1) return first;

  const summed = Array.from({ length: first.length }, () => 0);
  for (const embedding of embeddings) {
    if (embedding.length !== first.length) {
      throw new Error("Cannot pool embedding chunks with different dimensions.");
    }
    for (let index = 0; index < embedding.length; index += 1) {
      const value = embedding[index];
      if (value === undefined || !Number.isFinite(value)) {
        throw new TypeError(`Embedding contains non-finite value at index ${index}.`);
      }
      const current = summed[index];
      if (current === undefined) {
        throw new Error(`Missing embedding accumulator at index ${index}.`);
      }
      summed[index] = current + value;
    }
  }

  let norm = 0;
  const averaged = summed.map((value) => {
    const average = value / embeddings.length;
    norm += average * average;
    return average;
  });
  const magnitude = Math.sqrt(norm);
  return magnitude > 0 ? averaged.map((value) => value / magnitude) : averaged;
}

export async function embedTextsWithEndpointCompatibleModel(args: {
  config: EndpointCompatibleEmbeddingConfig;
  input: string[];
  dimensions?: number;
  tier: OpenAiCompatibleTier;
  workload: OpenAiCompatibleWorkload;
  timeoutMs?: number;
  signal?: AbortSignal;
  retry?: {
    maxRetries: number;
    baseDelayMs: number;
    maxDelayMs: number;
  };
}): Promise<number[][]> {
  const parsedRequest = endpointCompatibleEmbeddingsRequestSchema.parse({
    model: args.config.model,
    input: args.input,
    dimensions: args.dimensions,
  });
  const plan = buildEmbeddingInputPlan(parsedRequest.input);
  const request = { ...parsedRequest, input: plan.input };

  const apiBaseUrl = buildOpenAiApiBaseUrl(args.config.baseUrl);
  const apiKey = args.config.apiKey.trim();
  if (!apiKey) {
    throw new Error("Endpoint-compatible embedding API key is required.");
  }

  const timeoutMs = resolveEndpointCompatibleEmbeddingTimeoutMs(request.input, args.timeoutMs);
  const requestEmbeddings = async (): Promise<number[][]> => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal = args.signal
      ? AbortSignal.any([args.signal, timeoutSignal])
      : timeoutSignal;
    const response = await fetchInference(`${apiBaseUrl}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Tier": args.tier,
        "X-User-ID": args.workload,
        "X-LGW-Caller-Budget-Ms": String(Math.ceil(timeoutMs)),
        ...gatewayClientHostHeaders(),
      },
      body: JSON.stringify(request),
      signal: requestSignal,
    });

    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMilliseconds(response.headers.get("Retry-After"));
      const shouldRetry = parseShouldRetryHeader(response.headers.get("x-should-retry"));
      const responseSummary = summarizeErrorResponse(await response.text());
      throw new EndpointCompatibleEmbeddingRequestError(
        response.status,
        retryAfterMs,
        responseSummary,
        shouldRetry,
      );
    }

    const parsedResponse = endpointCompatibleEmbeddingsResponseSchema.parse(await response.json());
    const embeddings = orderResponseEmbeddings(parsedResponse.data, plan.input.length);

    return plan.ranges.map(([start, end]) => poolChunkEmbeddings(embeddings.slice(start, end)));
  };

  const retry = args.retry;
  if (!retry) return requestEmbeddings();

  return retryWithThrow(requestEmbeddings, {
    maxRetries: retry.maxRetries,
    baseDelay: retry.baseDelayMs,
    maxBackoff: retry.maxDelayMs,
    jitter: true,
    isRetryable: (error) => {
      // A capped sleep would retry before the provider permits it. Preserve the
      // typed 429 so batch callers can checkpoint its full Retry-After instead.
      if (
        error instanceof EndpointCompatibleEmbeddingRequestError &&
        error.status === HTTP_RATE_LIMITED &&
        error.retryAfterMs !== undefined &&
        error.retryAfterMs > retry.maxDelayMs
      ) {
        return false;
      }
      return !args.signal?.aborted && isRetryableEmbeddingRequestError(error);
    },
    resolveDelay: (error, _attempt, fallbackDelayMs) =>
      getEndpointCompatibleEmbeddingRetryAfterMilliseconds(error) ?? fallbackDelayMs,
  });
}
