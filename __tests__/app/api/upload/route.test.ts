/**
 * @vitest-environment node
 */
import { POST } from "@/app/api/upload/route";
import { writeBinaryS3 } from "@/lib/s3/binary";
import { deleteFromS3 } from "@/lib/s3/objects";
import { parsePdfFromBuffer } from "@/lib/books/pdf-parser";
import { parseEpubFromBuffer } from "@/lib/books/epub-parser";

const mockedAuth = vi.hoisted(() =>
  vi.fn<() => Promise<{ userId: string | null; sessionClaims?: unknown }>>(() =>
    Promise.resolve({ userId: "user_test_123", sessionClaims: { metadata: { role: "admin" } } }),
  ),
);

vi.mock("@clerk/nextjs/server", () => ({
  auth: mockedAuth,
}));

vi.mock("@/lib/s3/binary", () => ({
  writeBinaryS3: vi.fn<typeof writeBinaryS3>(),
}));

vi.mock("@/lib/s3/objects", () => ({
  deleteFromS3: vi.fn<typeof deleteFromS3>(),
}));

vi.mock("@/lib/books/pdf-parser", () => ({
  parsePdfFromBuffer: vi.fn<typeof parsePdfFromBuffer>(),
}));

vi.mock("@/lib/books/epub-parser", () => ({
  parseEpubFromBuffer: vi.fn<typeof parseEpubFromBuffer>(),
}));

