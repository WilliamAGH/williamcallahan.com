import {
  createAiGateToken,
  hashUserAgent,
  verifyAiGateToken,
} from "@/lib/ai/openai-compatible/gate-token";
import { buildChatMessages } from "@/lib/ai/openai-compatible/chat-messages";
import { UpstreamRequestQueue } from "@/lib/ai/openai-compatible/upstream-request-queue";
import { parseLlmJson } from "@/lib/ai/analysis-client-utils";
import { GET as getAiToken } from "@/app/api/ai/token/route";
import { NextRequest } from "next/server";
import type * as Sentry from "@sentry/nextjs";
import type { isOperationAllowed } from "@/lib/rate-limiter";

vi.mock("@/lib/rate-limiter", () => ({
  isOperationAllowed: vi.fn<typeof isOperationAllowed>(() => true),
}));

vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn<typeof Sentry.captureMessage>(),
  captureException: vi.fn<typeof Sentry.captureException>(),
}));

describe("OpenAI-Compatible AI Utilities", () => {
  describe("chat-messages", () => {
    it("respects `system` even when `messages` is provided", () => {
      const messages = buildChatMessages({
        system: "client-system",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(messages).toEqual([
        { role: "system", content: "client-system" },
        { role: "user", content: "hi" },
      ]);
    });

    it("prepends feature system prompt before client system prompt", () => {
      const messages = buildChatMessages({
        featureSystemPrompt: "feature-system",
        system: "client-system",
        messages: [{ role: "user", content: "hi" }],
      });
      expect(messages).toEqual([
        { role: "system", content: "feature-system" },
        { role: "system", content: "client-system" },
        { role: "user", content: "hi" },
      ]);
    });

    it("does not duplicate client `system` when identical system message already exists in `messages`", () => {
      const messages = buildChatMessages({
        system: "client-system",
        messages: [
          { role: "system", content: "client-system" },
          { role: "user", content: "hi" },
        ],
      });
      expect(messages).toEqual([
        { role: "system", content: "client-system" },
        { role: "user", content: "hi" },
      ]);
    });

    it("falls back to userText when messages is absent (and still includes system prompts)", () => {
      const messages = buildChatMessages({
        featureSystemPrompt: "feature-system",
        system: "client-system",
        userText: "hello",
      });
      expect(messages).toEqual([
        { role: "system", content: "feature-system" },
        { role: "system", content: "client-system" },
        { role: "user", content: "hello" },
      ]);
    });
  });

  describe("gate-token", () => {
    it("creates and verifies a valid token", () => {
      const secret = "test-secret";
      const now = Date.now();
      const payload = {
        v: 1 as const,
        exp: now + 60_000,
        n: "nonce",
        ip: "1.2.3.4",
        ua: hashUserAgent("ua"),
      };

      const token = createAiGateToken(secret, payload);
      const result = verifyAiGateToken(
        secret,
        token,
        { ip: "1.2.3.4", ua: payload.ua, nonce: "nonce" },
        now,
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.payload.v).toBe(1);
        expect(result.payload.ip).toBe("1.2.3.4");
      }
    });

    it("rejects expired tokens", () => {
      const secret = "test-secret";
      const now = Date.now();
      const token = createAiGateToken(secret, {
        v: 1,
        exp: now - 1,
        n: "nonce",
        ip: "1.2.3.4",
        ua: hashUserAgent("ua"),
      });
      const result = verifyAiGateToken(
        secret,
        token,
        { ip: "1.2.3.4", ua: hashUserAgent("ua"), nonce: "nonce" },
        now,
      );
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ ok: false, reason: "expired" });
    });

    it("rejects tokens when bindings do not match", () => {
      const secret = "test-secret";
      const now = Date.now();
      const token = createAiGateToken(secret, {
        v: 1,
        exp: now + 60_000,
        n: "nonce",
        ip: "1.2.3.4",
        ua: hashUserAgent("ua"),
      });
      const result = verifyAiGateToken(
        secret,
        token,
        { ip: "9.9.9.9", ua: hashUserAgent("ua"), nonce: "nonce" },
        now,
      );
      expect(result.ok).toBe(false);
      expect(result).toMatchObject({ ok: false, reason: "mismatch" });
    });
  });

  describe("upstream-request-queue", () => {
    it("keeps maxParallel immutable for a shared upstream", async () => {
      vi.resetModules();
      const { getUpstreamRequestQueue } =
        await import("@/lib/ai/openai-compatible/upstream-request-queue");
      const first = getUpstreamRequestQueue({ key: "test-upstream", maxParallel: 1 });
      expect(first.snapshot.maxParallel).toBe(1);
      expect(getUpstreamRequestQueue({ key: "test-upstream", maxParallel: 1 })).toBe(first);
      expect(() => getUpstreamRequestQueue({ key: "test-upstream", maxParallel: 5 })).toThrow(
        "Conflicting maxParallel values for shared upstream test-upstream: 1 and 5",
      );
      expect(first.snapshot.maxParallel).toBe(1);
    });

    it("rejects result when aborting a running task", async () => {
      const queue = new UpstreamRequestQueue({ key: "test-running-abort", maxParallel: 1 });
      const controller = new AbortController();
      const { promise: runPromise, resolve: resolveRun } = Promise.withResolvers<string>();
      const { started, result } = queue.enqueue({
        signal: controller.signal,
        run: () => runPromise,
      });
      await started;
      controller.abort();
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      resolveRun("ok");
    });
  });

  describe("analysis-client-utils JSON parsing", () => {
    it("parses fenced JSON with explanatory text around it", () => {
      const parsed = parseLlmJson(
        `Here is the analysis:\n\n\`\`\`json\n{"summary":"ok","items":[1,2,3]}\n\`\`\`\n\nDone.`,
      );
      expect(parsed).toEqual({ summary: "ok", items: [1, 2, 3] });
    });

    it("parses control-token-wrapped JSON payloads", () => {
      const parsed = parseLlmJson(
        `<|channel|>final <|message|>{"summary":"ok","nested":{"status":"ready"}}`,
      );
      expect(parsed).toEqual({ summary: "ok", nested: { status: "ready" } });
    });

    it("repairs recoverable JSON errors before parsing", () => {
      const parsed = parseLlmJson(`{summary: "ok", highlights: ["one",],}`);
      expect(parsed).toEqual({ summary: "ok", highlights: ["one"] });
    });
  });

  describe("ai-token route", () => {
    const originalEnv = { ...process.env };
    beforeEach(() => {
      process.env = { ...originalEnv, AI_TOKEN_SIGNING_SECRET: "test-secret" };
    });
    afterEach(() => {
      process.env = { ...originalEnv };
    });
    it("prefers cf-visitor https over x-forwarded-proto when setting cookies", () => {
      const request = Object.assign(
        new NextRequest("https://williamcallahan.com/api/ai/token", {
          headers: {
            origin: "https://williamcallahan.com",
            "x-forwarded-proto": "http",
            "cf-visitor": JSON.stringify({ scheme: "https" }),
          },
        }),
        { nextUrl: new URL("https://williamcallahan.com/api/ai/token") },
      );
      const response = getAiToken(request);
      const setCookie = response.headers.get("set-cookie") ?? "";
      expect(response.status).toBe(200);
      expect(setCookie).toContain("__Host-ai_gate_nonce=");
      expect(setCookie).toContain("Secure");
    });
  });
});
