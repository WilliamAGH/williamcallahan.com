/**
 * Content Security Policy (CSP) Directives
 *
 * This file contains the Content Security Policy (CSP) directives for the application.
 * It is used by the middleware to set the Content-Security-Policy header.
 *
 * @module config/csp
 */

export function getPlausibleOrigin(): string | undefined {
  const configuredUrl = process.env.NEXT_PUBLIC_PLAUSIBLE_URL?.trim();
  if (!configuredUrl) return undefined;

  try {
    const url = new URL(configuredUrl);
    if (url.protocol === "https:" && !url.username && !url.password) return url.origin;
  } catch (error) {
    console.warn("[Analytics] Invalid NEXT_PUBLIC_PLAUSIBLE_URL; Plausible will not load", error);
  }
  return undefined;
}

// Clerk authentication domains
// @see https://clerk.com/docs/security/clerk-csp
const CLERK_DOMAINS = {
  // Clerk Frontend API and authentication endpoints
  api: [
    "https://*.clerk.accounts.dev",
    "https://*.clerk.com",
    "https://clerk.williamcallahan.com",
    "https://accounts.williamcallahan.com",
    "https://clerk-telemetry.com",
    "https://challenges.cloudflare.com",
  ],
  // Clerk user profile images and assets
  images: ["https://img.clerk.com", "https://images.clerk.dev"],
  // Clerk scripts and styles
  scripts: [
    "https://*.clerk.accounts.dev",
    "https://*.clerk.com",
    "https://clerk.williamcallahan.com",
    "https://accounts.williamcallahan.com",
    "https://challenges.cloudflare.com",
  ],
  // Clerk modals, sign-in popups, and embedded UI
  frames: [
    "https://*.clerk.accounts.dev",
    "https://*.clerk.com",
    "https://clerk.williamcallahan.com",
    "https://accounts.williamcallahan.com",
    "https://challenges.cloudflare.com",
  ],
};

export const CSP_DIRECTIVES = {
  defaultSrc: ["'self'"],
  scriptSrc: [
    "'self'",
    "'unsafe-inline'",
    // 'unsafe-eval' — required by the blog MDX renderer, which hydrates each post by evaluating
    // compiledSource through the Function constructor (`new Function`, invoked via `Reflect.construct`) in
    // src/components/features/blog/blog-article/mdx-content.client.tsx. Browsers block runtime code-gen
    // without it, so dropping this directive blanks every /blog article in EVERY environment. (The original
    // f694d075 outage hit production only because proxy.ts still re-added the directive in dev at request
    // time; that per-env subtraction is gone now — prod and dev both derive script-src from this list.)
    //
    // Why this is an ACCEPTABLE interim posture (not just papering over the cause):
    //   Trust boundary — `compiledSource` is derived only from repo-owned, build-time MDX in
    //   data/blog/posts/*.mdx via next-mdx-remote's server serializer. No request data, query param, or
    //   user-submitted content reaches `new Function`, so this does not expand an attacker-controlled
    //   injection surface. The grant is the blast radius of `'unsafe-eval'` site-wide; it does NOT make
    //   the eval input untrusted.
    //
    // Durable fix (DEFERRED, intentionally): migrate blog MDX to server rendering
    //   (next-mdx-remote/rsc <MDXRemote>) so no client `new Function` exists, then remove this directive.
    //   Until that lands, this is load-bearing — do not remove. Pinned by __tests__/lib/utils.test.ts.
    "'unsafe-eval'",
    "https://static.cloudflareinsights.com",
    "https://*.sentry.io",
    "https://scripts.simpleanalyticscdn.com",
    "https://static.getclicky.com",
    "https://in.getclicky.com",
    "https://platform.twitter.com",
    "https://*.x.com",
    ...CLERK_DOMAINS.scripts,
    "blob:",
  ],
  connectSrc: [
    "'self'",
    "https://static.cloudflareinsights.com",
    "https://*.sentry.io",
    "https://*.ingest.sentry.io",
    "https://queue.simpleanalyticscdn.com",
    "https://scripts.simpleanalyticscdn.com",
    "https://in.getclicky.com",
    "https://react-tweet.vercel.app",
    "https://*.twitter.com",
    "https://twitter.com",
    "https://platform.twitter.com",
    "https://*.x.com",
    ...CLERK_DOMAINS.api,
    "https://*.callahan.cloud",
    "https://*.digitaloceanspaces.com",
    "https://*.sfo3.digitaloceanspaces.com",
    "https://williamcallahan-com.sfo3.digitaloceanspaces.com",
    "https://*.williamcallahan.com",
  ],
  workerSrc: ["'self'", "blob:"],
  imgSrc: [
    "'self'",
    "data:",
    "https://pbs.twimg.com",
    "https://*.twimg.com",
    "https://react-tweet.vercel.app",
    "https://queue.simpleanalyticscdn.com",
    ...CLERK_DOMAINS.images,
    "https://*.callahan.cloud",
    "https://*.digitaloceanspaces.com",
    "https://*.sfo3.digitaloceanspaces.com",
    "https://williamcallahan-com.sfo3.digitaloceanspaces.com",
  ],
  styleSrc: [
    "'self'",
    "'unsafe-inline'",
    "https://platform.twitter.com",
    "https://*.twimg.com",
    "https://*.x.com",
    ...CLERK_DOMAINS.scripts,
  ],
  styleSrcAttr: ["'unsafe-inline'"],
  styleSrcElem: [
    "'unsafe-inline'",
    "'self'",
    "https://platform.twitter.com",
    "https://*.twimg.com",
    "https://*.x.com",
    ...CLERK_DOMAINS.scripts,
  ],
  fontSrc: [
    "'self'",
    "data:",
    "https://platform.twitter.com",
    "https://*.twimg.com",
    "https://*.x.com",
  ],
  frameSrc: ["https://platform.twitter.com", "https://*.x.com", ...CLERK_DOMAINS.frames],
  frameAncestors: ["'none'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],
};
