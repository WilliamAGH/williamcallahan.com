import {
  createAiGateToken,
  hashUserAgent,
  verifyAiGateToken,
} from "@/lib/ai/openai-compatible/gate-token";
import { buildChatMessages } from "@/lib/ai/openai-compatible/chat-messages";
import { parseLlmJson } from "@/lib/ai/analysis-client-utils";
import { validateRequest } from "@/app/api/ai/chat/[feature]/chat-helpers";
import { GET as getAiToken } from "@/app/api/ai/token/route";
import { NextRequest, NextResponse } from "next/server";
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

    it.each([
      "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
      "Mozilla/5.0 (compatible; Bytespider; https://zhanzhang.toutiao.com/)",
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)",
      "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    ])("rejects known crawler User-Agent %s with 403 and no cookie", (userAgent) => {
      const request = Object.assign(
        new NextRequest("https://williamcallahan.com/api/ai/token", {
          headers: {
            origin: "https://williamcallahan.com",
            "user-agent": userAgent,
          },
        }),
        { nextUrl: new URL("https://williamcallahan.com/api/ai/token") },
      );
      const response = getAiToken(request);
      expect(response.status).toBe(403);
      expect(response.headers.get("set-cookie") ?? "").toBe("");
    });

    it("rejects known crawler User-Agents on /api/ai/chat validateRequest as well", async () => {
      const request = new NextRequest("https://williamcallahan.com/api/ai/chat/bookmark-analysis", {
        method: "POST",
        headers: {
          accept: "text/event-stream",
          origin: "https://williamcallahan.com",
          "user-agent":
            "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
        },
      });
      const result = await validateRequest(request, "bookmark-analysis");
      expect(result).toBeInstanceOf(NextResponse);
      if (result instanceof NextResponse) {
        expect(result.status).toBe(403);
      }
    });

    it("allows standard browser User-Agents to mint tokens", () => {
      const request = Object.assign(
        new NextRequest("https://williamcallahan.com/api/ai/token", {
          headers: {
            origin: "https://williamcallahan.com",
            "user-agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        }),
        { nextUrl: new URL("https://williamcallahan.com/api/ai/token") },
      );
      const response = getAiToken(request);
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toContain("ai_gate_nonce=");
    });
  });
});
