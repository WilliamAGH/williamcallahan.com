"use client";

import { useEffect } from "react";
import type { TerminalInteractionGuardsParams } from "@/types/ui/terminal";

/**
 * Keyboard and pointer guards while the terminal is visible: global clear shortcuts,
 * dismissing search results on outside taps, keeping page scroll from moving under the
 * terminal, and forwarding navigation keys to the selection view.
 */
export function useTerminalInteractionGuards({
  scrollContainerRef,
  selection,
  activeApp,
  cancelSelection,
  clearAndExitChat,
  focusInput,
}: TerminalInteractionGuardsParams): void {
  // Global keyboard shortcut: Escape / Ctrl+C / Ctrl+X / Ctrl+Z to clear terminal from anywhere
  // This mirrors the global Cmd+K handler pattern - works regardless of focus location
  // Works in: selection mode (search results), normal mode, but NOT AI chat mode (has own handlers)
  useEffect(() => {
    const handleGlobalEscape = (event: KeyboardEvent) => {
      // AI chat mode handles its own keyboard events via AiChatInput
      if (activeApp === "ai-chat") return;

      const isEscape = event.key === "Escape";
      const isCtrlC = event.ctrlKey && event.key.toLowerCase() === "c";
      const isCtrlX = event.ctrlKey && event.key.toLowerCase() === "x";
      const isCtrlZ = event.ctrlKey && event.key.toLowerCase() === "z";

      // For Ctrl+C, Ctrl+X, and Ctrl+Z, check if user has text selected
      // If they do, let the browser handle the native clipboard/undo operation
      if (isCtrlC || isCtrlX || isCtrlZ) {
        const textSelection = window.getSelection();
        if (textSelection && textSelection.toString().length > 0) {
          // User has text selected, allow native copy/cut/undo behavior
          return;
        }
      }

      if (isEscape || isCtrlC || isCtrlX || isCtrlZ) {
        event.preventDefault();
        event.stopPropagation();
        // Selection mode: cancel selection (which also clears)
        // Normal mode: clear terminal
        if (selection) {
          cancelSelection();
        } else {
          clearAndExitChat();
        }
      }
    };

    document.addEventListener("keydown", handleGlobalEscape);
    return () => document.removeEventListener("keydown", handleGlobalEscape);
  }, [selection, cancelSelection, activeApp, clearAndExitChat]);

  // Effect to handle tap/click outside terminal to dismiss search results (mobile-friendly)
  useEffect(() => {
    if (!selection) return undefined;

    const handleClickOutside = (event: MouseEvent | TouchEvent) => {
      const terminalContainer = scrollContainerRef.current?.closest(
        '[data-testid="terminal-container"]',
      );
      if (terminalContainer && !terminalContainer.contains(event.target as Node)) {
        cancelSelection();
      }
    };

    // Use mousedown/touchstart for immediate response (before focus changes)
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("touchstart", handleClickOutside);

    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("touchstart", handleClickOutside);
    };
  }, [selection, cancelSelection, scrollContainerRef]);

  // Effect to handle terminal focus and prevent page scrolling during interaction
  useEffect(() => {
    let terminalContainer: Element | null = null;

    // We need to wait for the ref to be available
    const checkAndSetup = () => {
      terminalContainer =
        scrollContainerRef.current?.closest('[data-testid="terminal-container"]') || null;
    };

    // Check immediately and after a short delay
    checkAndSetup();
    const setupTimer = setTimeout(checkAndSetup, 100);

    const handleWindowKeyDown = (e: KeyboardEvent) => {
      // Re-check in case the ref wasn't available initially
      if (!terminalContainer) {
        checkAndSetup();
      }

      const activeElement = document.activeElement;
      const isTextEntryFocused =
        activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement ||
        (activeElement instanceof HTMLElement && activeElement.isContentEditable);

      // If the terminal is focused or contains the active element, prevent arrow key scrolling
      const isTerminalActive =
        terminalContainer?.contains(document.activeElement) ||
        (e.target instanceof Node && terminalContainer?.contains(e.target));

      if (isTerminalActive) {
        if (isTextEntryFocused) {
          return;
        }

        // Prevent default for navigation keys to stop page scrolling
        if (
          [
            "ArrowUp",
            "ArrowDown",
            "ArrowLeft",
            "ArrowRight",
            "PageUp",
            "PageDown",
            "Home",
            "End",
          ].includes(e.key)
        ) {
          e.preventDefault();
          return;
        }

        // Allow typing spaces when input is focused; otherwise prevent page scroll
        if (e.key === " ") {
          e.preventDefault();
          if (activeApp !== "ai-chat") {
            focusInput();
          }
        }
      }
    };

    const handleContentClick = (event: MouseEvent) => {
      if (
        !selection &&
        activeApp !== "ai-chat" &&
        event.target instanceof Node &&
        scrollContainerRef.current?.contains(event.target)
      ) {
        focusInput();
      }
    };

    const handleWheel = (e: WheelEvent) => {
      // Prevent page scrolling when mouse is over terminal
      if (!terminalContainer) {
        checkAndSetup();
      }

      if (terminalContainer && e.target instanceof Node && terminalContainer.contains(e.target)) {
        const scrollContainer = scrollContainerRef.current;
        if (scrollContainer) {
          const canScrollUp = scrollContainer.scrollTop > 0;
          const canScrollDown =
            scrollContainer.scrollTop < scrollContainer.scrollHeight - scrollContainer.clientHeight;

          // Only prevent page scrolling if terminal can't scroll in that direction
          if ((e.deltaY < 0 && !canScrollUp) || (e.deltaY > 0 && !canScrollDown)) {
            e.preventDefault();
          }
        }
      }
    };

    // Add listeners in capture phase with highest priority
    window.addEventListener("keydown", handleWindowKeyDown, { capture: true, passive: false });
    document.addEventListener("keydown", handleWindowKeyDown, { capture: true, passive: false });
    document.addEventListener("click", handleContentClick);
    window.addEventListener("wheel", handleWheel, { capture: true, passive: false });

    return () => {
      clearTimeout(setupTimer);
      window.removeEventListener("keydown", handleWindowKeyDown, { capture: true });
      document.removeEventListener("keydown", handleWindowKeyDown, { capture: true });
      document.removeEventListener("click", handleContentClick);
      window.removeEventListener("wheel", handleWheel, { capture: true });
    };
  }, [activeApp, focusInput, selection, scrollContainerRef]);

  // Effect for forwarding keyboard events to SelectionView when it's active
  useEffect(() => {
    if (selection && scrollContainerRef.current) {
      const handleContainerKeyDown = (e: KeyboardEvent) => {
        // Forward navigation keys to SelectionView when it's active
        if (["ArrowUp", "ArrowDown", "Enter", "Escape"].includes(e.key)) {
          const selectionView = scrollContainerRef.current?.querySelector(
            '[data-testid="selection-view"]',
          );
          if (selectionView && document.activeElement !== selectionView) {
            // Create and dispatch a synthetic keyboard event to the SelectionView
            const syntheticEvent = new KeyboardEvent("keydown", {
              key: e.key,
              code: e.code,
              shiftKey: e.shiftKey,
              ctrlKey: e.ctrlKey,
              altKey: e.altKey,
              metaKey: e.metaKey,
              bubbles: true,
              cancelable: true,
            });
            selectionView.dispatchEvent(syntheticEvent);
          }
        }
      };

      // Use capture phase to intercept events before they reach other elements
      const container = scrollContainerRef.current;
      container.addEventListener("keydown", handleContainerKeyDown, { capture: true });

      return () => {
        container.removeEventListener("keydown", handleContainerKeyDown, { capture: true });
      };
    }
    return undefined;
  }, [selection, scrollContainerRef]);
}
