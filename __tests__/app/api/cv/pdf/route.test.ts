/**
 * @vitest-environment node
 */
/**
 * CV PDF API route tests
 */

import { NextRequest } from "next/server";
import { z } from "zod/v4";
import type logger from "@/lib/utils/logger";

const mocks = vi.hoisted(() => ({
  readFile: vi.fn<(filePath: string) => Promise<Buffer>>(),
  readCloudflareContext: vi.fn<
    () =>
      | {
          available: true;
          context: { env: { ASSETS?: { fetch: (req: Request) => Promise<Response> } } };
        }
      | { available: false }
  >(),
  logger: {
    error: vi.fn<typeof logger.error>(),
    info: vi.fn<typeof logger.info>(),
    warn: vi.fn<typeof logger.warn>(),
  },
}));

vi.mock("node:fs/promises", () => ({
  readFile: (...args: Parameters<typeof mocks.readFile>) => mocks.readFile(...args),
}));

vi.mock("@/lib/utils/cloudflare-runtime", () => ({
  readCloudflareContext: () => mocks.readCloudflareContext(),
}));

vi.mock("@/lib/utils/logger", () => ({
  __esModule: true,
  default: mocks.logger,
}));

describe("GET /api/cv/pdf", () => {
  beforeEach(() => {
    mocks.readCloudflareContext.mockReturnValue({ available: false });
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("returns the pre-generated PDF buffer with cache-control headers on Node.js", async () => {
    vi.useFakeTimers({ now: new Date("2025-11-08T00:00:00Z") });

    const pdfPayload = Buffer.from("%PDF-1.4 test payload");
    mocks.readFile.mockResolvedValueOnce(pdfPayload);

    const request = new NextRequest("https://example.com/api/cv/pdf");
    const { GET } = await import("@/app/api/cv/pdf/route");
    const response = await GET(request);

    expect(mocks.readFile).toHaveBeenCalledTimes(1);
    expect(mocks.readFile.mock.calls[0]?.[0]).toMatch(/public\/cv\/william-callahan-cv\.pdf$/);

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="william-callahan-cv-20251108.pdf"',
    );

    const bodyBuffer = Buffer.from(await response.arrayBuffer());
    expect(bodyBuffer.equals(pdfPayload)).toBe(true);
  });

  it("serves the pre-generated PDF from Cloudflare ASSETS binding on Workers", async () => {
    vi.useFakeTimers({ now: new Date("2025-11-08T00:00:00Z") });

    const pdfPayload = Buffer.from("%PDF-1.4 workers asset payload");
    const assetsFetch = vi
      .fn<(req: Request) => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(pdfPayload, { status: 200, headers: { "Content-Type": "application/pdf" } }),
      );
    mocks.readCloudflareContext.mockReturnValue({
      available: true,
      context: { env: { ASSETS: { fetch: assetsFetch } } },
    });

    const request = new NextRequest("https://dev.williamcallahan.com/api/cv/pdf");
    const { GET } = await import("@/app/api/cv/pdf/route");
    const response = await GET(request);

    expect(assetsFetch).toHaveBeenCalledTimes(1);
    expect(assetsFetch.mock.calls[0]?.[0]?.url).toBe(
      "https://dev.williamcallahan.com/cv/william-callahan-cv.pdf",
    );
    expect(mocks.readFile).not.toHaveBeenCalled();

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="william-callahan-cv-20251108.pdf"',
    );

    const bodyBuffer = Buffer.from(await response.arrayBuffer());
    expect(bodyBuffer.equals(pdfPayload)).toBe(true);
  });

  it("returns an RFC 7807 error response when the pre-generated PDF cannot be loaded", async () => {
    mocks.readFile.mockRejectedValueOnce(new Error("ENOENT: cv pdf missing"));

    const request = new NextRequest("https://example.com/api/cv/pdf");
    const { GET } = await import("@/app/api/cv/pdf/route");
    const response = await GET(request);

    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Type")).toBe("application/problem+json");

    const payload: unknown = await response.json();
    const type: unknown = expect.stringContaining("cv-pdf-rendering");
    expect(payload).toMatchObject({
      type,
      title: "CV PDF rendering failed",
      detail: "ENOENT: cv pdf missing",
      status: 500,
      instance: "/api/cv/pdf",
    });
    const { correlationId } = z.object({ correlationId: z.string() }).parse(payload);
    expect(response.headers.get("X-Correlation-ID")).toBe(correlationId);

    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("[CV PDF] Rendering failure (status: 500"),
      expect.any(String),
    );
  });
});
