/**
 * Cloudflare Workers Server Sentry Surface
 *
 * Replaces `@sentry/nextjs`'s Node-only SDK (which relies on `require-in-the-middle`,
 * `@opentelemetry/instrumentation`, and `createRequire(__filename)`) on the server
 * bundle under `OPEN_NEXT_BUILD=1`. Browser client bundles retain the full
 * `@sentry/nextjs` SDK; Node/Docker and scheduler runtimes remain untouched.
 *
 * @module lib/sentry/workers-sentry
 */

export function init(): void {
  // Workers errors flow to Cloudflare Workers Observability via structured stderr logs.
}

export function captureException(error: unknown, context?: object): string {
  console.error("[WorkersSentry] Exception:", error, context ?? "");
  return "";
}

export function captureMessage(message: string, context?: object): string {
  console.warn("[WorkersSentry] Message:", message, context ?? "");
  return "";
}

export function captureRequestError(error: unknown, request: object, context: object): void {
  console.error("[WorkersSentry] Request error:", error, { request, context });
}

export function setContext(_name: string, _context: object | null): void {
  // No-op on Workers server surface.
}

export async function flush(_timeoutMs?: number): Promise<boolean> {
  return true;
}

export function zodErrorsIntegration(_options?: object): object {
  return {};
}

export function extraErrorDataIntegration(_options?: object): object {
  return {};
}

export function dedupeIntegration(): object {
  return {};
}
