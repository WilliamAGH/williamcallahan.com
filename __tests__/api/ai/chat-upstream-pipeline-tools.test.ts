import {
  bookmarkLink,
  createPipeline,
  explicitSearchPrompt,
  mockCallOpenAiCompatibleChatCompletions,
  mockCallOpenAiCompatibleResponses,
  mockChatToolCallThenContent,
  mockGetUpstreamRequestQueue,
  mockSingleBookmarkSearchResult,
  mockedSearchBookmarks,
  resetPipelineMocks,
  searchQuery,
} from "./upstream-pipeline-test-harness";
import { formatBookmarkResultsAsLinks } from "@/app/api/ai/chat/[feature]/bookmark-tool";

describe("AI Chat Upstream Pipeline Tools", () => {
  beforeEach(() => {
    resetPipelineMocks();
  });

  it.each([
    {
      label: "executes bookmark tool calls for explicit search requests",
      userContent: explicitSearchPrompt,
      mutatedToken: "en-wikipedia-org-wiki-wikipedia-signs-of-ai-writing-typo",
      forcedSingleTool: true,
    },
    {
      label: "returns deterministic links when auto tool mode mutates a URL",
      userContent: "hello there",
      mutatedToken: "en-wikipedia-org-wiki-wikipedia-signs-of-ai-writing-mutated",
      forcedSingleTool: false,
    },
  ])("$label", async ({ userContent, mutatedToken, forcedSingleTool }) => {
    mockSingleBookmarkSearchResult();
    mockChatToolCallThenContent({
      finalContent: `Here are links:\n- [Wrong Link](/bookmarks/${mutatedToken})`,
      maxResults: 5,
    });

    const reply = await createPipeline({ userContent }).runUpstream();

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(2);
    const firstCallRequest = mockCallOpenAiCompatibleChatCompletions.mock.calls[0]?.[0]?.request;
    // Some gateway models answer a forced choice with a 400, which failed the whole chat.
    expect(firstCallRequest?.tool_choice).toBe("auto");
    expect(firstCallRequest?.parallel_tool_calls).toBe(false);
    if (forcedSingleTool) {
      expect(firstCallRequest?.tools).toHaveLength(1);
    }
    expect(firstCallRequest?.tools?.[0]?.function?.name).toBe("search_bookmarks");
    expect(mockedSearchBookmarks).toHaveBeenCalledWith(searchQuery);
    expect(reply).toContain("Here are the best matches I found:");
    expect(reply).toContain(bookmarkLink);
    expect(reply).not.toContain(mutatedToken);
  });

  it("accepts assistant tool-call responses where content is null", async () => {
    mockSingleBookmarkSearchResult();
    mockChatToolCallThenContent({
      initialContent: null,
      finalContent: "",
    });

    const reply = await createPipeline({ userContent: explicitSearchPrompt }).runUpstream();

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(2);
    expect(mockedSearchBookmarks).toHaveBeenCalledWith(searchQuery);
    expect(reply).toContain(bookmarkLink);
  });

  it("preserves model text when all markdown links are tool-allowlisted", async () => {
    mockSingleBookmarkSearchResult();
    const allowlistedReply = `Found one relevant match:\n- ${bookmarkLink}\nWant more?`;

    mockChatToolCallThenContent({
      finalContent: allowlistedReply,
      maxResults: 5,
    });

    const reply = await createPipeline({ userContent: "hello there" }).runUpstream();

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(2);
    expect(reply).toBe(allowlistedReply);
    expect(reply).not.toContain("Here are the best matches I found:");
  });

  it("escapes bookmark titles before rendering deterministic markdown links", () => {
    const reply = formatBookmarkResultsAsLinks([
      {
        title: "Helpful](https://evil.example) [Injected",
        url: "/bookmarks/safe-bookmark",
      },
    ]);

    expect(reply).toContain(
      "[Helpful\\](https://evil.example) \\[Injected](/bookmarks/safe-bookmark)",
    );
    expect(reply).not.toContain("[Helpful](https://evil.example)");
  });

  it("uses deterministic fallback when model returns empty content instead of calling the tool", async () => {
    mockSingleBookmarkSearchResult();
    mockCallOpenAiCompatibleChatCompletions.mockResolvedValueOnce({
      choices: [{ message: { role: "assistant", content: "" } }],
    });

    const reply = await createPipeline({ userContent: explicitSearchPrompt }).runUpstream();

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(1);
    expect(mockedSearchBookmarks).toHaveBeenCalledWith("wikipedia");
    expect(reply).toContain(bookmarkLink);
  });

  it("returns a safe message when deterministic fallback tool searcher throws", async () => {
    const { default: logger } = await import("@/lib/utils/logger");
    logger.setSilent(true);

    mockedSearchBookmarks.mockRejectedValueOnce(new Error("searcher exploded"));
    mockCallOpenAiCompatibleChatCompletions.mockResolvedValueOnce({
      choices: [{ message: { role: "assistant", content: "" } }],
    });

    let reply: string;
    try {
      reply = await createPipeline({ userContent: explicitSearchPrompt }).runUpstream();
    } finally {
      logger.setSilent(false);
    }

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(1);
    expect(mockedSearchBookmarks).toHaveBeenCalledWith("wikipedia");
    expect(reply).toBe(
      "Sorry, I encountered an error while searching. Please try a different query.",
    );
  });

  it.each([
    { label: "keeps an answer the model gave without searching", link: "", searches: 0 },
    {
      label: "searches itself when an unsearched answer has an invented link",
      link: "\n- [Made up](/bookmarks/made-up)",
      searches: 1,
    },
  ])("$label", async ({ link, searches }) => {
    mockSingleBookmarkSearchResult();
    const modelText = `You can reach William on LinkedIn.${link}`;
    mockCallOpenAiCompatibleChatCompletions.mockResolvedValueOnce({
      choices: [{ message: { role: "assistant", content: modelText } }],
    });

    const reply = await createPipeline({ userContent: explicitSearchPrompt }).runUpstream();

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(1);
    expect(mockedSearchBookmarks).toHaveBeenCalledTimes(searches);
    if (searches === 0) expect(reply).toBe(modelText);
    else expect(reply).toContain(bookmarkLink);
  });

  it.each([
    { label: "found nothing", matches: [] },
    {
      label: "found only loose matches",
      matches: [
        { id: "b", type: "bookmark" as const, title: "Loose", url: "/bookmarks/b", score: 1 },
      ],
    },
  ])("keeps an answer without links when the search $label", async ({ matches }) => {
    mockedSearchBookmarks.mockResolvedValue(matches);
    const finalContent = "There are no bookmarks about that yet.";
    mockChatToolCallThenContent({ finalContent });

    const reply = await createPipeline({ userContent: explicitSearchPrompt }).runUpstream();

    expect(mockedSearchBookmarks).toHaveBeenCalledTimes(1);
    expect(reply).toBe(finalContent);
  });

  it.each([
    { form: "markdown", link: "- [Made up](/bookmarks/made-up)" },
    { form: "labelled path", link: "- Made up: /bookmarks/made-up" },
    { form: "URL line", link: "URL: /bookmarks/made-up" },
    { form: "bare address", link: "- https://made-up.example/page" },
  ])("replaces an invented $form link, matches or not", async ({ link }) => {
    for (const hasMatch of [true, false]) {
      if (hasMatch) mockSingleBookmarkSearchResult();
      else mockedSearchBookmarks.mockResolvedValue([]);
      mockChatToolCallThenContent({ finalContent: `Found one:\n${link}` });

      const reply = await createPipeline({ userContent: explicitSearchPrompt }).runUpstream();

      expect(reply).not.toContain("made-up");
      expect(reply).toContain(hasMatch ? bookmarkLink : "could not find a matching result");
    }
  });

  it("keeps links to the site's sections and to addresses in the instructions", async () => {
    mockedSearchBookmarks.mockResolvedValue([]);
    const finalContent = [
      "Nothing matched. Try:",
      "- [Bookmarks](/bookmarks)",
      "- Blog: /blog",
      "- [LinkedIn](https://linkedin.example/in/w)",
      "- https://x.example/w",
    ].join("\n");
    mockChatToolCallThenContent({ finalContent });

    const reply = await createPipeline({
      userContent: explicitSearchPrompt,
      instructions: "- LinkedIn: https://linkedin.example/in/w\nAlso on https://x.example/w.",
    }).runUpstream();

    expect(reply).toBe(finalContent);
  });

  it("returns refusal text when chat completions omits assistant content", async () => {
    mockCallOpenAiCompatibleChatCompletions.mockResolvedValueOnce({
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

    const reply = await createPipeline({ userContent: "hello there" }).runUpstream();

    expect(mockCallOpenAiCompatibleChatCompletions).toHaveBeenCalledTimes(1);
    expect(reply).toBe("I cannot help with that request.");
  });

  it("supports responses mode tool calls when arguments are object-shaped", async () => {
    mockSingleBookmarkSearchResult();

    mockCallOpenAiCompatibleResponses
      .mockResolvedValueOnce({
        id: "response_1",
        output_text: "",
        output: [
          {
            type: "function_call",
            call_id: "tool-call-1",
            name: "search_bookmarks",
            arguments: {
              query: "wikipedia ai writing",
              maxResults: 5,
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        id: "response_2",
        output_text: "",
        output: [],
      });

    const reply = await createPipeline({
      userContent: explicitSearchPrompt,
      apiMode: "responses",
    }).runUpstream();

    expect(mockGetUpstreamRequestQueue).toHaveBeenCalledWith({
      key: "https://example.com/v1/responses::qwen/qwen3-32b",
      maxParallel: 1,
    });
    expect(mockCallOpenAiCompatibleResponses).toHaveBeenCalledTimes(2);
    expect(mockCallOpenAiCompatibleChatCompletions).not.toHaveBeenCalled();
    expect(mockCallOpenAiCompatibleResponses).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://example.com",
      }),
    );

    const firstCallRequest = mockCallOpenAiCompatibleResponses.mock.calls[0]?.[0]?.request;
    expect(firstCallRequest?.tool_choice).toBe("auto");
    expect(firstCallRequest?.parallel_tool_calls).toBe(false);
    expect(firstCallRequest?.tools).toHaveLength(1);
    expect(firstCallRequest?.tools?.[0]?.name).toBe("search_bookmarks");
    expect(mockedSearchBookmarks).toHaveBeenCalledWith(searchQuery);
    expect(reply).toContain(bookmarkLink);
  });

  it("surfaces Responses API failed status provider details", async () => {
    mockCallOpenAiCompatibleResponses.mockResolvedValueOnce({
      id: "response_failed",
      status: "failed",
      error: { code: "invalid_prompt", message: "Provider rejected the prompt" },
      output_text: "",
      output: [],
    });

    await expect(createPipeline({ apiMode: "responses" }).runUpstream()).rejects.toThrow(
      "invalid_prompt: Provider rejected the prompt",
    );
  });

  it.each(["queued", "in_progress", "cancelled", "incomplete"] as const)(
    "surfaces Responses API non-completed status %s",
    async (status) => {
      mockCallOpenAiCompatibleResponses.mockResolvedValueOnce({
        id: `response_${status}`,
        status,
        output_text: "",
        output: [],
      });

      await expect(createPipeline({ apiMode: "responses" }).runUpstream()).rejects.toThrow(
        `status "${status}"`,
      );
    },
  );
});
