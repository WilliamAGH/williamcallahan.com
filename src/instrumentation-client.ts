/**
 * Client-side Sentry configuration
 *
 * Initializes error tracking and performance monitoring for browser sessions
 * @see https://docs.sentry.io/platforms/javascript/guides/nextjs/
 */

import * as Sentry from "@sentry/nextjs";

const NON_CRITICAL_ERROR_PATTERNS = [
  'can\'t redefine non-configurable property "ethereum"',
  "Load failed",
];

const CLIENT_NOISE_ERROR_PATTERNS = [
  "runtime.sendMessage",
  "Tab not found",
  "chrome.runtime",
  "browser.runtime",
  "Extension context invalidated",
  "moz-extension://",
  "chrome-extension://",
  "script error",
  "Non-Error promise rejection captured",
  "Event `Event` (type=error) captured as promise rejection",
  "feature named `pageContext` was not found",
  "The WKWebView was deallocated before the message was delivered",
  "ReportingObserver [deprecation]",
  ...NON_CRITICAL_ERROR_PATTERNS,
];

/**
 * Determines if an error should be filtered out based on non-actionable client noise
 * @param errorMessage - The error message to check
 * @returns true if the error should be filtered out, false otherwise
 */
export function shouldFilterError(errorMessage: unknown): boolean {
  if (typeof errorMessage !== "string") {
    return false;
  }
  const normalizedMessage = errorMessage.toLowerCase();
  for (const pattern of CLIENT_NOISE_ERROR_PATTERNS) {
    if (normalizedMessage.includes(pattern.toLowerCase())) {
      return true;
    }
  }

  // Special case for generic extension errors
  if (normalizedMessage.includes("extension") && normalizedMessage.includes("not found")) {
    return true;
  }

  return false;
}

import { resolveSentryEnvironment } from "@/lib/sentry/resolve-environment";

// Only initialize Sentry in production to prevent development console noise
if (process.env.NODE_ENV === "production") {
  Sentry.init({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    tunnel: "/api/tunnel",
    environment: resolveSentryEnvironment(),

    // Associate errors with the correct source map
    release: process.env.NEXT_PUBLIC_GIT_HASH || process.env.NEXT_PUBLIC_APP_VERSION,

    // Integrations for comprehensive error tracking and performance monitoring
    integrations: [
      // Format Zod validation errors for better readability in Sentry
      // Flattens nested paths and provides structured issue display
      Sentry.zodErrorsIntegration({
        limit: 10, // Max issues to inline per error
        saveZodIssuesAsAttachment: false, // Keep payload size reasonable
      }),

      // Capture additional error properties including error.cause chain
      // Essential for debugging errors with nested causes
      Sentry.extraErrorDataIntegration({
        depth: 3, // Capture up to 3 levels of nested data
        captureErrorCause: true, // Capture Error.cause for chained errors
      }),

      // Capture failed HTTP requests (5xx errors) as Sentry events
      // Targets internal API routes to avoid noise from external failures
      Sentry.httpClientIntegration({
        failedRequestStatusCodes: [[500, 599]], // Server errors only
        failedRequestTargets: [/\/api\//], // Only internal API routes
      }),

      // Next.js-specific browser tracing for performance monitoring
      // Captures page loads, navigations, and Web Vitals
      Sentry.browserTracingIntegration({
        enableInp: true, // Interaction to Next Paint
        enableLongTask: true, // Long task detection
        enableLongAnimationFrame: true, // Long animation frame detection
      }),

      // Capture actionable browser reports without filing non-actionable deprecation noise
      Sentry.reportingObserverIntegration({
        types: ["crash", "intervention"],
      }),
    ],

    // Production sample rates (0.25 = 25% of transactions to avoid Sentry rate limits)
    tracesSampleRate: 0.25,
    replaysSessionSampleRate: 0.1,
    replaysOnErrorSampleRate: 1.0, // applied by the recorder loadSessionReplay adds

    // Setting this option to true will print useful information to the console while you're setting up Sentry.
    debug: false,

    ignoreErrors: CLIENT_NOISE_ERROR_PATTERNS,

    // Filter out known browser and WebView noise before events are sent
    beforeSend(event) {
      const exceptionValues = event.exception?.values;
      const exceptionMessages = exceptionValues
        ? exceptionValues.flatMap(({ type, value }) => [type, value])
        : [];
      const messages = [event.message, ...exceptionMessages];

      return messages.some(shouldFilterError) ? null : event;
    },
  });

  // The session recorder is the largest optional part of Sentry, so it loads after the page.
  if (document.readyState === "complete") loadSessionReplay();
  else window.addEventListener("load", loadSessionReplay, { once: true });
}

function loadSessionReplay(): void {
  import("@sentry/replay")
    .then(({ replayIntegration }) => Sentry.addIntegration(replayIntegration()))
    .catch((error: unknown) => {
      // Expected when a visitor leaves early or blocks trackers; error reporting still works.
      console.warn("[Sentry] Session replay did not load:", error);
    });
}

const matchesNonCriticalPattern = (message: string | undefined): boolean => {
  if (!message) {
    return false;
  }

  const normalized = message.toLowerCase();
  return NON_CRITICAL_ERROR_PATTERNS.some((pattern) => normalized.includes(pattern.toLowerCase()));
};

if (typeof window !== "undefined") {
  window.addEventListener(
    "error",
    (event) => {
      if (matchesNonCriticalPattern(event.message)) {
        event.preventDefault();
      }
    },
    true,
  );

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason as unknown;
    const message =
      typeof reason === "string"
        ? reason
        : reason && typeof reason === "object" && "message" in reason
          ? String((reason as { message?: unknown }).message)
          : "";

    if (matchesNonCriticalPattern(message)) {
      event.preventDefault();
    }
  });
}

/**
 * Captures router transition start events for performance monitoring
 * Re-exported from Sentry for use in application code
 * Returns no-op function in development
 */
export const onRouterTransitionStart =
  process.env.NODE_ENV === "production" ? Sentry.captureRouterTransitionStart : () => {};

/**
 * Dev-only console noise filter
 * Suppress React-server warning: "Single item size exceeds maxSize" which is
 * harmless and triggered when serialized RSC payload > 16 KB. This keeps the
 * developer console readable without affecting production builds.
 */
if (process.env.NODE_ENV !== "production") {
  const ORIGINAL_WARN = console.warn.bind(console);

  console.warn = (...args: unknown[]): void => {
    const firstArg = args[0];
    if (typeof firstArg === "string" && firstArg.includes("Single item size exceeds maxSize")) {
      // Silently ignore this dev-only warning
      return;
    }
    ORIGINAL_WARN(...args);
  };
}
