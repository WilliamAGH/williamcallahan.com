import {
  createAiGateToken,
  hashUserAgent,
  verifyAiGateToken,
} from "@/lib/ai/openai-compatible/gate-token";
import { buildChatMessages } from "@/lib/ai/openai-compatible/chat-messages";
import { UpstreamRequestQueue } from "@/lib/ai/openai-compatible/upstream-request-queue";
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

    it("tracks O(1) priority positions and notifies subscribers on transitions", async () => {
      const queue = new UpstreamRequestQueue({ key: "test-priority-positions", maxParallel: 1 });
      const { promise: p1, resolve: r1 } = Promise.withResolvers<string>();
      const { promise: p2, resolve: r2 } = Promise.withResolvers<string>();
      const { promise: p3, resolve: r3 } = Promise.withResolvers<string>();

      const t1 = queue.enqueue({
        priority: 0,
        signal: new AbortController().signal,
        run: () => p1,
      });
      const c2 = new AbortController();
      const t2 = queue.enqueue({ priority: 0, signal: c2.signal, run: () => p2 });
      const t3 = queue.enqueue({
        priority: 0,
        signal: new AbortController().signal,
        run: () => p3,
      });
      const tHigh = queue.enqueue({
        priority: 10,
        signal: new AbortController().signal,
        run: () => Promise.resolve("high"),
      });

      expect(queue.getPosition(t1.id)).toMatchObject({ inQueue: false, position: null });
      expect(queue.getPosition(tHigh.id)).toMatchObject({ inQueue: true, position: 1, pending: 3 });
      expect(queue.getPosition(t2.id)).toMatchObject({ inQueue: true, position: 2, pending: 3 });
      expect(queue.getPosition(t3.id)).toMatchObject({ inQueue: true, position: 3, pending: 3 });

      const updates: number[] = [];
      const unsubscribe = queue.subscribePosition(t3.id, (pos) => {
        if (pos.position !== null) updates.push(pos.position);
      });

      c2.abort();
      await expect(t2.started).rejects.toMatchObject({ name: "AbortError" });
      await expect(t2.result).rejects.toMatchObject({ name: "AbortError" });
      await Promise.resolve();
      expect(queue.getPosition(t3.id)).toMatchObject({ inQueue: true, position: 2, pending: 2 });
      expect(updates).toEqual([2]);

      unsubscribe();
      r1("done-1");
      await t1.result;
      await tHigh.result;
      r2("done-2");
      r3("done-3");
      await t3.result;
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
