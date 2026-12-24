/**
 * Server-Sent Events wire format: writing events on the server and reading them in the browser.
 *
 * @module lib/utils/sse
 */

import type { SseMessage } from "@/types/lib";

/** `no-transform` stops a proxy from compressing, and so buffering, a stream that is still open. */
export const SSE_RESPONSE_HEADERS = {
  "Cache-Control": "no-store, no-transform",
  "Content-Type": "text/event-stream; charset=utf-8",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const satisfies HeadersInit;

/** Format a payload as an SSE event string */
export function formatSseEvent(args: { event: string; data: unknown }): string {
  return `event: ${args.event}\ndata: ${JSON.stringify(args.data)}\n\n`;
}

function parseSseMessage(raw: string): SseMessage | null {
  const lines = raw.split("\n");
  let event = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trimStart());
    }
  }

  const sseData = dataLines.join("\n").trim();
  if (!sseData) return null;
  return { event, data: sseData };
}

function normalizeSseLineEndings(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/**
 * Yields each message as it arrives, including a last one the server closed without a blank line.
 */
export async function* readSseMessages(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException("Request aborted", "AbortError");
      }

      const { value, done } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      const blocks = normalizeSseLineEndings(buffer + text).split("\n\n");
      buffer = done ? "" : (blocks.pop() ?? "");

      for (const block of blocks) {
        const message = parseSseMessage(block);
        if (message) yield message;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}
