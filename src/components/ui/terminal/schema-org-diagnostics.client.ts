/**
 * Schema.org & OpenGraph DOM Diagnostics for Terminal Commands
 *
 * Extracted from commands.client.ts to keep command routing focused and compact.
 */

"use client";

/**
 * Collect JSON-LD Schema.org blocks and OpenGraph metadata from the current page.
 */
export function getSchemaOrgData(includeDebug = false): string {
  try {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');

    if (!scripts || scripts.length === 0) {
      return "No Schema.org data found on this page.";
    }

    const schemas: unknown[] = Array.from(scripts).map((script) => {
      try {
        const parsed: unknown = JSON.parse(script.textContent ?? "{}");
        return parsed;
      } catch (err: unknown) {
        return {
          error: "Invalid JSON in schema",
          details: err instanceof Error ? err.message : String(err),
        };
      }
    });

    const ogMetaElements = document.querySelectorAll<HTMLMetaElement>(
      'meta[property^="og:"], meta[name^="og:"]',
    );

    const ogEntries: Array<[string, string]> = [];
    ogMetaElements.forEach((meta) => {
      const key = meta.getAttribute("property") ?? meta.getAttribute("name");
      const value = meta.getAttribute("content") ?? "";
      if (key && value) {
        ogEntries.push([key, value]);
      }
    });
    const ogMetadata = Object.fromEntries(ogEntries);

    if (!includeDebug) {
      return JSON.stringify({ schemas, opengraph: ogMetadata }, null, 2);
    }

    const path = window.location.pathname;
    const debugOutput = {
      path,
      url: window.location.href,
      timestamp: new Date().toISOString(),
      schemas,
      opengraph: ogMetadata,
    };

    return `Schema.org Diagnostics for ${path}:\n\n${JSON.stringify(debugOutput, null, 2)}`;
  } catch (error: unknown) {
    console.error(
      "Error retrieving schema data:",
      error instanceof Error ? error.message : "Unknown error",
    );
    return "Error retrieving Schema.org data. Check the console for details.";
  }
}
