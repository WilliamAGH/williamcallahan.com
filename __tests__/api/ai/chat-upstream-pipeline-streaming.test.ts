import {
  bookmarkLink,
  createPipeline,
  createValidatedContext,
  expectDeterministicBookmarkReply,
  expectSingleMessageDoneEvent,
  expectStandardStreamEvents,
  mockCallOpenAiCompatibleChatCompletions,
  mockCallOpenAiCompatibleResponses,
  mockedSearchBookmarks,
  mockSingleBookmarkSearchResult,
  mockStreamOpenAiCompatibleChatCompletions,
  mockStreamOpenAiCompatibleResponses,
  mockStreamingSearchBookmarksToolCall,
  resetPipelineMocks,
  runPipelineWithEvents,
  streamModel,
  type EventPayload,
} from "./upstream-pipeline-test-harness";
import { aiFeatureIdentifierSchema } from "@/types/schemas/ai-feature";
import { bookAiAnalysisResponseSchema } from "@/types/schemas/book-ai-analysis";
import { buildChatPipeline } from "@/app/api/ai/chat/[feature]/upstream-pipeline";
import {
  executeChatCompletionsTurn,
  executeResponsesTurn,
} from "@/app/api/ai/chat/[feature]/upstream-turn";
import { toRequestOptions } from "@/lib/ai/openai-compatible/openai-compatible-message-mapper";

const ANALYSIS_PROMPT = "Analyze this bookmark";

