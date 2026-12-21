/**
 * Debug Utility (Consolidated onto Canonical Structured Logger)
 *
 * Detects debug mode via `DEBUG=true` or `--debug` CLI flag and delegates
 * structured, request-context-aware output to `@/lib/utils/logger`.
 *
 * @module lib/utils/debug
 */

import logger from "./logger";

const runtimeProcess =
  typeof globalThis === "object" && "process" in globalThis ? globalThis.process : undefined;
const hasDebugFlag =
  runtimeProcess && Array.isArray(runtimeProcess.argv)
    ? runtimeProcess.argv.includes("--debug")
    : false;
const debugEnvValue = runtimeProcess?.env?.DEBUG;

export const isDebug = debugEnvValue === "true" || hasDebugFlag;

function isDebugEnabled(): boolean {
  const currentDebugEnv = typeof process !== "undefined" ? process.env?.DEBUG : debugEnvValue;
  return currentDebugEnv === "true" || hasDebugFlag;
}

function normalizeDebugArgs(args: unknown[]): { message: string; rest: unknown[] } {
  if (args.length === 0) return { message: "", rest: [] };
  const [first, ...rest] = args;
  if (typeof first === "string") return { message: first, rest };
  return { message: "", rest: args };
}

/**
 * Debug logging function - only logs when debug mode is enabled.
 */
export function debug(...args: unknown[]): void {
  if (!isDebugEnabled()) return;
  const { message, rest } = normalizeDebugArgs(args);
  logger.debug(message, ...rest);
}

/**
 * Debug warning function - only logs when debug mode is enabled.
 */
export function debugWarn(...args: unknown[]): void {
  if (!isDebugEnabled()) return;
  const { message, rest } = normalizeDebugArgs(args);
  logger.warn(message, ...rest);
}

/**
 * Debug error function - only logs when debug mode is enabled.
 */
export function debugError(...args: unknown[]): void {
  if (!isDebugEnabled()) return;
  const { message, rest } = normalizeDebugArgs(args);
  logger.error(message, ...rest);
}

/**
 * Unified debug logger with leveled output.
 */
export function debugLog(
  message: string,
  level: "info" | "warn" | "error" = "info",
  meta?: unknown,
): void {
  const payload = meta !== undefined ? [message, meta] : [message];
  switch (level) {
    case "warn":
      debugWarn(...payload);
      break;
    case "error":
      debugError(...payload);
      break;
    default:
      debug(...payload);
  }
}
