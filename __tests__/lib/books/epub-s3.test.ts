/**
 * @fileoverview Unit tests for S3 EPUB streaming and key validation
 * @vitest-environment node
 */

import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeEpubSha256, isAllowedEpubS3Key, streamEpubFromS3 } from "@/lib/books/epub-s3";
import { S3NotFoundError, S3OperationError } from "@/lib/s3/errors";

const sendMock = vi.hoisted(() => vi.fn<(command: unknown) => Promise<unknown>>());

vi.mock("@/lib/s3/client", () => ({
  getS3Client: () => ({ send: sendMock }),
}));

vi.mock("@/lib/s3/config", () => ({
  getS3Config: () => ({
    bucket: "test-bucket",
    region: "us-east-1",
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
  }),
}));

describe("epub-s3", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("validates allowed EPUB S3 keys and rejects traversal or wrong prefixes", () => {
    expect(isAllowedEpubS3Key("books/epubs/clean-code.epub")).toBe(true);
    expect(isAllowedEpubS3Key("books/epub/legacy-book.EPUB")).toBe(true);
    expect(isAllowedEpubS3Key("books/epubs/../secrets.epub")).toBe(false);
    expect(isAllowedEpubS3Key("books/epubs/book.pdf")).toBe(false);
    expect(isAllowedEpubS3Key("images/cover.epub")).toBe(false);
    expect(isAllowedEpubS3Key("/books/epubs/leading-slash.epub")).toBe(false);
  });

  it("streams chunks from S3 and computes matching SHA-256 digest", async () => {
    const chunkA = Buffer.from("EPUB-PART-1-");
    const chunkB = Buffer.from("EPUB-PART-2");
    const combined = Buffer.concat([chunkA, chunkB]);

    sendMock.mockResolvedValueOnce({
      Body: Readable.from([chunkA, chunkB]),
      ContentLength: combined.byteLength,
      ContentType: "application/epub+zip",
    });

    const result = await streamEpubFromS3("books/epubs/sample.epub");
    expect(result.buffer).toEqual(combined);
    expect(result.byteLength).toBe(combined.byteLength);
    expect(result.sha256).toBe(computeEpubSha256(combined));
    expect(result.contentType).toBe("application/epub+zip");
  });

  it("aborts streaming when payload exceeds maxBytes", async () => {
    const oversized = Buffer.alloc(128, 0x41);
    sendMock.mockResolvedValueOnce({
      Body: Readable.from([oversized.subarray(0, 64), oversized.subarray(64)]),
    });

    await expect(streamEpubFromS3("books/epubs/large.epub", 100)).rejects.toThrow(S3OperationError);
  });

  it("maps S3 NoSuchKey error to S3NotFoundError", async () => {
    const notFound = Object.assign(new Error("NoSuchKey"), {
      name: "NoSuchKey",
      $metadata: { httpStatusCode: 404 },
    });
    sendMock.mockRejectedValueOnce(notFound);

    await expect(streamEpubFromS3("books/epubs/missing.epub")).rejects.toThrow(S3NotFoundError);
  });
});
