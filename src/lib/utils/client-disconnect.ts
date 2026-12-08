/**
 * Return true when an error carries Next.js's `ResponseAborted` marker anywhere
 * in its cause chain (explicit client response abort without ambiguity).
 */
export function isResponseAbortedError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !visited.has(current)) {
    visited.add(current);
    if (current instanceof Error && current.name === "ResponseAborted") {
      return true;
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * Return true when a failed request/stream reflects a disconnected client
 * (`requestSignal.aborted` or Next.js `ResponseAborted`), never upstream errors.
 */
export function isClientDisconnectError(error: unknown, requestSignal: AbortSignal): boolean {
  return requestSignal.aborted || isResponseAbortedError(error);
}
