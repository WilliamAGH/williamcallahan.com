import {
  dispatchResponseToolCallsByName,
  extractToolCallsFromResponseOutput,
} from "@/app/api/ai/chat/[feature]/tool-dispatch";

import { searchTags } from "@/lib/search/searchers/tag-search";

vi.mock("@/lib/search/searchers/tag-search", () => ({ searchTags: vi.fn<typeof searchTags>() }));

const tagSearchCall = {
  type: "function_call" as const,
  call_id: "tags-1",
  name: "search_tags",
  arguments: JSON.stringify({ query: "react" }),
};

describe("AI Chat Tool Dispatch (tool-dispatch)", () => {
  it("returns an empty array when output has no function_call items", () => {
    const output: unknown[] = [{ type: "message" }];
    const calls = extractToolCallsFromResponseOutput(output);
    expect(calls).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("extracts schema-valid tool calls and logs drop counts for invalid calls", () => {
    const output: unknown[] = [
      { type: "function_call", call_id: "bad-1", name: "search_bookmarks" },
      {
        type: "function_call",
        call_id: "unknown-1",
        name: "search_not_registered",
        arguments: { query: "x" },
      },
      {
        type: "function_call",
        call_id: "ok-1",
        name: "search_bookmarks",
        arguments: { query: "wikipedia", maxResults: 5 },
      },
    ];

    const calls = extractToolCallsFromResponseOutput(output);

    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.call_id)).toEqual(["unknown-1", "ok-1"]);
    expect(calls[1]?.name).toBe("search_bookmarks");
    expect(typeof calls[1]?.arguments).toBe("string");
    expect(calls[1]?.arguments).toBe(JSON.stringify({ query: "wikipedia", maxResults: 5 }));

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("[WARN] [AI Chat] Dropped responses function_call items"),
      expect.objectContaining({
        totalOutputItems: 3,
        functionCallItems: 3,
        acceptedFunctionCalls: 2,
        droppedInvalidSchema: 1,
      }),
    );
  });

  it("returns function_call_output errors for unknown Responses API tools", async () => {
    const dispatch = await dispatchResponseToolCallsByName([
      {
        type: "function_call",
        call_id: "unknown-1",
        name: "search_not_registered",
        arguments: JSON.stringify({ query: "wikipedia" }),
      },
    ]);

    expect(dispatch.outputs).toEqual([
      {
        type: "function_call_output",
        call_id: "unknown-1",
        output: JSON.stringify({
          query: "",
          results: [],
          totalResults: 0,
          error: 'Unknown tool "search_not_registered"',
        }),
      },
    ]);
    expect(dispatch.failedCallIds).toEqual(["unknown-1"]);
  });

  it("hands the model titles it can write as [Title](/path) links", async () => {
    vi.mocked(searchTags).mockResolvedValueOnce([
      {
        id: "tag:blog:react",
        type: "tag",
        title: "[Blog] > [Tags] > React",
        url: "/blog/tags/react",
        score: 1,
      },
    ]);

    const dispatch = await dispatchResponseToolCallsByName([tagSearchCall]);

    expect(JSON.parse(dispatch.outputs[0]?.output ?? "{}").results).toEqual([
      { title: "Blog > Tags > React", url: "/blog/tags/react" },
    ]);
  });

  it("does not send a failed database query to the model", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(searchTags).mockRejectedValueOnce(
      new Error("Failed query: SELECT secret_column", { cause: new Error("connection refused") }),
    );

    const dispatch = await dispatchResponseToolCallsByName([tagSearchCall]);

    expect(dispatch.failedCallIds).toEqual(["tags-1"]);
    expect(dispatch.outputs[0]?.output).not.toContain("secret_column");
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Tool execution failed"),
      expect.objectContaining({ error: "connection refused" }),
    );
    consoleErrorSpy.mockRestore();
  });
});
