import { expect, test } from "@playwright/test";
import { BLOG_RENDER_CANARIES } from "../config/blog-render-canaries";

// config/playwright.config.ts points PostgreSQL and the S3 endpoint at a closed port and the
// CDN origin at loopback. These tests assert the degraded outcome of each induced failure; the
// matching [WebServer] error lines are the expected evidence of that outage, not diagnostics:
//   "Error fetching related content"             -> related content renders nothing
//   "Error fetching project analysis"            -> project page renders without the analysis
//   "Image cache error" / "[AsyncMonitor]"       -> /api/cache/images answers 500
//   "upstream image ... resolved to private IP"  -> /_next/image answers 400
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

    await expect(page.getByRole("heading", { level: 1, name: "Brief", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /(Expand|Collapse) analysis/ })).toHaveCount(0);
  });

  test("the image cache answers 500 when the object store is unreachable", async ({ request }) => {
    const response = await request.get(
      `/api/cache/images?url=${encodeURIComponent(externalImage)}`,
    );

    expect(response.status()).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to process image" });
  });

  test("the image optimizer refuses images served from the loopback origin", async ({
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
