import {
  buildOpenAiApiBaseUrl,
  buildChatCompletionsUrl,
  buildUpstreamQueueKey,
  buildResponsesUrl,
  resolvePreferredUpstreamModel,
  resolveOpenAiCompatibleFeatureConfig,
} from "@/lib/ai/openai-compatible/feature-config";
import {
  resolveModelParams,
  resolveFeatureSystemPrompt,
} from "@/app/api/ai/chat/[feature]/feature-defaults";
import { BOOKMARK_ANALYSIS_RESPONSE_FORMAT } from "@/components/features/bookmarks/bookmark-ai-analysis.client";
import { BOOK_ANALYSIS_RESPONSE_FORMAT } from "@/components/features/books/book-ai-analysis.client";
import { PROJECT_ANALYSIS_RESPONSE_FORMAT } from "@/components/features/projects/project-ai-analysis.client";
import type { ParsedRequestBody } from "@/types/schemas/ai-chat";
import type * as Sentry from "@sentry/nextjs";
import type { isOperationAllowed } from "@/lib/rate-limiter";
import type { AiChatClientOptions } from "@/types/ai-openai-compatible-client";

vi.mock("@/lib/rate-limiter", () => ({
  isOperationAllowed: vi.fn<typeof isOperationAllowed>(() => true),
}));

vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn<typeof Sentry.captureMessage>(),
  captureException: vi.fn<typeof Sentry.captureException>(),
}));