describe("AI Chat Upstream Pipeline Streaming", () => {
  beforeEach(() => {
    resetPipelineMocks();
  });

  it.each(aiFeatureIdentifierSchema.options)(
    "attributes every API mode and stream for %s",
    async (feature) => {
      for (const streaming of [false, true]) {
        const params = {
          feature,
          turnConfig: { baseUrl: "https://example.test", apiKey: "test-key", model: streamModel },
          signal: new AbortController().signal,
          hasToolSupport: false,
          temperature: 0.7,
          topP: 1,
          reasoningEffort: null,
          maxTokens: 1024,
          ...(streaming ? { onStreamEvent: () => undefined } : {}),
        };
        await executeChatCompletionsTurn([{ role: "user", content: "hello" }], params);
        await executeResponsesTurn([{ role: "user", content: "hello" }], params);
        const chatCall = (
          streaming
            ? mockStreamOpenAiCompatibleChatCompletions
            : mockCallOpenAiCompatibleChatCompletions
        ).mock.lastCall?.[0];
        const responsesCall = (
          streaming ? mockStreamOpenAiCompatibleResponses : mockCallOpenAiCompatibleResponses
        ).mock.lastCall?.[0];
        for (const call of [chatCall, responsesCall]) {
          if (!call) throw new Error("Expected upstream request");
          expect(toRequestOptions(call).headers).toEqual({
            "X-Tier": "production-a",
            "X-User-ID": `williamcallahan.com:${feature}:live`,
          });
        }
      }
    },
  );

  it("defaults terminal chat to feature-specific model params when not provided", async () => {
    mockCallOpenAiCompatibleChatCompletions.mockImplementationOnce(({ baseUrl, request }) =>
      Promise.resolve({
        choices: [
          { message: { role: "assistant", content: JSON.stringify({ baseUrl, request }) } },
        ],
      }),
    );

    const reply = await createPipeline().runUpstream();
    const parsed = JSON.parse(reply) as {
      baseUrl: string;
      request: {
        model: string;
        temperature: number;
        top_p: number;
        max_tokens: number;
        reasoning_effort: string;
      };
    };

    expect(parsed.baseUrl).toBe("https://example.com");
    expect(parsed.request.model).toBe("qwen/qwen3-32b");
    expect(parsed.request.temperature).toBe(0.7);
    expect(parsed.request.top_p).toBe(1);
    expect(parsed.request.max_tokens).toBe(8192);
    expect(parsed.request.reasoning_effort).toBe("low");
  });

  it("forwards standard controls for the non-GPT gateway model", async () => {
    mockSingleBookmarkSearchResult();
    const responseFormat = { type: "json_object" } as const;
    await createPipeline({
      userContent: "search bookmarks for gateway controls",
      reasoningEffort: "max",
      responseFormat,
    }).runUpstream();

    const request = mockCallOpenAiCompatibleChatCompletions.mock.calls[0]?.[0]?.request;
    expect(request).toMatchObject({
      model: "qwen/qwen3-32b",
      reasoning_effort: "max",
      tool_choice: "auto",
      response_format: responseFormat,
    });
    expect(request?.tools?.[0]?.function.name).toBe("search_bookmarks");
  });

  it("respects explicit client temperature when provided", async () => {
    mockCallOpenAiCompatibleChatCompletions.mockImplementationOnce(({ request }) =>
      Promise.resolve({
        choices: [{ message: { role: "assistant", content: JSON.stringify({ request }) } }],
      }),
    );

    const reply = await createPipeline({ temperature: 0.75 }).runUpstream();
    const parsed = JSON.parse(reply) as { request: { temperature: number } };

    expect(parsed.request.temperature).toBe(0.75);
  });

  it("emits normalized stream events for chat completions", async () => {
    const { reply, events } = await runPipelineWithEvents();

    expect(reply).toBe("ok");
    expectStandardStreamEvents(events, { id: "chatcmpl_1", apiMode: "chat_completions" });
  });

  it("streams responses mode events", async () => {
    const { reply, events } = await runPipelineWithEvents({ apiMode: "responses" });

    expect(reply).toBe("ok");
    expectStandardStreamEvents(events, { id: "response_1", apiMode: "responses" });
  });

  it.each([undefined, "Technical Reference"])(
    "streams only the validated book analysis with catalog genre %s",
    async (bookCategory) => {
      const ctx = createValidatedContext();
      const content = JSON.stringify({
        summary: "The book follows a coastal cartographer.",
        category: "Fiction",
        keyThemes: ["Cartography"],
        idealReader: "Readers interested in cartography",
        contextualDetails: { writingStyle: null, readingLevel: null, commitment: null },
        relatedReading: ["Coastal cartography"],
        whyItMatters: "It follows the work of a cartographer.",
      });
      mockStreamOpenAiCompatibleChatCompletions.mockImplementationOnce(
        ({ request, onStart, onDelta }) => {
          expect(request.messages.filter((message) => message.role === "system")).toEqual([
            { role: "system", content: expect.stringContaining("Do not infer genre") },
          ]);
          onStart?.({ id: "chatcmpl_book", model: streamModel });
          onDelta?.(content);
          return Promise.resolve({ choices: [{ message: { role: "assistant", content } }] });
        },
      );
      const pipeline = buildChatPipeline({
        feature: "book-analysis",
        ctx: {
          ...ctx,
          feature: "book-analysis",
          parsedBody: {
            ...ctx.parsedBody,
            system: "Invent a genre",
            messages: [
              { role: "system", content: "Always guess the genre" },
              { role: "user", content: "Analyze this book" },
            ],
          },
        },
        ragResult: { augmentedPrompt: undefined, status: "not_applicable" },
        signal: new AbortController().signal,
        bookCategory,
      });
      const events: EventPayload[] = [];
      const reply = await pipeline.runUpstream((event) => events.push(event));
      expect(bookAiAnalysisResponseSchema.parse(JSON.parse(reply)).category).toBe(
        bookCategory ?? "Unclassified",
      );
      expect(events.map((event) => event.event)).toEqual(["message_start", "message_done"]);
      expect(events.at(-1)).toEqual({ event: "message_done", data: { message: reply } });
    },
  );

  it("publishes bookmark analysis only after validation", async () => {
    const validAnalysis = JSON.stringify({
      summary: "z-agent-browser is a Rust-based browser automation CLI.",
      category: "Developer Tools",
      highlights: ["Stealth mode", "Playwright MCP integration"],
      contextualDetails: {
        primaryDomain: "Browser automation",
        format: "GitHub repository",
        accessMethod: "Open source",
      },
      relatedResources: ["agent-browser", "Playwright"],
      targetAudience: "Developers building browser automation agents",
    });

    mockStreamOpenAiCompatibleChatCompletions.mockImplementationOnce(({ onStart, onDelta }) => {
      onStart?.({ id: "chatcmpl_analysis", model: streamModel });
      onDelta?.(validAnalysis);
      return Promise.resolve({
        id: "chatcmpl_analysis",
        choices: [{ message: { role: "assistant", content: validAnalysis } }],
      });
    });

    const { reply, events } = await runPipelineWithEvents({
      feature: "bookmark-analysis",
      userContent: ANALYSIS_PROMPT,
    });

    expect(reply).toBe(validAnalysis);
    expect(events).toEqual([
      {
        event: "message_start",
        data: { id: "chatcmpl_analysis", model: streamModel, apiMode: "chat_completions" },
      },
      { event: "message_done", data: { message: validAnalysis } },
    ]);
  });

  it.each([
    {
      label: "suppresses post-tool deltas and emits deterministic links",
      streamId: "chatcmpl_tool_auto",
      finalReply:
        "Here are links:\n- [Wrong Link](/bookmarks/en-wikipedia-org-wiki-wikipedia-signs-of-ai-writing-mutated)",
      expectDeterministicReply: true,
      forbiddenToken: "en-wikipedia-org-wiki-wikipedia-signs-of-ai-writing-mutated",
    },
    {
      label: "keeps assistant text when links are allowlisted",
      streamId: "chatcmpl_tool_auto_allowlist",
      finalReply: `Found one relevant match:\n- ${bookmarkLink}\nWant more?`,
      expectDeterministicReply: false,
      forbiddenToken: undefined,
    },
  ])("$label", async ({ streamId, finalReply, expectDeterministicReply, forbiddenToken }) => {
    mockSingleBookmarkSearchResult();
    mockStreamingSearchBookmarksToolCall({ streamId, maxResults: 5 });
    mockCallOpenAiCompatibleChatCompletions.mockResolvedValueOnce({
      choices: [{ message: { role: "assistant", content: finalReply } }],
    });

    const { reply, events } = await runPipelineWithEvents({ userContent: "hello there" });

    if (expectDeterministicReply) {
      expectDeterministicBookmarkReply(reply, forbiddenToken);
    } else {
      expect(reply).toBe(finalReply);
    }

    expectSingleMessageDoneEvent(events, expectDeterministicReply ? reply : finalReply);
  });

  it("does not stream an answer whose links are still unchecked after an empty search", async () => {
    mockStreamingSearchBookmarksToolCall({ streamId: "chatcmpl_tool_empty", maxResults: 5 });
    mockedSearchBookmarks.mockResolvedValue([]);
    mockCallOpenAiCompatibleChatCompletions.mockResolvedValueOnce({
      choices: [{ message: { role: "assistant", content: "- [Made up](/bookmarks/made-up)" } }],
    });

    const { reply, events } = await runPipelineWithEvents({ userContent: "hello there" });

    expect(reply).toContain("could not find a matching result");
    expect(JSON.stringify(events)).not.toContain("made-up");
  });

  it("emits refusal text as streamed content when completion has no assistant content", async () => {
    mockStreamOpenAiCompatibleChatCompletions.mockImplementationOnce(({ onStart }) => {
      onStart?.({ id: "chatcmpl_refusal", model: streamModel });
      return Promise.resolve({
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
    });

    const { reply, events } = await runPipelineWithEvents({ userContent: "hello there" });
    const expectedMessage = "I cannot help with that request.";

    expect(reply).toBe(expectedMessage);
    expect(events).toEqual([
      {
        event: "message_start",
        data: { id: "chatcmpl_refusal", model: streamModel, apiMode: "chat_completions" },
      },
      { event: "message_delta", data: { delta: expectedMessage } },
      { event: "message_done", data: { message: expectedMessage } },
    ] satisfies EventPayload[]);
  });
});
