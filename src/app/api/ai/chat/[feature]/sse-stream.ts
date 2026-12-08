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
import { logSuccessfulChat, logFailedChat } from "./chat-helpers";
import { isAbortError, resolveErrorResponse } from "./upstream-error";

/** Format an SSE event as a string ready for `TextEncoder.encode`. */
export function formatSseEvent(args: { event: string; data: unknown }): string {
  return `event: ${args.event}\ndata: ${JSON.stringify(args.data)}\n\n`;
}

/**
 * Create the SSE streaming response and expose the run's completion, which can
 * settle after the response (and the client connection) has closed.
 */
export function createSseStreamResponse(config: SseStreamConfig): SseStreamResult {
  const {
    request,
    queue,
    priority,
    startTime,
    logContext,
    ragContextStatus,
    runUpstream,
    upstreamAbort,
    finishAfterDisconnect,
  } = config;
  const encoder = new TextEncoder();
  let completion: Promise<string | null> = Promise.resolve(null);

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
          const isClientDisconnect =
            enqueueError instanceof TypeError ||
            (enqueueError instanceof Error && enqueueError.message.includes("close")) ||
            isClientDisconnectError(enqueueError, request.signal);
          if (isClientDisconnect) {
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
          const isAlreadyClosed =
            closeError instanceof TypeError ||
            (closeError instanceof Error && closeError.message.includes("close")) ||
            isClientDisconnectError(closeError, request.signal);
          if (isAlreadyClosed) {
            console.debug("[SSE] Stream already closed (race with abort handler)");
          } else {
            // Unexpected close failure is a controller state bug ([RC0b])
            console.error("[SSE] Unexpected stream close failure:", closeError);
          }
        }
      };

      // A disconnect always drops a request still waiting in the queue. Once the
      // upstream has started, an analysis keeps running (holding its queue slot)
      // so its validated result is persisted; other features stop with the client.
      let upstreamStarted = false;
      const abortUpstreamOnDisconnect = () => {
        if (finishAfterDisconnect && upstreamStarted) return;
        upstreamAbort.abort();
      };
      if (request.signal.aborted) abortUpstreamOnDisconnect();

      const enqueuedAtMs = Date.now();
      const task = queue.enqueue({
        priority,
        signal: upstreamAbort.signal,
        run: () => {
          upstreamStarted = true;
          return runUpstream((event) => {
            if (!safeSend(event.event, event.data) && !finishAfterDisconnect) {
              throw new DOMException("Client disconnected", "AbortError");
            }
          });
        },
      });

      completion = task.result.then(
        (assistantMessage) => assistantMessage,
        () => null,
      );

      const initialPosition = queue.getPosition(task.id);
      safeSend("queued", initialPosition);

      const intervalMs = 350;
      const interval = setInterval(() => {
        const position = queue.getPosition(task.id);
        if (!position.inQueue) return;
        safeSend("queue", position);
      }, intervalMs);

      request.signal.addEventListener(
        "abort",
        () => {
          clearInterval(interval);
          safeClose();
          abortUpstreamOnDisconnect();
        },
        { once: true },
      );

      let sseStartedAtMs: number | undefined;

      void task.started
        .then(() => {
          sseStartedAtMs = Date.now();
          clearInterval(interval);
          safeSend("started", {
            ...queue.snapshot,
            queueWaitMs: sseStartedAtMs - enqueuedAtMs,
          });
          return undefined;
        })
        .catch((startError: unknown) => {
          clearInterval(interval);
          if (isAbortError(startError)) {
            console.debug("[SSE] Task start aborted by client");
          } else {
            console.warn("[SSE] Task start failed:", startError);
          }
        });

      void task.result
        .then((assistantMessage) => {
          const durationMs = Date.now() - startTime;
          const queueWaitMs = sseStartedAtMs ? sseStartedAtMs - enqueuedAtMs : 0;

          logSuccessfulChat(logContext, assistantMessage, durationMs, queueWaitMs);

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
          const queueWaitMs = sseStartedAtMs ? sseStartedAtMs - enqueuedAtMs : 0;
          if (isAbortError(error)) {
            logFailedChat({
              ctx: logContext,
              errorMessage: "Request aborted",
              durationMs,
              queueWaitMs,
              statusCode: 499,
            });
            safeClose();
            return;
          }

          const responseError = resolveErrorResponse(error);

          logFailedChat({
            ctx: logContext,
            errorMessage: responseError.message,
            durationMs,
            queueWaitMs,
            statusCode: responseError.status,
          });

          const wasAlreadyClosed = controllerClosed || request.signal.aborted;
          if (wasAlreadyClosed) {
            console.debug("[SSE] Client disconnected before error event delivery");
          } else if (
            !safeSend("error", {
              error: responseError.message,
              status: responseError.status,
              kind: responseError.kind,
            })
          ) {
            // Controller was open when checked above, so failing to enqueue is an
            // unexpected delivery failure rather than a pre-existing client close.
            console.error("[SSE] Failed to deliver error event to client:", {
              error: responseError.message,
              status: responseError.status,
              kind: responseError.kind,
            });
          }
          safeClose();
        })
        .finally(() => {
          clearInterval(interval);
        });
    },
  });

  const headers: HeadersInit = {
    "Cache-Control": "no-store, no-transform",
    "Content-Type": "text/event-stream; charset=utf-8",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  };

  return { response: new NextResponse(stream, { status: 200, headers }), completion };
}
