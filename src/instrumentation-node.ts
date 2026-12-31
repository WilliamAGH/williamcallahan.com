// Node-only instrumentation logic extracted to keep Edge bundle free of unsupported APIs.
// This file MUST NOT be imported in the Edge runtime – `instrumentation.ts` loads it
// dynamically only when running inside the Node.js runtime.

// Indicate this module should be evaluated only in the Node.js runtime so Turbopack skips Edge bundling.
export const runtime = "nodejs";

// Singleton guard to prevent duplicate registration during Next.js HMR in development
declare global {
  var INSTRUMENTATION_NODE_INSTALLED: boolean | undefined;
}

// Canonical Sentry environment resolver — shared across Node, Edge, and Client.
// See src/lib/sentry/resolve-environment.ts for documentation.
// Dynamic import is used in register() to keep this module side-effect-free.

import { isCloudflareWorkerRuntime } from "@/lib/utils/cloudflare-runtime";

export async function register(): Promise<void> {
  if (isCloudflareWorkerRuntime()) return;
  const releaseVersion =
    process.env.SENTRY_RELEASE ||
    process.env.NEXT_PUBLIC_GIT_HASH ||
    process.env.NEXT_PUBLIC_APP_VERSION;
  const phaseKey = "NEXT_PHASE";
  const isBuildPhase = process.env[phaseKey] === "phase-production-build";
  if (isBuildPhase) return;

  // If we've already registered in this process (e.g., due to HMR), skip re-registering
  if (globalThis.INSTRUMENTATION_NODE_INSTALLED) return;
  globalThis.INSTRUMENTATION_NODE_INSTALLED = true;

  /** ------------------------------------------------------------------
   * Configure Node core behaviors & diagnostics
   * ------------------------------------------------------------------ */
  try {
    // Dynamically import to keep Edge bundle clean and maintain type safety
    const events = await import("node:events");
    const EventEmitter = events.EventEmitter || events.default;
    if (EventEmitter && typeof EventEmitter.defaultMaxListeners === "number") {
      EventEmitter.defaultMaxListeners = 25;
    }
  } catch {
    /* ignore failed EventEmitter tweak */
  }

  /** Sentry (Node) **/
  const sentryDsn = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim();
  if (process.env.NODE_ENV === "production" && sentryDsn) {
    const Sentry = await import("@sentry/nextjs");
    // Ref: @sentry/nextjs 10.27.0 server/index.js:111 — SDK defaults environment to
    // SENTRY_ENVIRONMENT || VERCEL_ENV || NODE_ENV. We override with a deployment-
    // specific name derived from NEXT_PUBLIC_SITE_URL so Sentry issues distinguish
    // alpha/dev/production deployments instead of showing a generic "production".
    const { resolveSentryEnvironment } = await import("@/lib/sentry/resolve-environment");
    Sentry.init({
      dsn: sentryDsn,
      release: releaseVersion,
      environment: resolveSentryEnvironment(),
      // Next.js 16 cache components can throw `next-prerender-crypto` when
      // OpenTelemetry detectors call random UUID APIs during static route rendering.
      // Keep Sentry error reporting enabled while disabling OTel auto-setup.
      skipOpenTelemetrySetup: true,
      tracesSampleRate: 0.25,

      // Server-side integrations for enhanced error context
      integrations: [
        // Format Zod validation errors for better readability
        Sentry.zodErrorsIntegration({ limit: 10 }),

        // Capture error.cause chain for debugging nested errors
        Sentry.extraErrorDataIntegration({ depth: 3, captureErrorCause: true }),

        // Deduplicate identical errors to reduce noise
        Sentry.dedupeIntegration(),
      ],
    });

    const { registerShutdownCleanup } = await import("@/lib/server/shutdown-cleanup");
    registerShutdownCleanup("sentry:node", async () => {
      await Sentry.flush(2000);
    });
  }

  /** Opt-in OTLP/HTTP JSON export (Node-only; disabled when endpoints are unset) **/
  if (
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() ||
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT?.trim()
  ) {
    const { installOtlpExporter } = await import("@/lib/observability/otlp-exporter.server");
    installOtlpExporter();
  }

  /** Image manifest warm-up **/
  try {
    const { loadImageManifests } = await import("@/lib/image-handling/image-manifest-loader");
    await loadImageManifests();
  } catch (error) {
    console.warn(
      "[Instrumentation] Failed to warm image manifests at startup; production runtime will use logo fallbacks until warm-up succeeds.",
      error,
    );
  }

  /**
   * Dev-only console noise filter for server warnings produced by Next.js
   * Example: "⚠ You are using an experimental edge runtime, the API might change."
   */
  if (process.env.NODE_ENV !== "production") {
    const ORIGINAL_WARN = console.warn.bind(console);

    console.warn = (...args: unknown[]): void => {
      const firstArg = args[0];
      if (typeof firstArg === "string" && firstArg.includes("experimental edge runtime")) {
        // Suppress this specific warning
        return;
      }
      ORIGINAL_WARN(...args);
    };
  }

  if (process.env.NODE_ENV !== "production") return;

  // Read the runtime origin; Next.js inlines direct NEXT_PUBLIC_ references at build time.
  const { NEXT_PUBLIC_SITE_URL: siteUrl } = process.env;
  if (
    process.env.RUNNING_IN_DOCKER === "true" &&
    URL.parse(siteUrl ?? "")?.origin === "https://dev.williamcallahan.com"
  ) {
    const { startDevelopmentMemorySampler } =
      await import("@/lib/server/development-memory-sampler");
    startDevelopmentMemorySampler();
  }

  try {
    const bookmarksModule = await import("@/lib/bookmarks/refresh-logic.server");
    bookmarksModule.initializeBookmarksDataAccess?.();
  } catch {
    /* ignore bookmark preload failure */
  }
}

// DO NOT call register() immediately - it should only be invoked by the
// instrumentation hook in src/instrumentation.ts after the dynamic import.
