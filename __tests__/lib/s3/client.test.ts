import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { getS3Client, resetS3Client } from "@/lib/s3/client";

describe("getS3Client", () => {
  beforeEach(() => {
    resetS3Client();
    vi.stubEnv("S3_BUCKET", "test-bucket");
    vi.stubEnv("S3_ACCESS_KEY_ID", "test-access-key");
    vi.stubEnv("S3_SECRET_ACCESS_KEY", "test-secret-key");
    vi.stubEnv("S3_SERVER_URL", "https://sfo3.digitaloceanspaces.com");
    vi.stubEnv("S3_REGION", "sfo3");
  });

  afterEach(() => {
    resetS3Client();
    vi.unstubAllEnvs();
  });

  it("uses per-call FetchHttpHandler and Web streamCollector on Cloudflare Workers", async () => {
    vi.stubEnv("CLOUDFLARE_WORKER", "1");

    const first = getS3Client();
    const second = getS3Client();

    expect(first).not.toBe(second);
    expect(first.config.requestHandler).toBeInstanceOf(FetchHttpHandler);

    const payload = new TextEncoder().encode("<Error><Code>NoSuchKey</Code></Error>");
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const collected = await first.config.streamCollector(webStream);
    expect(new TextDecoder().decode(collected)).toBe("<Error><Code>NoSuchKey</Code></Error>");
  });

  it("reuses the singleton S3Client in plain Node.js", () => {
    vi.stubEnv("CLOUDFLARE_WORKER", "");

    const first = getS3Client();
    const second = getS3Client();

    expect(first).toBe(second);
    expect(first.config.requestHandler).not.toBeInstanceOf(FetchHttpHandler);
  });
});
