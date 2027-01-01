/**
 * HTTP-related type definitions
 */

import type { RetryConfig } from "./lib";

export interface FetchOptions extends Omit<RequestInit, "signal"> {
  signal?: AbortSignal | null | undefined;
  /** Timeout in milliseconds */
  timeout?: number;
  /** User agent string */
  userAgent?: string;
  /** Whether to follow redirects */
  followRedirects?: boolean;
  /** Maximum redirects to follow */
  maxRedirects?: number;
  /** Proxy URL to use (e.g., for Twitter -> fxtwitter.com) */
  proxyUrl?: string | undefined;
  /** Handle 202 Accepted responses with retry (GitHub API pattern) */
  handle202Retry?: boolean;
  /** Custom retry configuration */
  retryConfig?: RetryConfig;
  /** Whether to use browser-like headers */
  useBrowserHeaders?: boolean;
}

export interface CloudflareHeaderValidation {
  isValid: boolean;
  reasons: string[];
  details: {
    host?: string | undefined;
    cfRay?: string | undefined;
    cfConnectingIp?: string | undefined;
    trueClientIp?: string | undefined;
    forwardedProto?: string | undefined;
    peerIp?: string | undefined;
    forwardedHops?: string | undefined;
  };
}