describe("Upload API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedAuth.mockResolvedValue({
      userId: "user_test_123",
      sessionClaims: { metadata: { role: "admin" } },
    });
  });

  describe("authentication", () => {
    it("returns 401 when no Clerk user session is present", async () => {
      mockedAuth.mockResolvedValueOnce({ userId: null });
      const formData = new FormData();
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(401);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const data: unknown = await response.json();
      expect(data).toEqual({ success: false, error: "Unauthorized" });
      expect(writeBinaryS3).not.toHaveBeenCalled();
    });

    it("returns 401 when Clerk middleware is unavailable", async () => {
      mockedAuth.mockRejectedValueOnce(
        new Error("Clerk: auth() was called but Clerk can't detect usage of clerkMiddleware()."),
      );
      const formData = new FormData();
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(401);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const data: unknown = await response.json();
      expect(data).toEqual({ success: false, error: "Unauthorized" });
      expect(writeBinaryS3).not.toHaveBeenCalled();
    });

    it("returns 403 when signed in without admin role", async () => {
      mockedAuth.mockResolvedValueOnce({ userId: "user_viewer", sessionClaims: {} });
      const formData = new FormData();
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(403);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");

      const data: unknown = await response.json();
      expect(data).toEqual({ success: false, error: "Forbidden" });
      expect(writeBinaryS3).not.toHaveBeenCalled();
    });
  });

  describe("input validation", () => {
    it("returns 400 when no file is provided", async () => {
      const formData = new FormData();
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(400);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("success", false);
      expect(data).toHaveProperty("error", "No file provided");
    });

    it("returns 400 when fileType is missing", async () => {
      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.pdf", {
        type: "application/pdf",
      });
      formData.set("file", file);
      // No fileType set

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(400);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("success", false);
      expect(data).toHaveProperty("error", "Invalid file type specified");
    });

    it("returns 400 when fileType is invalid", async () => {
      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.pdf", {
        type: "application/pdf",
      });
      formData.set("file", file);
      formData.set("fileType", "invalid-type");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(400);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("success", false);
      expect(data).toHaveProperty("error", "Invalid file type specified");
    });

    // File size validation (MAX_FILE_SIZE = 100MB) at route.ts:192-200 is not
    // unit-testable: File.size is readonly, FormData recreates the File, and
    // 100MB+ buffers are impractical. Verify via e2e tests instead.

    it("returns 400 when file MIME type does not match declared fileType", async () => {
      const formData = new FormData();
      // Send a text file but claim it's a PDF
      const file = new File(["plain text content"], "fake.txt", {
        type: "text/plain",
      });
      formData.set("file", file);
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(400);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("success", false);
      // validateFileForType should reject mismatched MIME type
      expect(data).toHaveProperty("error");
      expect(data).not.toHaveProperty("error", undefined);
    });
  });

  describe("PDF processing", () => {
    it("uploads and processes PDF successfully", async () => {
      const writeBinaryS3Mock = vi.mocked(writeBinaryS3);
      const parsePdfFromBufferMock = vi.mocked(parsePdfFromBuffer);

      writeBinaryS3Mock.mockResolvedValue(undefined);
      parsePdfFromBufferMock.mockResolvedValue({
        metadata: { title: "Test Book", author: "Test Author" },
        pages: [{ pageNumber: 1, textContent: "Page 1 content", wordCount: 3 }],
        totalWordCount: 100,
        totalPages: 1,
      });

      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.pdf", {
        type: "application/pdf",
      });
      formData.set("file", file);
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(200);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("success", true);
      expect(data).toHaveProperty("vectorIndexStatus", "disabled");
      expect(data).toMatchObject({ stats: { chunksIndexed: 0 } });
    });

    it("deletes S3 object when PDF processing fails", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const writeBinaryS3Mock = vi.mocked(writeBinaryS3);
      const deleteFromS3Mock = vi.mocked(deleteFromS3);
      const parsePdfFromBufferMock = vi.mocked(parsePdfFromBuffer);

      writeBinaryS3Mock.mockResolvedValue(undefined);
      deleteFromS3Mock.mockResolvedValue(undefined);
      parsePdfFromBufferMock.mockRejectedValue(new Error("Parse failed"));

      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.pdf", {
        type: "application/pdf",
      });
      formData.set("file", file);
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(500);

      expect(writeBinaryS3Mock).toHaveBeenCalledTimes(1);
      const s3Key = writeBinaryS3Mock.mock.calls[0]?.[0];
      expect(deleteFromS3Mock).toHaveBeenCalledWith(s3Key);
      consoleErrorSpy.mockRestore();
    });
  });

  describe("ePub processing", () => {
    // With a database configured the route ingests the ePub for real; a landing gate exports one.
    beforeEach(() => vi.stubEnv("DATABASE_URL", ""));
    afterEach(() => vi.unstubAllEnvs());

    it("uploads and processes ePub successfully", async () => {
      const writeBinaryS3Mock = vi.mocked(writeBinaryS3);
      const parseEpubFromBufferMock = vi.mocked(parseEpubFromBuffer);

      writeBinaryS3Mock.mockResolvedValue(undefined);
      parseEpubFromBufferMock.mockResolvedValue({
        metadata: { title: "Test ePub", author: "Test Author" },
        chapters: [
          {
            id: "ch1",
            order: 1,
            title: "Chapter 1",
            textContent: "Chapter content",
            htmlContent: "<p>Chapter content</p>",
            wordCount: 2,
          },
        ],
        totalWordCount: 150,
        totalChapters: 1,
      });

      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.epub", {
        type: "application/epub+zip",
      });
      formData.set("file", file);
      formData.set("fileType", "book-epub");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(200);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("success", true);
      expect(data).toHaveProperty("vectorIndexStatus", "disabled");
      expect(data).toMatchObject({ stats: { chunksIndexed: 0, totalWords: 150 } });
    });

    it("deletes S3 object when ePub processing fails", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const writeBinaryS3Mock = vi.mocked(writeBinaryS3);
      const deleteFromS3Mock = vi.mocked(deleteFromS3);
      const parseEpubFromBufferMock = vi.mocked(parseEpubFromBuffer);

      writeBinaryS3Mock.mockResolvedValue(undefined);
      deleteFromS3Mock.mockResolvedValue(undefined);
      parseEpubFromBufferMock.mockRejectedValue(new Error("ePub parse failed"));

      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.epub", {
        type: "application/epub+zip",
      });
      formData.set("file", file);
      formData.set("fileType", "book-epub");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      expect(response.status).toBe(500);

      expect(writeBinaryS3Mock).toHaveBeenCalledTimes(1);
      const s3Key = writeBinaryS3Mock.mock.calls[0]?.[0];
      expect(deleteFromS3Mock).toHaveBeenCalledWith(s3Key);

      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    });
  });

  describe("cleanup behavior", () => {
    it("logs error but still throws when S3 cleanup fails", async () => {
      const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const writeBinaryS3Mock = vi.mocked(writeBinaryS3);
      const deleteFromS3Mock = vi.mocked(deleteFromS3);
      const parsePdfFromBufferMock = vi.mocked(parsePdfFromBuffer);

      writeBinaryS3Mock.mockResolvedValue(undefined);
      deleteFromS3Mock.mockRejectedValue(new Error("S3 delete failed"));
      parsePdfFromBufferMock.mockRejectedValue(new Error("Parse failed"));

      const formData = new FormData();
      const file = new File([new Uint8Array([1, 2, 3])], "test.pdf", {
        type: "application/pdf",
      });
      formData.set("file", file);
      formData.set("fileType", "book-pdf");

      const request = new Request("http://localhost/api/upload", {
        method: "POST",
        body: formData,
      });

      const response = await POST(request);
      // Original error should still be thrown (500)
      expect(response.status).toBe(500);

      const data: unknown = await response.json();
      expect(data).toHaveProperty("error", "Parse failed");

      // S3 cleanup was attempted
      expect(deleteFromS3Mock).toHaveBeenCalled();

      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    });
  });
});