describe("OpenAI-Compatible AI configuration and browser client", () => {
  describe("feature-config", () => {
    const originalEnv = { ...process.env };
    beforeEach(() => {
      vi.resetModules();
      process.env = { ...originalEnv };
    });
    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it("builds normalized OpenAI API base URL with /v1", () => {
      expect(buildOpenAiApiBaseUrl("https://example.com")).toBe("https://example.com/v1");
      expect(buildOpenAiApiBaseUrl("https://example.com/v1/")).toBe("https://example.com/v1");
    });

    it("builds chat completions URL with /v1 appended", () => {
      expect(buildChatCompletionsUrl("https://example.com")).toBe(
        "https://example.com/v1/chat/completions",
      );
    });

    it("builds responses URL with /v1 appended", () => {
      expect(buildResponsesUrl("https://example.com")).toBe("https://example.com/v1/responses");
      expect(buildResponsesUrl("https://example.com/v1/")).toBe("https://example.com/v1/responses");
    });

    it("resolves primary and fallback models from comma-separated model lists", () => {
      expect(resolvePreferredUpstreamModel("model-primary,model-fallback")).toEqual({
        primaryModel: "model-primary",
        fallbackModel: "model-fallback",
      });
      expect(resolvePreferredUpstreamModel("model-primary")).toEqual({
        primaryModel: "model-primary",
        fallbackModel: undefined,
      });
    });

    it("builds mode-specific queue keys using the primary model", () => {
      expect(
        buildUpstreamQueueKey({
          baseUrl: "https://example.com",
          model: "model-primary,model-fallback",
          apiMode: "chat_completions",
        }),
      ).toBe("https://example.com/v1/chat/completions::model-primary");
      expect(
        buildUpstreamQueueKey({
          baseUrl: "https://example.com",
          model: "model-primary,model-fallback",
          apiMode: "responses",
        }),
      ).toBe("https://example.com/v1/responses::model-primary");
    });

    it("builds chat completions URL when baseUrl already ends with /v1", () => {
      expect(buildChatCompletionsUrl("https://example.com/v1")).toBe(
        "https://example.com/v1/chat/completions",
      );
      expect(buildChatCompletionsUrl("https://example.com/v1/")).toBe(
        "https://example.com/v1/chat/completions",
      );
    });

    it("prefers the feature-specific URL to the configured default", () => {
      process.env.AI_DEFAULT_OPENAI_BASE_URL = "https://llm.example.com";
      process.env.AI_DEFAULT_LLM_MODEL = "default-model";
      process.env.AI_SEARCH_OPENAI_BASE_URL = "https://feature.example.com";
      process.env.AI_SEARCH_LLM_MODEL = "feature-model";
      process.env.AI_SEARCH_OPENAI_API_KEY = "feature-key";
      const feature = resolveOpenAiCompatibleFeatureConfig("search");
      expect(feature.baseUrl).toBe("https://feature.example.com");
      expect(feature.model).toBe("feature-model");
      expect(feature.apiKey).toBe("feature-key");
      const other = resolveOpenAiCompatibleFeatureConfig("other");
      expect(other.baseUrl).toBe("https://llm.example.com");
      expect(other.model).toBe("default-model");
    });

    it("uses Glimmer for book and bookmark analysis without changing the shared model", () => {
      vi.stubEnv("AI_DEFAULT_OPENAI_BASE_URL", "https://llm.example.com/v1");
      vi.stubEnv("AI_DEFAULT_LLM_MODEL", "default-model");
      vi.stubEnv("AI_BOOK_ANALYSIS_LLM_MODEL", undefined);
      vi.stubEnv("AI_BOOKMARK_ANALYSIS_LLM_MODEL", undefined);

      expect(resolveOpenAiCompatibleFeatureConfig("book-analysis").model).toBe(
        "muse-glimmer-1.5-self-hosted",
      );
      expect(resolveOpenAiCompatibleFeatureConfig("bookmark-analysis").model).toBe(
        "muse-glimmer-1.5-self-hosted",
      );
      expect(resolveOpenAiCompatibleFeatureConfig("terminal_chat").model).toBe("default-model");

      vi.stubEnv("AI_BOOK_ANALYSIS_LLM_MODEL", "pinned-book-model");
      expect(resolveOpenAiCompatibleFeatureConfig("book-analysis").model).toBe("pinned-book-model");
    });

    it("rejects missing upstream configuration instead of using a built-in URL", () => {
      delete process.env.AI_SEARCH_OPENAI_BASE_URL;
      delete process.env.AI_DEFAULT_OPENAI_BASE_URL;
      expect(() => resolveOpenAiCompatibleFeatureConfig("search")).toThrow(
        "Set AI_SEARCH_OPENAI_BASE_URL or AI_DEFAULT_OPENAI_BASE_URL",
      );
    });
  });

  describe("feature-defaults", () => {
    const minimalBody = { userText: "hi" } as ParsedRequestBody;

    it("returns global defaults when feature and request body have no overrides", () => {
      const params = resolveModelParams("unknown_feature", minimalBody);
      expect(params).toEqual({
        temperature: 1,
        topP: 1,
        reasoningEffort: "low",
        maxTokens: 8192,
      });
    });

    it("applies feature defaults for terminal_chat", () => {
      const params = resolveModelParams("terminal_chat", minimalBody);
      expect(params.temperature).toBe(0.7);
      expect(params.reasoningEffort).toBe("low");
      expect(params.topP).toBe(1);
      expect(params.maxTokens).toBe(8192);
    });

    it("keeps omitted structured analysis reasoning at the positive global default", () => {
      const bookmark = resolveModelParams("bookmark-analysis", minimalBody);
      const book = resolveModelParams("book-analysis", minimalBody);
      const project = resolveModelParams("project-analysis", minimalBody);

      expect(bookmark.temperature).toBe(0.2);
      expect(bookmark.reasoningEffort).toBe("low");
      expect(book.temperature).toBe(0.2);
      expect(book.reasoningEffort).toBe("low");
      expect(project.temperature).toBe(0.2);
      expect(project.reasoningEffort).toBe("low");
    });

    it("preserves an explicit general-client reasoning disable", () => {
      const params = resolveModelParams("terminal_chat", {
        userText: "hi",
        reasoning_effort: "none",
      });

      expect(params.reasoningEffort).toBe("none");
    });

    it("consumer request body overrides feature defaults", () => {
      const body = {
        userText: "hi",
        temperature: 0.5,
        top_p: 0.9,
        reasoning_effort: "high",
      } as ParsedRequestBody;
      const params = resolveModelParams("terminal_chat", body);
      expect(params.temperature).toBe(0.5);
      expect(params.topP).toBe(0.9);
      expect(params.reasoningEffort).toBe("high");
    });

    it("resolveFeatureSystemPrompt returns undefined for unknown features without augment", () => {
      expect(resolveFeatureSystemPrompt("unknown", undefined)).toBeUndefined();
    });

    it("resolveFeatureSystemPrompt concatenates feature prompt with augmented prompt", () => {
      const result = resolveFeatureSystemPrompt("terminal_chat", "extra context");
      expect(result).toContain("terminal interface");
      expect(result).toContain("extra context");
    });
  });

  describe("analysis response-format constraints", () => {
    it("enforces non-empty strings and bounded arrays for bookmark analysis", () => {
      const schema = BOOKMARK_ANALYSIS_RESPONSE_FORMAT.json_schema.schema;
      const props = schema.properties;
      expect(props.summary).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.category).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.targetAudience).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.highlights).toEqual(expect.objectContaining({ minItems: 1, maxItems: 6 }));
      expect(props.highlights.items).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.relatedResources).toEqual(expect.objectContaining({ minItems: 1, maxItems: 6 }));
      expect(props.relatedResources.items).toEqual(expect.objectContaining({ minLength: 1 }));
    });

    it("enforces non-empty strings and bounded arrays for book analysis", () => {
      const schema = BOOK_ANALYSIS_RESPONSE_FORMAT.json_schema.schema;
      const props = schema.properties;
      expect(props.summary).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.category).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.idealReader).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.whyItMatters).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.keyThemes).toEqual(expect.objectContaining({ minItems: 1, maxItems: 6 }));
      expect(props.keyThemes.items).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.relatedReading).toEqual(expect.objectContaining({ minItems: 1, maxItems: 6 }));
      expect(props.relatedReading.items).toEqual(expect.objectContaining({ minLength: 1 }));
    });

    it("enforces non-empty strings and bounded arrays for project analysis", () => {
      const schema = PROJECT_ANALYSIS_RESPONSE_FORMAT.json_schema.schema;
      const props = schema.properties;
      expect(props.summary).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.category).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.targetUsers).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.uniqueValue).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.keyFeatures).toEqual(expect.objectContaining({ minItems: 1, maxItems: 6 }));
      expect(props.keyFeatures.items).toEqual(expect.objectContaining({ minLength: 1 }));
      expect(props.relatedProjects).toEqual(expect.objectContaining({ minItems: 1, maxItems: 6 }));
      expect(props.relatedProjects.items).toEqual(expect.objectContaining({ minLength: 1 }));
    });
  });

  function createSseResponse(chunks: string[]): Response {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  }

  describe("browser-client SSE handling", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("returns message_done payload when stream closes without done event", async () => {
      vi.resetModules();
      const fetchMock = vi.fn<typeof fetch>();
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              token: "test-token",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          createSseResponse([
            'event: message_start\r\ndata: {"id":"chatcmpl_refusal","model":"test-model","apiMode":"chat_completions"}\r\n\r\n',
            'event: message_done\r\ndata: {"message":"I cannot help with that request."}\r\n',
          ]),
        );
      vi.stubGlobal("fetch", fetchMock);

      const { aiChat } = await import("@/lib/ai/openai-compatible/browser-client");
      const onStreamEvent = vi.fn<NonNullable<AiChatClientOptions["onStreamEvent"]>>();

      const message = await aiChat(
        "terminal_chat",
        { userText: "hello" },
        {
          onStreamEvent,
        },
      );

      expect(message).toBe("I cannot help with that request.");
      expect(onStreamEvent.mock.calls.map(([event]) => event)).toEqual([
        {
          event: "message_start",
          data: { id: "chatcmpl_refusal", model: "test-model", apiMode: "chat_completions" },
        },
        {
          event: "message_done",
          data: { message: "I cannot help with that request." },
        },
      ]);
    });

    it("accepts done payload metadata when message_done is missing", async () => {
      vi.resetModules();
      const fetchMock = vi.fn<typeof fetch>();
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              token: "test-token",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          createSseResponse([
            'event: done\r\ndata: {"message":"Final response","ragContext":"included"}\r\n\r\n',
          ]),
        );
      vi.stubGlobal("fetch", fetchMock);

      const { aiChat } = await import("@/lib/ai/openai-compatible/browser-client");
      const message = await aiChat("terminal_chat", { userText: "hello" });

      expect(message).toBe("Final response");
    });

    it("rejects a 200 chat response that is JSON instead of SSE", async () => {
      vi.resetModules();
      const fetchMock = vi.fn<typeof fetch>();
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              token: "test-token",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ message: "json payload" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      vi.stubGlobal("fetch", fetchMock);

      const { aiChat } = await import("@/lib/ai/openai-compatible/browser-client");

      await expect(aiChat("terminal_chat", { userText: "hello" })).rejects.toThrow(
        "AI chat expected text/event-stream",
      );

      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "/api/ai/chat/terminal_chat",
        expect.objectContaining({
          headers: expect.objectContaining({
            Accept: "text/event-stream",
          }),
        }),
      );
    });
  });
});
