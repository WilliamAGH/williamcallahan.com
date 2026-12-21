/**
 * Environment-Aware Logging Utility (Consolidated onto Canonical Structured Logger)
 *
 * Provides condensed structured logging in production and readable verbose
 * logging in development, delegating serialization and output routing to
 * `@/lib/utils/logger`.
 *
 * During test runs, output is suppressed by default to reduce noise.
 * Set VERBOSE_TEST_LOGS=true to enable logging in tests.
 *
 * @module lib/utils/env-logger
 */

import { getEnvironment } from "@/lib/config/environment";
import { createLogger, emitStructuredEvent, safeJsonStringify } from "@/lib/utils/logger";
import type { Environment } from "@/types/config";
import type { LogOptions } from "@/types/logging";

const STRING_TRUNCATE_LENGTH = 50;
const TITLE_PREVIEW_LENGTH = 30;
const ELLIPSIS = "...";

const isTestEnvironment =
  typeof process !== "undefined" &&
  (process.env.NODE_ENV === "test" || process.env.VITEST === "true" || process.env.TEST === "true");
const verboseTestLogsEnabled = process.env.VERBOSE_TEST_LOGS === "true";
const isSilentInTests = isTestEnvironment && !verboseTestLogsEnabled;

class EnvLogger {
  private readonly isDevelopment: boolean;
  private readonly environment: Environment;

  constructor() {
    this.environment = getEnvironment();
    this.isDevelopment =
      this.environment === "development" && (!isTestEnvironment || verboseTestLogsEnabled);
  }

  /**
   * Log a message with environment-aware formatting.
   * In production: Single structured JSON line with essential metadata.
   * In development: Detailed human-readable output.
   * In tests: Silent by default (set VERBOSE_TEST_LOGS=true to enable).
   */
  log(message: string, data?: unknown, options: LogOptions = {}): void {
    if (isSilentInTests) return;

    const { forceVerbose = false, context = {}, category } = options;
    const scopedLogger = createLogger(category ? { category } : {});
    const shouldBeVerbose = this.isDevelopment || forceVerbose;

    if (shouldBeVerbose && data !== undefined) {
      scopedLogger.info(
        message,
        typeof data === "object" && data !== null ? safeJsonStringify(data, 2) : data,
      );
      return;
    }

    const condensedData = this.condenseData(data);
    const hasContext = Object.keys(context).length > 0;
    if (condensedData || hasContext) {
      scopedLogger.info(message, {
        ...(condensedData ? { summary: condensedData } : {}),
        ...(hasContext ? { context } : {}),
      });
    } else {
      scopedLogger.info(message);
    }
  }

  /**
   * Log verbose details only in development (or when forceVerbose is true).
   */
  debug(message: string, data?: unknown, options: LogOptions = {}): void {
    if (isSilentInTests) return;

    const { forceVerbose = false, category } = options;
    if (!this.isDevelopment && !forceVerbose) return;

    const scopedLogger = createLogger(category ? { category } : {});
    if (data !== undefined) {
      scopedLogger.info(message, safeJsonStringify(data, 2));
    } else {
      scopedLogger.info(message);
    }
  }

  /**
   * Log a group of related messages.
   */
  group(
    summary: string,
    details: Array<{ message: string; data?: unknown }>,
    options: LogOptions = {},
  ): void {
    if (isSilentInTests) return;

    const { category } = options;
    const scopedLogger = createLogger(category ? { category } : {});

    if (this.isDevelopment) {
      scopedLogger.info(`========== ${summary.toUpperCase()} ==========`);
      for (const { message, data } of details) {
        if (data !== undefined) {
          scopedLogger.info(message, safeJsonStringify(data, 2));
        } else {
          scopedLogger.info(message);
        }
      }
      return;
    }

    const dataPoints = details
      .filter((d) => d.data !== undefined)
      .map((d) => this.condenseData(d.data))
      .filter(Boolean)
      .slice(0, 2);

    scopedLogger.info(`${summary} (${details.length} items)`, {
      count: details.length,
      ...(dataPoints.length > 0 ? { preview: dataPoints } : {}),
    });
  }

  /**
   * Log structured service call metadata.
   */
  service(
    serviceName: string,
    method: string,
    data?: Record<string, unknown>,
    result?: unknown,
  ): void {
    if (isSilentInTests) return;

    const scopedLogger = createLogger({ category: serviceName });
    if (this.isDevelopment) {
      scopedLogger.info(`${method} called`, {
        ...(data ? { options: data } : {}),
        ...(result !== undefined ? { result } : {}),
      });
      return;
    }

    const resultSummary = this.getResultSummary(result);
    scopedLogger.info(method, {
      ...(data ? { paramCount: Object.keys(data).length } : {}),
      ...(resultSummary ? { result: resultSummary } : {}),
    });
  }

  /**
   * Emit structured analytics/pageview telemetry.
   */
  analytics(data: Record<string, unknown>): void {
    if (isSilentInTests) return;

    emitStructuredEvent("info", {
      timestamp: new Date().toISOString(),
      type: "server_pageview",
      data,
    });
  }

  private condenseData(data: unknown): string {
    if (data === undefined || data === null) return "";

    if (typeof data === "string") {
      return data.length > STRING_TRUNCATE_LENGTH
        ? `${data.substring(0, STRING_TRUNCATE_LENGTH - ELLIPSIS.length)}${ELLIPSIS}`
        : data;
    }

    if (typeof data === "number" || typeof data === "boolean") {
      return String(data);
    }

    if (Array.isArray(data)) {
      return `[${data.length} items]`;
    }

    if (typeof data === "object") {
      const obj = data as { readonly [k: string]: unknown };
      const keys = Object.keys(obj);

      if ("id" in obj && "title" in obj) {
        const rawTitle = obj.title;
        const titleValue =
          rawTitle == null
            ? ""
            : typeof rawTitle === "string"
              ? rawTitle
              : typeof rawTitle === "number" || typeof rawTitle === "boolean"
                ? String(rawTitle)
                : safeJsonStringify(rawTitle);
        const title = titleValue.substring(0, TITLE_PREVIEW_LENGTH);
        return `id=${String(obj.id)}, title="${title}${titleValue.length > TITLE_PREVIEW_LENGTH ? ELLIPSIS : ""}"`;
      }

      if ("length" in obj) {
        return `length=${String(obj.length)}`;
      }

      return `{${keys.length} props}`;
    }

    return typeof data === "string" ? data : safeJsonStringify(data);
  }

  private getResultSummary(result: unknown): string {
    if (result === undefined || result === null) return "";
    if (Array.isArray(result)) return `${result.length} items`;

    if (typeof result === "object") {
      const obj = result as { readonly [k: string]: unknown };
      if ("length" in obj) return `${String(obj.length)} items`;
      if ("count" in obj) return `count=${String(obj.count)}`;
      return "success";
    }

    return this.condenseData(result);
  }
}

export const envLogger = new EnvLogger();

export const logDev = envLogger.debug.bind(envLogger);
export const logProd = envLogger.log.bind(envLogger);
export const logService = envLogger.service.bind(envLogger);
export const logGroup = envLogger.group.bind(envLogger);
export const logAnalytics = envLogger.analytics.bind(envLogger);
