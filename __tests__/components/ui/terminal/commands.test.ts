/** Terminal command behavior. */
import { handleCommand } from "@/components/ui/terminal/commands.client";
import { sections, terminalNavigationHelp } from "@/components/ui/terminal/sections";
import { isChatCommand } from "@/types/terminal";

const originalFetch = globalThis.fetch;
const mockFetch = vi.fn<typeof globalThis.fetch>();

globalThis.fetch = mockFetch;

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

function createJsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

describe("Terminal Commands", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  describe("Basic Commands", () => {
    it("should handle clear command", async () => {
      const result = await handleCommand("clear");
      expect(result.clear).toBe(true);
      expect(result.results).toEqual([]);
    });

    it("should enter AI chat mode when called without args", async () => {
      const result = await handleCommand("ai");
      const output: unknown = expect.stringContaining("Entering AI chat");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
    });
  });

  describe("AI Chat Commands", () => {
    it("should perform one-shot AI chat when args are provided", async () => {
      const tokenResponse = createJsonResponse({
        token: "test-token",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });

      const chatResponse = createSseResponse([
        ": open\n\n",
        'event: done\ndata: {"message":"Hello from the assistant."}\n\n',
      ]);

      mockFetch.mockResolvedValueOnce(tokenResponse).mockResolvedValueOnce(chatResponse);

      const result = await handleCommand("ai hello world");

      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        "/api/ai/token",
        expect.objectContaining({
          method: "GET",
          credentials: "include",
        }),
      );

      const headers: unknown = expect.objectContaining({
        "Content-Type": "application/json",
        Authorization: "Bearer test-token",
        Accept: "text/event-stream",
      });
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        "/api/ai/chat/terminal_chat",
        expect.objectContaining({
          method: "POST",
          credentials: "include",
          headers,
        }),
      );

      expect(result.results).toHaveLength(2);
      const [first, second] = result.results;
      expect(first && isChatCommand(first)).toBe(true);
      expect(second && isChatCommand(second)).toBe(true);
      if (!first || !second || !isChatCommand(first) || !isChatCommand(second)) {
        throw new TypeError("Expected chat command results");
      }
      expect(first.role).toBe("user");
      expect(second.role).toBe("assistant");
    });
  });

  describe("Navigation Commands", () => {
    it("navigates to every quick jump shown in help without searching", async () => {
      const help = await handleCommand("help");
      const output: unknown = expect.stringContaining(terminalNavigationHelp.quickJumps);
      expect(help.results[0]).toMatchObject({ type: "text", output });

      for (const [command, section] of Object.entries(sections)) {
        if (section.helpGroup !== "quick-jump") continue;
        const result = await handleCommand(command);
        expect(result.navigation).toBe(section.path);
      }

      expect(sections.techstars.path).toBe("/experience#techstars");
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("Section Search Commands", () => {
    it("should search in blog section", async () => {
      const mockResponse = createJsonResponse([
        {
          id: "test-1",
          type: "blog-post",
          title: "Test Post",
          description: "Test description",
          url: "/blog/test",
          score: 1,
        },
      ]);
      mockFetch.mockResolvedValueOnce(mockResponse);

      const result = await handleCommand("blog test query");

      expect(mockFetch).toHaveBeenCalledWith("/api/search/blog?q=test%20query", {});
      expect(result.selectionItems).toHaveLength(1);
      const output: unknown = expect.stringContaining("Found 1 results in Blog");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
    });

    it("surfaces a blog search API failure instead of reporting no results", async () => {
      using loggedError = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch.mockRejectedValueOnce(new Error("API Error"));

      const result = await handleCommand("blog test query");

      expect(result.results?.[0]).toMatchObject({
        type: "text",
        output: "Error searching blog: API Error",
      });
      expect(loggedError).toHaveBeenCalledExactlyOnceWith(
        "Error searching in section blog:",
        "API Error",
      );
    });

    it("surfaces a non-200 blog search response", async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 500 }));

      const result = await handleCommand("blog test query");

      expect(result.results?.[0]).toMatchObject({
        type: "text",
        output: "Error searching blog: Search API returned 500",
      });
    });

    it("tells the user to wait when the search API rate limit is hit", async () => {
      using loggedError = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 429 }));

      const result = await handleCommand("blog test query");

      const output: unknown = expect.stringContaining("Too many searches in the last minute");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
      expect(loggedError).toHaveBeenCalledExactlyOnceWith(
        "Error searching in section blog:",
        "Too many searches in the last minute. Wait a moment and try again.",
      );
    });

    it("should handle no search results", async () => {
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      const result = await handleCommand("blog no-results");

      const output: unknown = expect.stringContaining("No results found");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
      expect(result.selectionItems).toBeUndefined();
    });

    it("should execute experience search", async () => {
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      const result = await handleCommand("experience test query");
      const output: unknown = expect.stringContaining("No results found");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
    });
  });

  describe("Site-Wide Search", () => {
    it("should perform site-wide search for unknown commands", async () => {
      const mockResponse = createJsonResponse([
        {
          id: "result-1",
          type: "page",
          title: "Result 1",
          description: "Test",
          url: "/test1",
          score: 1,
        },
        {
          id: "result-2",
          type: "page",
          title: "Result 2",
          description: "Test",
          url: "/test2",
          score: 0.9,
        },
      ]);
      mockFetch.mockResolvedValueOnce(mockResponse);

      const result = await handleCommand("unknown command");

      expect(mockFetch).toHaveBeenCalledWith("/api/search/all?q=unknown%20command", {
        headers: { Accept: "text/event-stream" },
      });
      expect(result.selectionItems).toHaveLength(2);
      const output: unknown = expect.stringContaining("Found 2 site-wide results");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
    });

    describe("streamed results", () => {
      const row = (id: string) => ({ id, type: "page", title: id, url: `/${id}`, score: 1 });
      const event = (name: string, body: unknown) =>
        `event: ${name}\ndata: ${JSON.stringify(body)}\n\n`;
      const labels = (entries?: { label: string }[]) => entries?.map(({ label }) => label);

      it("reports the word matches first, then resolves to the full list", async () => {
        const stream =
          event("matches", { results: [row("word")] }) +
          event("done", { results: [row("word"), row("related")] });
        // Split mid-event: a network chunk does not end where an event does.
        mockFetch.mockResolvedValueOnce(
          createSseResponse([stream.slice(0, 30), stream.slice(30, 140), stream.slice(140)]),
        );
        const partials: Awaited<ReturnType<typeof handleCommand>>[] = [];

        const result = await handleCommand("unknown command", undefined, undefined, (partial) =>
          partials.push(partial),
        );

        expect(partials.map((partial) => labels(partial.selectionItems))).toEqual([["word"]]);
        expect(labels(result.selectionItems)).toEqual(["word", "related"]);
        // Both lines hold room for a full count, so the line above the rows wraps the same way.
        const roomFor = 'Found 50 site-wide results for "unknown command"';
        expect([partials[0], result].map((shown) => shown?.results[0])).toEqual([
          expect.objectContaining({ output: roomFor.replace("50", "1"), roomFor }),
          expect.objectContaining({ output: roomFor.replace("50", "2"), roomFor }),
        ]);
      });

      it.each([
        [
          "reports an error",
          event("error", { error: "Failed to perform site-wide search" }),
          "Error during site-wide search: Failed to perform site-wide search",
        ],
        [
          "stops early",
          "",
          "Error during site-wide search: The search ended before all of its results arrived.",
        ],
      ])("says so when the stream %s after the word matches", async (_case, ending, output) => {
        using loggedError = vi.spyOn(console, "error").mockImplementation(() => {});
        mockFetch.mockResolvedValueOnce(
          createSseResponse([event("matches", { results: [row("word")] }), ending]),
        );

        const result = await handleCommand("unknown command");

        expect(result.results[0]).toMatchObject({ type: "text", output });
        // No list of its own: the terminal keeps showing the word matches it already has.
        expect(result.selectionItems).toBeUndefined();
        expect(loggedError).toHaveBeenCalledExactlyOnceWith(
          "Site-wide search API call failed:",
          output.slice("Error during site-wide search: ".length),
        );
      });
    });

    it("focuses bookmarks for site-wide searches made from a bookmarks page", async () => {
      window.history.replaceState({}, "", "/bookmarks/some-slug");
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      try {
        await handleCommand("unknown command");
      } finally {
        window.history.replaceState({}, "", "/");
      }

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/search/all?q=unknown%20command&focus=bookmarks",
        { headers: { Accept: "text/event-stream" } },
      );
    });

    it("focuses bookmarks when the --bookmarks flag is used off the bookmarks page", async () => {
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      await handleCommand("unknown --bookmarks command");

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/search/all?q=unknown%20command&focus=bookmarks",
        { headers: { Accept: "text/event-stream" } },
      );
    });

    it("refuses a bookmarks flag with no search terms instead of sending an empty query", async () => {
      const result = await handleCommand("-b");

      expect(mockFetch).not.toHaveBeenCalled();
      const output: unknown = expect.stringContaining("needs search terms");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
    });

    it("strips the bookmarks flag from a section search instead of sending it as text", async () => {
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      await handleCommand("bookmarks postgres -b");

      expect(mockFetch).toHaveBeenCalledWith("/api/search/bookmarks?q=postgres", expect.anything());
    });

    it("accepts -b as the short form of the bookmarks flag", async () => {
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      await handleCommand("unknown command -b");

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/search/all?q=unknown%20command&focus=bookmarks",
        { headers: { Accept: "text/event-stream" } },
      );
    });

    it("should show not recognized message when no results found", async () => {
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      const result = await handleCommand("unknown command");

      expect(mockFetch).toHaveBeenCalledWith("/api/search/all?q=unknown%20command", {
        headers: { Accept: "text/event-stream" },
      });
      const output: unknown = expect.stringContaining("Command not recognized");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
      expect(result.selectionItems).toBeUndefined();
    });

    it("surfaces a site-wide search API failure instead of 'Command not recognized'", async () => {
      using loggedError = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch.mockRejectedValueOnce(new Error("API Error"));

      const result = await handleCommand("unknown command");

      expect(result.results?.[0]).toMatchObject({
        type: "text",
        output: "Error during site-wide search: API Error",
      });
      expect(loggedError).toHaveBeenCalledExactlyOnceWith(
        "Site-wide search API call failed:",
        "API Error",
      );
    });

    it("surfaces unknown errors in site-wide search", async () => {
      using loggedError = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetch.mockRejectedValueOnce("Not an Error object");

      const result = await handleCommand("unknown command");

      const output: unknown = expect.stringContaining("Error during site-wide search:");
      expect(result.results?.[0]).toMatchObject({ type: "text", output });
      expect(loggedError).toHaveBeenCalledExactlyOnceWith(
        "Site-wide search API call failed:",
        "Unknown error",
      );
    });
  });

  describe("AbortController Support", () => {
    it("should accept and use AbortSignal for blog search", async () => {
      const controller = new AbortController();
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      await handleCommand("blog test", controller.signal);

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/search/blog?q=test",
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("should accept and use AbortSignal for site-wide search", async () => {
      const controller = new AbortController();
      mockFetch.mockResolvedValueOnce(createJsonResponse([]));

      await handleCommand("unknown command", controller.signal);

      expect(mockFetch).toHaveBeenCalledWith(
        "/api/search/all?q=unknown%20command",
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it("propagates an abort so the terminal can discard the superseded command", async () => {
      const controller = new AbortController();
      const abortError = new DOMException("Aborted", "AbortError");

      mockFetch.mockRejectedValueOnce(abortError);

      controller.abort();

      await expect(handleCommand("blog test", controller.signal)).rejects.toBe(abortError);
    });

    it("propagates an abort carrying a string reason, the shape the terminal sends", async () => {
      // use-terminal.client.tsx aborts with "superseded" / "clear_exit" /
      // "unmount", and fetch() rejects with signal.reason verbatim, so the
      // rejection is a plain string rather than a DOMException. Returning an
      // error result here would print a search failure into a cleared terminal.
      for (const reason of ["superseded", "clear_exit", "unmount"]) {
        const controller = new AbortController();
        mockFetch.mockRejectedValueOnce(reason);
        controller.abort(reason);

        await expect(handleCommand("blog test", controller.signal)).rejects.toBe(reason);
      }
    });

    it("propagates a string-reason abort from the site-wide search path too", async () => {
      const controller = new AbortController();
      mockFetch.mockRejectedValueOnce("superseded");
      controller.abort("superseded");

      await expect(handleCommand("unknown command", controller.signal)).rejects.toBe("superseded");
    });

    it("should propagate AbortSignal through all search paths", async () => {
      const controller = new AbortController();
      const rows = [
        {
          id: "test-1",
          type: "blog-post",
          title: "Test",
          description: "Test",
          url: "/test",
          score: 1,
        },
      ];

      for (const [command, section] of Object.entries(sections)) {
        if (section.searchScope === null) continue;
        mockFetch.mockResolvedValueOnce(createJsonResponse(rows));

        const result = await handleCommand(`${command} test`, controller.signal);
        expect(result.selectionItems).toHaveLength(1);

        expect(mockFetch).toHaveBeenLastCalledWith(
          `/api/search/${section.searchScope}?q=test`,
          expect.objectContaining({ signal: controller.signal }),
        );
      }
    });
  });
});
