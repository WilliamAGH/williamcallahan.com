/**
 * Terminal Hook (Client)
 *
 * Custom hook for terminal state and command handling.
 */

"use client";

import type { CommandResult, SelectionEntry } from "@/types/terminal";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useClerkSafe } from "@/hooks/use-clerk-safe.client";
import { handleCommand } from "./commands.client";
import { useTerminalContext } from "./terminal-context.client";
import { isSectionKey, sections } from "./sections";
import { useAiChatQueue } from "./use-ai-chat-queue.client";
import {
  ABORT_REASON_CLEAR_EXIT,
  ABORT_REASON_ROUTE_CHANGE,
  ABORT_REASON_SUPERSEDED,
  ABORT_REASON_UNMOUNT,
  ABORT_REASON_USER_CANCEL,
  isTerminalChatAbortReason,
  type MoreResultsStatus,
  type TerminalChatAbortReason,
} from "@/types/ui/terminal";

export function useTerminal() {
  // Get only history functions from TerminalContext
  const {
    history,
    addToHistory,
    clearHistory,
    removeFromHistory,
    // isReady is no longer part of this context
  } = useTerminalContext();
  const [input, setInput] = useState("");
  const [selection, setSelection] = useState<SelectionEntry[] | null>(null);
  const [moreResults, setMoreResults] = useState<MoreResultsStatus | undefined>(undefined);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [activeApp, setActiveApp] = useState<null | "ai-chat">(null);
  const [aiChatConversationId, setAiChatConversationId] = useState<string>(() =>
    crypto.randomUUID(),
  );
  // Flag to indicate whether a selection list is currently active
  const isSelecting = selection !== null;
  const router = useRouter();
  const { signOut, isSignedIn, isConfigured } = useClerkSafe();
  const inputRef = useRef<HTMLInputElement>(null);
  const animationFrameRef = useRef<number | null>(null);
  const activeCommandController = useRef<AbortController | null>(null);
  const lastSearchController = useRef<AbortController | null>(null);
  const TERMINAL_CHAT_FEATURE = "terminal_chat";
  const {
    queueChatMessage,
    sendImmediateMessage,
    abortChatRequest,
    clearQueue: clearChatQueue,
    isSubmitting: isChatSubmitting,
    queuedCount,
    queueLimit,
    queueNotice,
    aiQueueMessage,
  } = useAiChatQueue({
    history,
    addToHistory,
    conversationId: aiChatConversationId,
    feature: TERMINAL_CHAT_FEATURE,
  });

  const focusInput = useCallback((event?: React.MouseEvent<HTMLDivElement>) => {
    // Only focus if the click target is not a button or inside a button
    if (event && event.target instanceof Element) {
      if (event.target.closest("button")) {
        return; // Don't focus if click was on or inside a button
      }
    }
    inputRef.current?.focus();
  }, []);

  const exitActiveApp = useCallback(() => {
    setActiveApp(null);
    inputRef.current?.focus();
  }, []);

  // Retires the running command here, not when its aborted request settles, so the prompt is
  // usable at once and results that were already on their way are dropped.
  const stopActiveCommand = useCallback((reason: TerminalChatAbortReason) => {
    activeCommandController.current?.abort(reason);
    activeCommandController.current = null;
    setIsSubmitting(false);
  }, []);

  const clearAndExitChat = useCallback(() => {
    abortChatRequest(ABORT_REASON_CLEAR_EXIT);
    clearChatQueue();
    flushSync(() => {
      stopActiveCommand(ABORT_REASON_CLEAR_EXIT);
      clearHistory();
      setSelection(null);
      setInput("");
      setActiveApp(null);
      setAiChatConversationId(crypto.randomUUID());
    });
    inputRef.current?.focus();
  }, [abortChatRequest, clearChatQueue, clearHistory, stopActiveCommand]);

  const cancelActiveRequest = useCallback(() => {
    abortChatRequest(ABORT_REASON_USER_CANCEL);
  }, [abortChatRequest]);

  function parseAiPrefixedCommand(raw: string): { isAiCommand: boolean; userText: string | null } {
    const trimmed = raw.trim();
    if (!trimmed) return { isAiCommand: false, userText: null };

    const firstSpace = trimmed.search(/\s/);
    const cmd = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();

    if (cmd !== "ai" && cmd !== "chat" && cmd !== "ai-chat")
      return { isAiCommand: false, userText: null };

    if (firstSpace === -1) return { isAiCommand: true, userText: null };
    const remainder = trimmed.slice(firstSpace).trim();
    return { isAiCommand: true, userText: remainder || null };
  }

  const sendChatMessage = useCallback(
    async (userText: string): Promise<boolean> => queueChatMessage(userText),
    [queueChatMessage],
  );

  const handleSubmit = async () => {
    if (!input.trim() || isSubmitting) return;

    const commandInput = input.trim();
    const trimmedInput = commandInput.toLowerCase().trim();

    const aiParsed = parseAiPrefixedCommand(commandInput);
    if (aiParsed.isAiCommand && !aiParsed.userText) {
      flushSync(() => {
        setInput("");
        setSelection(null);
        setActiveApp("ai-chat");
        setAiChatConversationId(crypto.randomUUID());
      });
      inputRef.current?.focus();
      return;
    }

    // Handle synchronous 'clear' command separately for atomic update
    if (trimmedInput === "clear") {
      flushSync(() => {
        clearHistory();
        setInput("");
        setAiChatConversationId(crypto.randomUUID());
      });
      // After the synchronous update, the DOM is stable. We can safely focus.
      inputRef.current?.focus();
      return;
    }

    // Abort any previous command still in progress
    if (activeCommandController.current) {
      activeCommandController.current.abort(ABORT_REASON_SUPERSEDED);
    }

    // Create new controller for this command
    const controller = new AbortController();
    activeCommandController.current = controller;

    setIsSubmitting(true);

    if (aiParsed.isAiCommand && aiParsed.userText) {
      const pendingId = crypto.randomUUID();
      try {
        flushSync(() => {
          setInput("");
        });
        addToHistory({
          type: "text",
          id: pendingId,
          input: "",
          output: "Thinking…",
          timestamp: Date.now(),
        });
        await sendImmediateMessage(aiParsed.userText, controller.signal);
      } finally {
        removeFromHistory(pendingId);
        if (activeCommandController.current === controller) {
          activeCommandController.current = null;
        }
        setIsSubmitting(false);
        inputRef.current?.focus();
      }
      return;
    }

    const parts = trimmedInput.split(" ");
    const command = parts[0] || "";
    const args = parts.slice(1);

    const sectionDefinition = command && isSectionKey(command) ? sections[command] : null;
    const searchScope =
      sectionDefinition !== null && args.length > 0 ? sectionDefinition.searchScope : null;
    const isSiteWideSearch =
      command.length > 0 &&
      ![
        "help",
        "clear",
        "schema",
        "schema.org",
        "upload",
        "admin",
        "auth",
        "sign-in",
        "signin",
        "login",
        "sign-out",
        "signout",
        "logout",
      ].includes(command) &&
      (sectionDefinition === null || (args.length > 0 && sectionDefinition.searchScope === null));
    const isSearchCommand = searchScope !== null || isSiteWideSearch;

    const commandId = crypto.randomUUID();

    if (isSearchCommand) {
      lastSearchController.current = controller;
      addToHistory({
        type: "searching",
        id: commandId,
        input: commandInput,
        query: searchScope === null ? trimmedInput : args.join(" "),
        ...(searchScope === null ? {} : { scope: searchScope }),
        timestamp: Date.now(),
      });
    }

    let firstRowCount = 0;
    const showResult = (result: CommandResult) => {
      // Remove the temporary searching message if we added one
      if (isSearchCommand) {
        removeFromHistory(commandId);
      }
      if (result.selectionItems) {
        setSelection(result.selectionItems);
      }
      for (const res of result.results) {
        addToHistory(res);
      }
    };

    try {
      // Clear input immediately to provide instant feedback
      flushSync(() => {
        setInput("");
      });

      const result = await handleCommand(
        commandInput,
        controller.signal,
        { isSignedIn, isConfigured },
        (partial) => {
          if (controller.signal.aborted) return;
          firstRowCount = partial.selectionItems?.length ?? 0;
          setMoreResults("finding");
          showResult(partial);
        },
      );
      // The reader may have picked a row or canceled as the last results arrived.
      controller.signal.throwIfAborted();
      if (firstRowCount > 0 && !result.selectionItems) {
        // Only a failure ends without a list. The rows on screen are still good, so it is reported
        // below them: a new history line would push them down.
        setMoreResults("failed");
        return;
      }
      const isExtended = (result.selectionItems?.length ?? 0) > firstRowCount;
      setMoreResults(firstRowCount === 0 ? undefined : isExtended ? "added" : "none");
      showResult(result);

      if (result.results.length === 0 && !result.selectionItems) {
        // If handleCommand returns no results and no selection, still add the input
        addToHistory({
          type: "text",
          id: crypto.randomUUID(),
          input: commandInput,
          output: "",
          timestamp: Date.now(),
        });
      }

      if (result.navigation) {
        router.push(result.navigation);
      }

      // Handle special actions (e.g., signOut)
      if (result.action === "signOut") {
        try {
          await signOut({ redirectUrl: "/" });
        } catch (signOutError) {
          console.error("[Terminal] Sign out failed:", signOutError);
          addToHistory({
            type: "error",
            id: crypto.randomUUID(),
            input: commandInput,
            error: "Failed to sign out. Please try again or refresh the page.",
            timestamp: Date.now(),
          });
        }
      }
    } catch (error: unknown) {
      // Handle abort specifically
      if (controller.signal.aborted) {
        const reason: unknown = controller.signal.reason;
        if (reason === ABORT_REASON_ROUTE_CHANGE) {
          setSelection(null);
        }
        if (!isTerminalChatAbortReason(reason)) {
          addToHistory({
            type: "error",
            id: crypto.randomUUID(),
            input: commandInput,
            error: "Request was aborted unexpectedly.",
            timestamp: Date.now(),
          });
        }
        // Remove the temporary searching message if we added one
        if (isSearchCommand) {
          removeFromHistory(commandId);
        }
        return; // Exit early without setting error message
      }

      console.error(
        "Command execution error:",
        error instanceof Error ? error.message : "Unknown error",
      );

      // Remove the temporary searching message if we added one
      if (isSearchCommand) {
        removeFromHistory(commandId);
      }

      // Add a generic error to history for unexpected failures
      addToHistory({
        type: "error",
        id: crypto.randomUUID(),
        input: commandInput,
        error: "An unexpected error occurred. Please try again.",
        timestamp: Date.now(),
      });
    } finally {
      // A command that was stopped or superseded no longer owns the prompt.
      if (activeCommandController.current === controller) {
        activeCommandController.current = null;
        setIsSubmitting(false);

        // Ensure focus is maintained after async operations complete. After leaving the page it
        // would open the keyboard on a phone.
        if (
          !controller.signal.aborted &&
          inputRef.current &&
          document.activeElement !== inputRef.current
        ) {
          inputRef.current.focus();
        }
      }
    }
  };

  const handleSelection = useCallback(
    (item: SelectionEntry) => {
      stopActiveCommand(ABORT_REASON_USER_CANCEL);
      setSelection(null);
      if (item.path) {
        router.push(item.path);

        // For paths with hash fragments (like /bookmarks#id)
        const id = item.path.split("#")[1];
        if (id) {
          // Cancel any existing animation frame
          if (animationFrameRef.current) {
            cancelAnimationFrame(animationFrameRef.current);
            animationFrameRef.current = null;
          }

          let attempts = 0;
          const MAX_ATTEMPTS = 20; // ~333ms at 60fps

          const checkElement = () => {
            const element = document.getElementById(id);
            if (element) {
              element.scrollIntoView({ behavior: "smooth" });
              animationFrameRef.current = null;
            } else if (attempts < MAX_ATTEMPTS) {
              attempts++;
              animationFrameRef.current = requestAnimationFrame(checkElement);
            } else {
              // Max attempts reached, cleanup
              animationFrameRef.current = null;
            }
          };

          // Start checking after navigation
          animationFrameRef.current = requestAnimationFrame(checkElement);
        }
      }
    },
    [router, stopActiveCommand],
  );

  // Cancel search selection and clear terminal - EXACT same behavior as "clear" command
  const cancelSelection = useCallback(() => {
    flushSync(() => {
      stopActiveCommand(ABORT_REASON_USER_CANCEL);
      setSelection(null);
      clearHistory();
      setInput("");
      setAiChatConversationId(crypto.randomUUID());
    });
    inputRef.current?.focus();
  }, [clearHistory, stopActiveCommand]);

  // Leaving the page (a link, or the browser's Back button) ends a search that is still running:
  // its results belong to the page left behind, and must not open a list on the next one.
  const pathname = usePathname();
  const searchedPathRef = useRef(pathname);
  useEffect(() => {
    if (searchedPathRef.current === pathname) return;
    searchedPathRef.current = pathname;
    lastSearchController.current?.abort(ABORT_REASON_ROUTE_CHANGE);
  }, [pathname]);

  // Cleanup animation frame and abort controller on unmount
  useEffect(() => {
    return () => {
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
      if (activeCommandController.current) {
        activeCommandController.current.abort(ABORT_REASON_UNMOUNT);
      }
    };
  }, []);

  return {
    input,
    setInput,
    history, // Return history from context
    selection,
    moreResults,
    handleSubmit,
    handleSelection,
    cancelSelection,
    clearHistory, // Return clearHistory from context
    inputRef,
    focusInput,
    isSelecting,
    isSubmitting,
    isChatSubmitting,
    activeApp,
    exitActiveApp,
    clearAndExitChat,
    sendChatMessage,
    cancelActiveRequest,
    aiChatConversationId,
    aiQueueMessage,
    queuedCount,
    queueLimit,
    queueNotice,
  };
}
