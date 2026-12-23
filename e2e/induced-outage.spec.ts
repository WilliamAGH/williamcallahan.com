import { expect, test } from "@playwright/test";
import { BLOG_RENDER_CANARIES } from "../config/blog-render-canaries";

// config/playwright.config.ts points PostgreSQL and the S3 endpoint at a closed port and the
// CDN origin at loopback. These tests assert the degraded outcome of each induced failure; the
// matching [WebServer] error lines are the expected evidence of that outage, not diagnostics:
//   "Error fetching related content"             -> related content renders nothing
//   "Error fetching project analysis"            -> project page renders without the analysis
//   "Failed query" for a bookmark slug          -> the bookmark page answers 500
//   "Image cache error" / "[AsyncMonitor]"       -> /api/cache/images answers 500
//   "upstream image ... resolved to private IP"  -> /_next/image answers 400 (the loopback origin is
//                                                  allowed by remotePatterns through NEXT_PUBLIC_S3_CDN_URL,
//                                                  so the refusal comes from the private-IP check; Next
//                                                  returns the same 400 body for both refusals)
//   "OpenGraph image validation failed"          -> social image URLs never use the loopback origin
const [blogCanary] = BLOG_RENDER_CANARIES;
const loopbackImage = "http://127.0.0.1:3100/images/other/projects/brief-screenshot.png";
const externalImage = "https://avatars.githubusercontent.com/WilliamAGH";

test.describe("database and object store unreachable", () => {
  test("a blog post renders without its related content section", async ({ page }) => {
    await page.goto(`/blog/${blogCanary.slug}`);
    await page.waitForLoadState("load");

    await expect(
      page.getByRole("heading", { level: 1, name: blogCanary.title, exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Similar Content", { exact: true })).toHaveCount(0);
  });

  test("a project page renders its details without the AI analysis", async ({ page }) => {
    await page.goto("/projects/brief");
    await page.waitForLoadState("load");

    const heading = page.getByRole("heading", { level: 1, name: "Brief", exact: true });
    await expect(heading).toBeVisible();

    // The route error boundary replaces the page only after React hydrates the streamed server
    // error, which can happen after "load". Wait for the heading's React fiber, then for the
    // network to settle, so the absence checks below cannot pass before the boundary renders.
    await heading.evaluate(
      (element) =>
        new Promise<void>((resolve) => {
          const check = () =>
            Object.keys(element).some((key) => key.startsWith("__reactFiber$"))
              ? resolve()
              : setTimeout(check, 50);
          check();
        }),
    );
    await page.waitForLoadState("networkidle");

    await expect(heading).toBeVisible();
    await expect(page.getByTestId("project-ai-analysis")).toHaveCount(0);
    for (const name of ["Refresh", "Retry", "Generate analysis", /(Expand|Collapse) analysis/]) {
      await expect(page.getByRole("button", { name })).toHaveCount(0);
    }
    await expect(page.getByText("Analyzing project architecture...")).toHaveCount(0);
  });

  // A segment fallback would commit a 200 before the lookup fails. A 404 or noindex would drop a
  // healthy bookmark from search; a crawler retries a 5xx.
  test("a bookmark answers a crawler with 500, not 200 or 404", async ({ request }) => {
    const response = await request.get("/bookmarks/any-bookmark", {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(500);
  });

  test("the image cache answers 500 when the object store is unreachable", async ({ request }) => {
    const response = await request.get(
      `/api/cache/images?url=${encodeURIComponent(externalImage)}`,
    );

    expect(response.status()).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to process image" });
  });

  test("the image optimizer refuses images served from a private-IP origin", async ({
    request,
  }) => {
    const response = await request.get(
      `/_next/image?url=${encodeURIComponent(loopbackImage)}&w=640&q=75`,
    );

    expect(response.status()).toBe(400);
  });

  for (const route of ["/blog/" + blogCanary.slug, "/projects/brief"]) {
    test(`${route} social images never use the loopback origin`, async ({ page }) => {
      await page.goto(route, { waitUntil: "domcontentloaded" });

      for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
        const content = await page.locator(selector).first().getAttribute("content");
        expect(content, `${selector} must be present on ${route}`).not.toBeNull();
        expect(new URL(content ?? "").hostname).not.toBe("127.0.0.1");
      }
    });
  }
});
