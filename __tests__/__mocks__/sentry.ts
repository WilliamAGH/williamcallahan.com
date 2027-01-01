/**
 * Mock for @sentry/nextjs in Vitest tests
 */
import { vi, type Mock } from "vitest";
import type * as Sentry from "@sentry/nextjs";

interface ScopeContext {
  setTag: Mock<Sentry.Scope["setTag"]>;
  setLevel: Mock<Sentry.Scope["setLevel"]>;
  setContext: Mock<Sentry.Scope["setContext"]>;
}

type CaptureException = (...args: Parameters<typeof Sentry.captureException>) => string | undefined;
type CaptureMessage = (...args: Parameters<typeof Sentry.captureMessage>) => string | undefined;

interface MockSentryClient {
  captureException: Mock<CaptureException>;
  captureMessage: Mock<CaptureMessage>;
}

interface MockSentryHub {
  getClient: Mock<() => MockSentryClient>;
}

export const captureException = vi.fn<CaptureException>();
export const captureMessage = vi.fn<CaptureMessage>();
// `configureScope` and `getCurrentHub` were removed from the Sentry v8+ API; these stubs keep their legacy shapes.
export const configureScope = vi.fn<(callback: (scope: ScopeContext) => void) => void>();
export const init = vi.fn<typeof Sentry.init>();

export const getCurrentHub = vi.fn<() => MockSentryHub>(() => ({
  getClient: vi.fn<() => MockSentryClient>(() => ({
    captureException: vi.fn<CaptureException>(),
    captureMessage: vi.fn<CaptureMessage>(),
  })),
}));

export const withScope = vi.fn<(callback: (scope: ScopeContext) => void) => void>((callback) =>
  callback({
    setTag: vi.fn<Sentry.Scope["setTag"]>(),
    setLevel: vi.fn<Sentry.Scope["setLevel"]>(),
    setContext: vi.fn<Sentry.Scope["setContext"]>(),
  }),
);

// Default export for CommonJS compatibility
export default {
  captureException,
  captureMessage,
  configureScope,
  init,
  getCurrentHub,
  withScope,
};
