import type { Mock } from "vitest";
import React from "react"; // Ensure React is imported first
import { render, screen, fireEvent, waitFor, renderHook, act } from "@testing-library/react";
import { Terminal } from "../../../../src/components/ui/terminal/terminal-implementation.client";
import { TerminalProvider } from "../../../../src/components/ui/terminal/terminal-context.client";
import { useTerminal } from "../../../../src/components/ui/terminal/use-terminal.client";
import { useRegisteredWindowState as useRegisteredWindowStateImported } from "../../../../src/lib/context/global-window-registry-context.client";
import { handleCommand as handleCommandImported } from "../../../../src/components/ui/terminal/commands.client";
import { aiChat as aiChatImported } from "../../../../src/lib/ai/openai-compatible/browser-client";
import type { CommandResult } from "../../../../src/types/terminal";
import type { RegisteredWindowState } from "../../../../src/types/ui/window";

vi.mock("../../../../src/components/ui/terminal/terminal-header", () => ({
  TerminalHeader: () => <div data-testid="mock-terminal-header" />,
}));

vi.mock("next/navigation", () => ({
  useRouter: vi.fn<() => Pick<AppRouter, "push">>(() => ({ push: vi.fn<AppRouter["push"]>() })),
  usePathname: vi.fn<(typeof import("next/navigation"))["usePathname"]>(() => "/"),
}));

vi.mock("../../../../src/lib/context/global-window-registry-context.client", () => ({
  useRegisteredWindowState: vi.fn<typeof useRegisteredWindowStateImported>(),
}));

vi.mock("../../../../src/components/ui/terminal/commands.client", async () => {
  const actual = await vi.importActual<
    typeof import("../../../../src/components/ui/terminal/commands.client")
  >("../../../../src/components/ui/terminal/commands.client");
  return {
    ...actual,
    handleCommand: vi.fn<typeof handleCommandImported>(),
  };
});

vi.mock("../../../../src/lib/ai/openai-compatible/browser-client", () => ({
  aiChat: vi.fn<typeof aiChatImported>(),
}));

import { useRouter as useRouterImported } from "next/navigation";

type AppRouter = ReturnType<typeof useRouterImported>;

const mockUseRegisteredWindowState = useRegisteredWindowStateImported as Mock;
const mockUseRouter = useRouterImported as Mock;
const mockHandleCommand = handleCommandImported as Mock;
const mockAiChat = aiChatImported as Mock;

class Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void = () => {
    throw new Error("Deferred resolve called before initialization");
  };
  reject: (reason?: unknown) => void = () => {
    throw new Error("Deferred reject called before initialization");
  };

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }
}

const createDeferred = <T,>(): Deferred<T> => new Deferred<T>();

const createAbortableCommand = () => {
  const deferred = createDeferred<CommandResult>();
  const handler = (_input: string, signal?: AbortSignal) => {
    if (signal) {
      if (signal.aborted) {
        deferred.reject(signal.reason);
      } else {
        signal.addEventListener(
          "abort",
          () => {
            deferred.reject(signal.reason);
          },
          { once: true },
        );
      }
    }
    return deferred.promise;
  };
  return { deferred, handler };
};

const createAbortableAiChat = () => {
  const deferred = createDeferred<string>();
  const handler = (_feature: string, _payload: unknown, options?: { signal?: AbortSignal }) => {
    const signal = options?.signal;
    if (signal) {
      if (signal.aborted) {
        deferred.reject(signal.reason);
      } else {
        signal.addEventListener(
          "abort",
          () => {
            deferred.reject(signal.reason);
          },
          { once: true },
        );
      }
    }
    return deferred.promise;
  };
  return { deferred, handler };
};

const renderTerminal = () => {
  return render(
    <TerminalProvider>
      <Terminal />
    </TerminalProvider>,
  );
};

describe("Concurrent Command Prevention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseRouter.mockReturnValue({ push: vi.fn<AppRouter["push"]>() });
    mockUseRegisteredWindowState.mockReturnValue({
      windowState: "normal",
      close: vi.fn<RegisteredWindowState["close"]>(),
      minimize: vi.fn<RegisteredWindowState["minimize"]>(),
      maximize: vi.fn<RegisteredWindowState["maximize"]>(),
      restore: vi.fn<RegisteredWindowState["restore"]>(),
    });
  });

  it("disables input during command processing", async () => {
    const { deferred, handler } = createAbortableCommand();
    mockHandleCommand.mockImplementationOnce(handler);

    renderTerminal();
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "blog test" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeDisabled();
    });

    expect(mockHandleCommand).toHaveBeenCalledTimes(1);
    expect(mockHandleCommand).toHaveBeenCalledWith("blog test", expect.any(AbortSignal), {
      isConfigured: false,
      isSignedIn: false,
    });

    deferred.resolve({ results: [] });

    await waitFor(() => {
      expect(screen.getByRole("textbox")).not.toBeDisabled();
    });
  });

  it("prevents multiple concurrent submissions", async () => {
    const { deferred, handler } = createAbortableCommand();
    mockHandleCommand.mockImplementationOnce(handler);

    renderTerminal();
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "blog test" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeDisabled();
    });

    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });

    expect(mockHandleCommand).toHaveBeenCalledTimes(1);

    deferred.resolve({ results: [] });

    await waitFor(() => {
      expect(screen.getByRole("textbox")).not.toBeDisabled();
    });
  });
});

