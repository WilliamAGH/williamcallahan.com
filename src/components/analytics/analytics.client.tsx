/**
 * Modern Analytics Implementation for Next.js 16
 * Following official documentation from each provider
 *
 * Key insights:
 * 1. These scripts handle SPAs automatically - no custom queue needed
 * 2. They track pageviews on load and route changes internally
 * 3. afterInteractive ensures they load at the right time
 */

"use client";

import Script from "next/script";
import { getPlausibleOrigin } from "@/config/csp";
import type { JSX } from "react";

const SIMPLE_ANALYTICS_NOSCRIPT_PIXEL =
  '<img src="https://queue.simpleanalyticscdn.com/noscript.gif?collect-dnt=true" referrerpolicy="no-referrer-when-downgrade" width="1" height="1" style="display:none" alt="" />';
const CLICKY_NOSCRIPT_PIXEL =
  '<img src="https://in.getclicky.com/101484018ns.gif" width="1" height="1" style="display:none" alt="" />';

/**
 * Analytics component following official provider documentation
 * - Plausible: Auto-tracks pageviews when configured
 * - Simple Analytics: Auto-tracks pageviews
 * - Clicky: Auto-tracks pageviews
 */
export function Analytics(): JSX.Element | null {
  // Skip all analytics in development (compile-time constant; safe for dead-code elimination)
  if (process.env.NODE_ENV === "development") {
    return null;
  }

  const plausibleOrigin = getPlausibleOrigin();
  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  let domain: string | undefined;
  if (plausibleOrigin && siteUrl) {
    try {
      domain = new URL(siteUrl).hostname;
    } catch {
      console.warn("[Analytics] Invalid NEXT_PUBLIC_SITE_URL; Plausible will not load");
    }
  }

  return (
    <>
      {plausibleOrigin && domain && (
        <Script
          id="plausible"
          strategy="afterInteractive"
          src={`${plausibleOrigin}/js/script.js`}
          data-domain={domain}
          data-api={`${plausibleOrigin}/api/event`}
        />
      )}

      {/* Simple Analytics - Official docs: https://docs.simpleanalytics.com/script */}
      <Script
        id="simple-analytics"
        strategy="afterInteractive"
        src="https://scripts.simpleanalyticscdn.com/latest.js"
        data-collect-dnt="true"
        async
      />
      <noscript dangerouslySetInnerHTML={{ __html: SIMPLE_ANALYTICS_NOSCRIPT_PIXEL }} />

      {/* Clicky Analytics - Official docs: https://clicky.com/help/custom */}
      <Script
        id="clicky"
        strategy="afterInteractive"
        src="https://static.getclicky.com/101484018.js"
        async
      />
      <noscript dangerouslySetInnerHTML={{ __html: CLICKY_NOSCRIPT_PIXEL }} />
    </>
  );
}
