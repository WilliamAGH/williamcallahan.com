/**
 * SSE Stream Handler for AI Chat
 *
 * Handles Server-Sent Events streaming for the AI chat route.
 * Extracted for [FN1] Small and [FN2] Single Responsibility compliance.
 *
 * @module api/ai/chat/sse-stream
 */

import "server-only";

import { NextResponse } from "next/server";

import type { SseStreamConfig, SseStreamResult } from "@/types/features/ai-chat";
import { isClientDisconnectError } from "@/lib/utils/client-disconnect";
import { SSE_RESPONSE_HEADERS, formatSseEvent } from "@/lib/utils/sse";
import { logSuccessfulChat, logFailedChat } from "./chat-helpers";
import { extractUpstreamErrorInfo, isAbortError, resolveErrorResponse } from "./upstream-error";

function isStreamClosedError(error: unknown, signal: AbortSignal): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof Error && error.message.includes("close")) ||
    isClientDisconnectError(error, signal)
  );
}

/**
 * Create the SSE streaming response and expose the run's completion, which can
 * settle after the response (and the client connection) has closed.
 */
export function createSseStreamResponse(config: SseStreamConfig): SseStreamResult {
  const {
    request,
    startTime,
    logContext,
    ragContextStatus,
    runUpstream,
    upstreamAbort,
    finishAfterDisconnect,
  } = config;
  const encoder = new TextEncoder();
  let completion: Promise<string | null> = Promise.resolve(null);
  let onStreamCancel: (() => void) | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let controllerClosed = false;

      /** Send an SSE event. Returns false if the event could not be delivered. */
      const safeSend = (event: string, data: unknown): boolean => {
        if (controllerClosed) return false;
        let encoded: Uint8Array | undefined;
        try {
          encoded = encoder.encode(formatSseEvent({ event, data }));
        } catch (serializationError) {
          // Serialization failure (e.g. circular ref) — treat as terminal ([RC0b])
          console.error(
            "[SSE] Failed to serialize event, closing stream:",
            event,
            serializationError,
          );
          controllerClosed = true;
        }
        if (!encoded) return false;
        try {
          controller.enqueue(encoded);
          return true;
        } catch (enqueueError) {
          // Terminal: controller is broken, prevent further sends ([RC0b])
          controllerClosed = true;
          if (isStreamClosedError(enqueueError, request.signal)) {
            console.debug("[SSE] Stream closed by client");
          } else {
            console.error("[SSE] Unexpected stream enqueue failure:", enqueueError);
          }
        }
        return false;
      };

      const safeClose = () => {
        if (controllerClosed) return;
        controllerClosed = true;
        try {
          controller.close();
        } catch (closeError) {
          // Race between abort handler and normal close — benign when already closed
          if (isStreamClosedError(closeError, request.signal)) {
            console.debug("[SSE] Stream already closed (race with abort handler)");
          } else {
            // Unexpected close failure is a controller state bug ([RC0b])
            console.error("[SSE] Unexpected stream close failure:", closeError);
          }
        }
      };

      const abortUpstreamOnDisconnect = () => {
        if (!finishAfterDisconnect) upstreamAbort.abort();
      };

      // Sends the first byte now, so nothing in between waits for the model to start.
      controller.enqueue(encoder.encode(": open\n\n"));

      // Each request runs its own upstream call. Never hand it to work shared between requests:
      // on Cloudflare Workers a call started by another request hangs once that request ends.
      const result = request.signal.aborted
        ? Promise.reject<string>(new DOMException("Request aborted", "AbortError"))
        : runUpstream((event) => {
            if (!safeSend(event.event, event.data) && !finishAfterDisconnect) {
              throw new DOMException("Client disconnected", "AbortError");
            }
          });

      completion = result.catch(() => null);

      onStreamCancel = () => {
        controllerClosed = true;
        abortUpstreamOnDisconnect();
      };

      request.signal.addEventListener(
        "abort",
        () => {
          safeClose();
          abortUpstreamOnDisconnect();
        },
        { once: true },
      );

      void result
        .then((assistantMessage) => {
          const durationMs = Date.now() - startTime;

          logSuccessfulChat(logContext, assistantMessage, durationMs);

          if (
            !safeSend("done", {
              message: assistantMessage,
              ...(ragContextStatus !== "not_applicable" && { ragContext: ragContextStatus }),
            })
          ) {
            console.warn("[SSE] Failed to deliver completion event to client");
          }
          safeClose();
          return undefined;
        })
        .catch((error: unknown) => {
          const durationMs = Date.now() - startTime;
          if (isAbortError(error)) {
            logFailedChat({
              ctx: logContext,
              errorMessage: "Request aborted",
              durationMs,
              statusCode: 499,
            });
            safeClose();
            return;
          }

          const responseError = resolveErrorResponse(error);
          const rawUpstream = extractUpstreamErrorInfo(error);

          logFailedChat({
            ctx: logContext,
            errorMessage: rawUpstream.message,
            durationMs,
            statusCode: responseError.status,
            upstreamStatus: rawUpstream.status,
            upstreamErrorCode: rawUpstream.code,
          });

          // Avoid the standalone word "error" in stdout debug lines so Loki's
          // detected_level does not tag a normal disconnect as a second error.
          const wasAlreadyClosed = controllerClosed || request.signal.aborted;
          if (wasAlreadyClosed) {
            console.debug("[SSE] Client disconnected before failure event delivery");
          } else if (
            !safeSend("error", {
              error: responseError.message,
              status: responseError.status,
              kind: responseError.kind,
            })
          ) {
            // safeSend already logs disconnects at debug and unexpected failures at error.
            console.debug("[SSE] Failure event delivery stopped after stream close");
          }
          safeClose();
        });
    },
    cancel() {
      onStreamCancel?.();
    },
  });

  const response = new NextResponse(stream, { status: 200, headers: SSE_RESPONSE_HEADERS });
  return { response, completion };
}
