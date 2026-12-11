/**
 * Upstream Error Mapping
 *
 * Maps OpenAI-compatible upstream errors to client-facing HTTP responses.
 * Auth failures and rate limits become 503 to avoid leaking upstream topology.
 *
 * @module api/ai/chat/upstream-error
 */

import "server-only";

import { APIConnectionTimeoutError } from "openai";
import type { StreamStartMeta } from "@/types/features/ai-chat";
import type { AiUpstreamApiMode } from "@/types/schemas/ai-openai-compatible";
import type {
  AiChatModelStreamUpdate,
  AiChatStreamErrorKind,
} from "@/types/schemas/ai-openai-compatible-client";

/** Upstream error message pattern for model-load failures (single source of truth). */
export const MODEL_LOAD_FAILURE_PATTERN = "Failed to load model";

/** Gateway error code for explicit reasoning intent no candidate provider can preserve
 *  (deterministic, non-retryable; single source of truth). */
export const UNPRESERVABLE_REASONING_INTENT_PATTERN = "unpreservable_reasoning_intent";

/** Error code for upstream analysis responses that fail parsing or schema validation. */
export const ANALYSIS_OUTPUT_VALIDATION_ERROR_CODE = "analysis_output_validation_failed";

/** HTTP status codes for upstream error mapping */
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_RATE_LIMITED = 429;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNPROCESSABLE_ENTITY = 422;
const HTTP_BAD_GATEWAY = 502;

/** Typed error thrown when all bounded analysis repair attempts fail validation. */
export class AnalysisOutputValidationError extends Error {
  readonly code = ANALYSIS_OUTPUT_VALIDATION_ERROR_CODE;
  readonly statusCode = HTTP_BAD_GATEWAY;

  constructor(message: string) {
    super(message);
    this.name = "AnalysisOutputValidationError";
  }
}

/** Check whether an upstream error indicates the requested model could not be loaded. */
export function isModelLoadFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(MODEL_LOAD_FAILURE_PATTERN);
}

/** Check whether an error is a connection timeout from the upstream AI service. */
export function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof APIConnectionTimeoutError) return true;
  const msg = error.message.toLowerCase();
  return msg.includes("timed out") || msg.includes("timeout");
}

/** Check whether an error is an AbortError (request cancelled by client). */
export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

/** Format error message for response (sanitized in production) */
export function formatErrorMessage(error: unknown): string {
  const errorMessage = error instanceof Error ? error.message : String(error);
  return process.env.NODE_ENV === "production"
    ? "Upstream AI service error"
    : `Upstream AI service error: ${errorMessage}`;
}

/** Extract unsanitized upstream status, error code, and single-line message for server logs. */
export function extractUpstreamErrorInfo(error: unknown): {
  status?: number;
  code?: string;
  message: string;
} {
  let status: number | undefined;
  let code: string | undefined;
  const visited = new Set<unknown>();
  let current: unknown = error;

  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (
      status === undefined &&
      "status" in current &&
      typeof (current as { status?: unknown }).status === "number" &&
      Number.isInteger((current as { status: number }).status)
    ) {
      status = (current as { status: number }).status;
    }
    if (code === undefined) {
      const directCode = "code" in current ? (current as { code?: unknown }).code : undefined;
      const nestedError = "error" in current ? (current as { error?: unknown }).error : undefined;
      const nestedCode =
        typeof nestedError === "object" && nestedError !== null && "code" in nestedError
          ? (nestedError as { code?: unknown }).code
          : undefined;
      const candidate = typeof directCode === "string" ? directCode : nestedCode;
      if (typeof candidate === "string") {
        const sanitized = candidate
          .replaceAll(/[\r\n]+/g, " ")
          .replaceAll('"', "'")
          .trim();
        if (sanitized.length > 0) code = sanitized;
      }
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const singleLineMessage = rawMessage
    .replaceAll(/[\r\n]+/g, " ")
    .replaceAll('"', "'")
    .trim();
  return {
    ...(status !== undefined && { status }),
    ...(code !== undefined && { code }),
    message: singleLineMessage || "Unknown upstream error",
  };
}

/** Map upstream error to client-facing status + message + semantic kind.
 *  Auth failures (401/403) and rate limits (429) become 503 to avoid
 *  leaking upstream topology to the browser. Gateway 422
 *  `unpreservable_reasoning_intent` passes through as a non-retryable 422. */
export function resolveErrorResponse(error: unknown): {
  status: number;
  message: string;
  kind: AiChatStreamErrorKind;
} {
  if (error instanceof AnalysisOutputValidationError) {
    return {
      status: error.statusCode,
      kind: "upstream",
      message: `${formatErrorMessage(error)}. Please try again.`,
    };
  }

  if (isTimeoutError(error)) {
    return {
      status: 504,
      kind: "timeout",
      message: "The AI service took too long to respond. Please try again.",
    };
  }

  const baseMessage = formatErrorMessage(error);
  if (!error || typeof error !== "object") {
    return {
      status: HTTP_BAD_GATEWAY,
      kind: "upstream",
      message: `${baseMessage}. Please try again.`,
    };
  }

  const maybeStatus = "status" in error ? error.status : undefined;
  const status = typeof maybeStatus === "number" ? maybeStatus : HTTP_BAD_GATEWAY;
  const message = error instanceof Error ? error.message : baseMessage;

  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
    return { status: 503, kind: "auth", message: "AI upstream authentication failed" };
  }
  if (status === HTTP_RATE_LIMITED) {
    return {
      status: 503,
      kind: "rate_limit",
      message: "AI upstream rate limit exceeded. Please try again shortly.",
    };
  }
  if (status === HTTP_BAD_REQUEST && message.includes(MODEL_LOAD_FAILURE_PATTERN)) {
    return {
      status: 503,
      kind: "model_unavailable",
      message: "AI upstream model is currently unavailable",
    };
  }
  if (
    status === HTTP_UNPROCESSABLE_ENTITY &&
    message.includes(UNPRESERVABLE_REASONING_INTENT_PATTERN)
  ) {
    return {
      status: HTTP_UNPROCESSABLE_ENTITY,
      kind: "reasoning_unpreservable",
      message:
        "The requested reasoning effort cannot be preserved for this model. Retrying the same request cannot succeed; change the reasoning effort or model first.",
    };
  }

  return {
    status: HTTP_BAD_GATEWAY,
    kind: "upstream",
    message: `${baseMessage}. Please try again.`,
  };
}

/** Emit start/delta events after a turn resolves with final content. */
export function emitDeferredContentEvents(params: {
  text: string;
  startMeta: StreamStartMeta | null;
  apiMode: AiUpstreamApiMode;
  onStreamEvent: (event: AiChatModelStreamUpdate) => void;
  includeStartEvent?: boolean;
}): void {
  const { text, startMeta, apiMode, onStreamEvent, includeStartEvent = true } = params;
  if (startMeta && includeStartEvent) {
    onStreamEvent({
      event: "message_start",
      data: { id: startMeta.id, model: startMeta.model, apiMode },
    });
  }
  onStreamEvent({ event: "message_delta", data: { delta: text } });
}
