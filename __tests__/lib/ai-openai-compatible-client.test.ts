import type OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import type { ResponseCreateParamsNonStreaming } from "openai/resources/responses/responses";
import type * as Sentry from "@sentry/nextjs";
import type { isOperationAllowed } from "@/lib/rate-limiter";
import type { streamOpenAiCompatibleChatCompletions } from "@/lib/ai/openai-compatible/openai-compatible-client";
import type {
  OpenAiCompatibleChatCompletionsResponse,
  OpenAiCompatibleResponsesResponse,
} from "@/types/schemas/ai-openai-compatible";

type MockChatCompletionChunk = {
  id: string;
  model: string;
  choices: Array<{ delta: { content?: string } }>;
};
type MockChatCompletionStream = {
  [Symbol.asyncIterator](): AsyncGenerator<MockChatCompletionChunk>;
  finalChatCompletion: () => Promise<OpenAiCompatibleChatCompletionsResponse>;
};
type MockResponsesResult = Pick<OpenAiCompatibleResponsesResponse, "id" | "output"> & {
  output_text?: string;
};
type ChatCompletionsCreate = (
  body: ChatCompletionCreateParamsNonStreaming,
  options?: OpenAI.RequestOptions,
) => Promise<OpenAiCompatibleChatCompletionsResponse>;
type ChatCompletionsStream = (
  body: ChatCompletionCreateParamsStreaming,
  options?: OpenAI.RequestOptions,
) => MockChatCompletionStream;
type ResponsesCreate = (
  body: ResponseCreateParamsNonStreaming,
  options?: OpenAI.RequestOptions,
) => Promise<MockResponsesResult>;
type ResponsesStream = OpenAI["responses"]["stream"];
type StreamChatArgs = Parameters<typeof streamOpenAiCompatibleChatCompletions>[0];

vi.mock("@/lib/rate-limiter", () => ({
  isOperationAllowed: vi.fn<typeof isOperationAllowed>(() => true),
}));

vi.mock("@sentry/nextjs", () => ({
  captureMessage: vi.fn<typeof Sentry.captureMessage>(),
  captureException: vi.fn<typeof Sentry.captureException>(),
}));