describe("AbortController Cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseRouter.mockReturnValue({ push: vi.fn<AppRouter["push"]>() });
    mockUseRegisteredWindowState.mockReturnValue({
      windowState: "normal",
      close: vi.fn<RegisteredWindowState["close"]>(),
      minimize: vi.fn<RegisteredWindowState["minimize"]>(),
      maximize: vi.fn<RegisteredWindowState["maximize"]>(),
      restore: vi.fn<RegisteredWindowState["restore"]>(),
    });
  });

  it("aborts in-flight requests when component unmounts", async () => {
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const { deferred, handler } = createAbortableCommand();
    mockHandleCommand.mockImplementationOnce(handler);

    const { unmount } = renderTerminal();
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "blog test" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeDisabled();
    });

    unmount();

    await waitFor(() => {
      expect(abortSpy).toHaveBeenCalledWith("unmount");
    });

    abortSpy.mockRestore();
    deferred.resolve({ results: [] });
  });

  it("discards a cleared search instead of writing an error into the cleared history", async () => {
    // use-terminal aborts with the string "clear_exit", and fetch() rejects with
    // signal.reason verbatim, so the rejection is that string and not a
    // DOMException. Treating only DOMException as an abort put a generic error
    // line into the history the user had just cleared.
    const { deferred, handler } = createAbortableCommand();
    mockHandleCommand.mockImplementationOnce(handler);

    const { result } = renderHook(() => useTerminal(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TerminalProvider>{children}</TerminalProvider>
      ),
    });

    act(() => {
      result.current.setInput("blog test");
    });
    await act(async () => {
      void result.current.handleSubmit();
    });

    await waitFor(() => {
      expect(mockHandleCommand).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      result.current.clearAndExitChat();
      await Promise.resolve();
    });

    expect(result.current.history.filter((entry) => entry.type === "error")).toHaveLength(0);

    deferred.resolve({ results: [] });
  });

  it("queues chat messages instead of aborting in-flight requests", async () => {
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");
    const first = createAbortableAiChat();
    const second = createAbortableAiChat();
    mockAiChat.mockImplementationOnce(first.handler).mockImplementationOnce(second.handler);

    const { result } = renderHook(() => useTerminal(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TerminalProvider>{children}</TerminalProvider>
      ),
    });

    act(() => {
      void result.current.sendChatMessage("First request");
      void result.current.sendChatMessage("Second request");
    });

    await waitFor(() => {
      expect(mockAiChat).toHaveBeenCalledTimes(1);
    });

    expect(abortSpy).not.toHaveBeenCalledWith("superseded");

    await act(async () => {
      first.deferred.resolve("First response");
    });

    await waitFor(() => {
      expect(mockAiChat).toHaveBeenCalledTimes(2);
    });

    await act(async () => {
      second.deferred.resolve("Second response");
    });

    abortSpy.mockRestore();
  });

  it("caps queued chat messages at the queue limit", async () => {
    const first = createAbortableAiChat();
    mockAiChat.mockImplementationOnce(first.handler);

    const { result } = renderHook(() => useTerminal(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TerminalProvider>{children}</TerminalProvider>
      ),
    });

    act(() => {
      void result.current.sendChatMessage("First request");
      for (let i = 0; i < 6; i += 1) {
        void result.current.sendChatMessage(`Queued ${i}`);
      }
    });

    await waitFor(() => {
      expect(result.current.queuedCount).toBe(5);
    });

    expect(result.current.queueNotice).toContain("Queue is full");

    act(() => {
      result.current.clearAndExitChat();
    });
  });

  it("surfaces streamed assistant deltas while a chat request is in flight", async () => {
    const deferred = createDeferred<string>();
    let streamOptions:
      | {
          onStreamEvent?: (event: {
            event: "message_start" | "message_delta" | "message_done";
            data: unknown;
          }) => void;
        }
      | undefined;

    mockAiChat.mockImplementationOnce((_feature, _payload, options) => {
      streamOptions = options;
      return deferred.promise;
    });

    const { result } = renderHook(() => useTerminal(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <TerminalProvider>{children}</TerminalProvider>
      ),
    });

    act(() => {
      void result.current.sendChatMessage("Stream test");
    });

    await waitFor(() => {
      expect(mockAiChat).toHaveBeenCalledTimes(1);
    });

    act(() => {
      streamOptions?.onStreamEvent?.({
        event: "message_start",
        data: { id: "chatcmpl_1", model: "test-model", apiMode: "chat_completions" },
      });
      streamOptions?.onStreamEvent?.({
        event: "message_delta",
        data: { delta: "Hel" },
      });
      streamOptions?.onStreamEvent?.({
        event: "message_delta",
        data: { delta: "lo" },
      });
    });

    expect(result.current.aiQueueMessage).toContain("Assistant: Hello");

    await act(async () => {
      deferred.resolve("Hello");
    });

    await waitFor(() => {
      expect(result.current.aiQueueMessage).toBeNull();
    });
  });
});