describe("OpenAI-Compatible AI client adapter", () => {
  describe("openai-compatible-client adapter", () => {
    it("serializes max reasoning effort for a non-GPT Chat Completions model", async () => {
      vi.resetModules();
      const mockCreate = vi.fn<ChatCompletionsCreate>().mockResolvedValue({
        id: "chatcmpl_2",
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
      class MockOpenAI {
        public chat = {
          completions: { create: mockCreate, stream: vi.fn<ChatCompletionsStream>() },
        };
        public responses = {
          create: vi.fn<ResponsesCreate>(),
          stream: vi.fn<ResponsesStream>(),
        };
      }
      vi.doMock("openai", () => ({ __esModule: true, default: MockOpenAI, OpenAI: MockOpenAI }));
      const { callOpenAiCompatibleChatCompletions } =
        await import("@/lib/ai/openai-compatible/openai-compatible-client");
      await callOpenAiCompatibleChatCompletions({
        baseUrl: "https://example.com",
        apiKey: "test-key",
        tier: "production-a",
        workload: "williamcallahan.com:terminal_chat:live",
        request: {
          model: "qwen/qwen3-32b",
          messages: [{ role: "user", content: "hi" }],
          temperature: 1,
          top_p: 0.9,
          max_tokens: 8192,
          reasoning_effort: "max",
        },
      });
      const payload = mockCreate.mock.calls[0]?.[0];
      const requestOptions = mockCreate.mock.calls[0]?.[1];
      expect(payload?.max_completion_tokens).toBe(8192);
      expect(payload).not.toHaveProperty("max_tokens");
      expect(payload?.top_p).toBe(0.9);
      expect(payload?.reasoning_effort).toBe("max");
      expect(payload?.temperature).toBe(1);
      expect(requestOptions?.headers).toEqual({
        "X-Tier": "production-a",
        "X-User-ID": "williamcallahan.com:terminal_chat:live",
        "X-LGW-Caller-Budget-Ms": "30000",
      });
    });

    it("omits undefined optional fields from chat request", async () => {
      vi.resetModules();
      const mockCreate = vi.fn<ChatCompletionsCreate>().mockResolvedValue({
        id: "chatcmpl_3",
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
      class MockOpenAI {
        public chat = {
          completions: { create: mockCreate, stream: vi.fn<ChatCompletionsStream>() },
        };
        public responses = {
          create: vi.fn<ResponsesCreate>(),
          stream: vi.fn<ResponsesStream>(),
        };
      }
      vi.doMock("openai", () => ({ __esModule: true, default: MockOpenAI, OpenAI: MockOpenAI }));
      const { callOpenAiCompatibleChatCompletions } =
        await import("@/lib/ai/openai-compatible/openai-compatible-client");
      await callOpenAiCompatibleChatCompletions({
        baseUrl: "https://example.com",
        apiKey: "test-key",
        tier: "production-a",
        workload: "williamcallahan.com:terminal_chat:live",
        request: { model: "test-model", messages: [{ role: "user", content: "hi" }] },
      });
      const payload = mockCreate.mock.calls[0]?.[0];
      expect(payload).not.toHaveProperty("temperature");
      expect(payload).not.toHaveProperty("top_p");
      expect(payload).not.toHaveProperty("max_completion_tokens");
      expect(payload).not.toHaveProperty("max_tokens");
      expect(payload).not.toHaveProperty("reasoning_effort");
    });

    it("accepts refusal-only assistant responses from chat completions", async () => {
      vi.resetModules();
      const mockCreate = vi.fn<ChatCompletionsCreate>().mockResolvedValue({
        id: "chatcmpl_refusal",
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              refusal: "I cannot help with that request.",
            },
            finish_reason: "content_filter",
          },
        ],
      });
      class MockOpenAI {
        public chat = {
          completions: { create: mockCreate, stream: vi.fn<ChatCompletionsStream>() },
        };
        public responses = {
          create: vi.fn<ResponsesCreate>(),
          stream: vi.fn<ResponsesStream>(),
        };
      }
      vi.doMock("openai", () => ({ __esModule: true, default: MockOpenAI, OpenAI: MockOpenAI }));
      const { callOpenAiCompatibleChatCompletions } =
        await import("@/lib/ai/openai-compatible/openai-compatible-client");

      const response = await callOpenAiCompatibleChatCompletions({
        baseUrl: "https://example.com",
        apiKey: "test-key",
        tier: "production-a",
        workload: "williamcallahan.com:terminal_chat:live",
        request: {
          model: "test-model",
          messages: [{ role: "user", content: "hello" }],
        },
      });

      expect(response.choices[0]?.message.content).toBeNull();
      expect(response.choices[0]?.message.refusal).toBe("I cannot help with that request.");
    });

    it("maps Responses tool inputs and serializes max reasoning effort", async () => {
      vi.resetModules();
      const mockResponsesCreate = vi.fn<ResponsesCreate>().mockResolvedValue({
        id: "response_1",
        output_text: "ok",
        output: [],
      });
      class MockOpenAI {
        public chat = {
          completions: {
            create: vi.fn<ChatCompletionsCreate>(),
            stream: vi.fn<ChatCompletionsStream>(),
          },
        };
        public responses = { create: mockResponsesCreate, stream: vi.fn<ResponsesStream>() };
      }
      vi.doMock("openai", () => ({
        __esModule: true,
        default: MockOpenAI,
        OpenAI: MockOpenAI,
      }));
      const { callOpenAiCompatibleResponses } =
        await import("@/lib/ai/openai-compatible/openai-compatible-client");
      await callOpenAiCompatibleResponses({
        baseUrl: "https://example.com",
        apiKey: "test-key",
        tier: "production-a",
        workload: "williamcallahan.com:terminal_chat:live",
        request: {
          model: "qwen/qwen3-32b",
          reasoning: { effort: "max" },
          input: [
            { role: "user", content: "find wikipedia" },
            {
              role: "assistant",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "search_bookmarks", arguments: '{"query":"wikipedia"}' },
                },
              ],
            },
            { role: "tool", tool_call_id: "call_1", content: '{"results":[]}' },
          ],
        },
      });
      const payload = mockResponsesCreate.mock.calls[0]?.[0];
      expect(payload?.input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "function_call", call_id: "call_1" }),
          expect.objectContaining({ type: "function_call_output", call_id: "call_1" }),
        ]),
      );
      expect(payload?.reasoning).toEqual({ effort: "max" });
    });

    it("derives responses output_text from refusal output when text output is absent", async () => {
      vi.resetModules();
      const mockResponsesCreate = vi.fn<ResponsesCreate>().mockResolvedValue({
        id: "response_refusal",
        output: [
          {
            type: "message",
            content: [{ type: "refusal", refusal: "I cannot help with that request." }],
          },
        ],
      });
      class MockOpenAI {
        public chat = {
          completions: {
            create: vi.fn<ChatCompletionsCreate>(),
            stream: vi.fn<ChatCompletionsStream>(),
          },
        };
        public responses = { create: mockResponsesCreate, stream: vi.fn<ResponsesStream>() };
      }
      vi.doMock("openai", () => ({
        __esModule: true,
        default: MockOpenAI,
        OpenAI: MockOpenAI,
      }));
      const { callOpenAiCompatibleResponses } =
        await import("@/lib/ai/openai-compatible/openai-compatible-client");

      const response = await callOpenAiCompatibleResponses({
        baseUrl: "https://example.com",
        apiKey: "test-key",
        tier: "production-a",
        workload: "williamcallahan.com:terminal_chat:live",
        request: {
          model: "test-model",
          input: [{ role: "user", content: "hello" }],
        },
      });

      expect(response.output_text).toBe("I cannot help with that request.");
    });

    it("forwards streaming chat callbacks and returns the final completion", async () => {
      vi.resetModules();
      const finalChatCompletion = vi
        .fn<MockChatCompletionStream["finalChatCompletion"]>()
        .mockResolvedValue({
          id: "chatcmpl_1",
          choices: [{ message: { role: "assistant", content: "ok" } }],
        });
      const mockChatStream = vi.fn<ChatCompletionsStream>().mockReturnValue({
        async *[Symbol.asyncIterator]() {
          yield { id: "chatcmpl_1", model: "test-model", choices: [{ delta: { content: "o" } }] };
          yield { id: "chatcmpl_1", model: "test-model", choices: [{ delta: { content: "k" } }] };
        },
        finalChatCompletion,
      });
      class MockOpenAI {
        public chat = {
          completions: { create: vi.fn<ChatCompletionsCreate>(), stream: mockChatStream },
        };
        public responses = {
          create: vi.fn<ResponsesCreate>(),
          stream: vi.fn<ResponsesStream>(),
        };
      }
      vi.doMock("openai", () => ({
        __esModule: true,
        default: MockOpenAI,
        OpenAI: MockOpenAI,
      }));
      const { streamOpenAiCompatibleChatCompletions } =
        await import("@/lib/ai/openai-compatible/openai-compatible-client");
      const onStart = vi.fn<NonNullable<StreamChatArgs["onStart"]>>();
      const onDelta = vi.fn<NonNullable<StreamChatArgs["onDelta"]>>();
      const response = await streamOpenAiCompatibleChatCompletions({
        baseUrl: "https://example.net",
        apiKey: "test-key",
        tier: "production-a",
        workload: "williamcallahan.com:terminal_chat:live",
        affinityKey: "williamcallahan.com:terminal_chat:all-tools:v1",
        request: {
          model: "test-model",
          messages: [{ role: "user", content: "hello" }],
          prompt_cache_key: "williamcallahan.com:terminal_chat:all-tools:v1",
        },
        onStart,
        onDelta,
      });
      expect(mockChatStream.mock.calls[0]?.[0]?.prompt_cache_key).toBe(
        "williamcallahan.com:terminal_chat:all-tools:v1",
      );
      expect(mockChatStream.mock.calls[0]?.[1]?.headers).toEqual({
        "X-Tier": "production-a",
        "X-User-ID": "williamcallahan.com:terminal_chat:live",
        "X-LGW-Caller-Budget-Ms": "180000",
        "X-LGW-First-Byte-Budget-S": "120",
        "X-LGW-Affinity-Key": "williamcallahan.com:terminal_chat:all-tools:v1",
      });
      expect(onStart).toHaveBeenCalledWith({ id: "chatcmpl_1", model: "test-model" });
      expect(onDelta.mock.calls.map(([delta]) => delta)).toEqual(["o", "k"]);
      expect(response.choices[0]?.message.content).toBe("ok");
    });
  });
});
