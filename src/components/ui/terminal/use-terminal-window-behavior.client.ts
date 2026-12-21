"use client";

import { useCallback, useEffect, useRef } from "react";
import type { TerminalWindowBehaviorParams } from "@/types/ui/terminal";

/**
 * Window-level terminal behavior: scroll-to-bottom while maximized, dismissing the maximized
 * view (outside click, Escape), and the global Cmd/Ctrl+K shortcut that restores and focuses it.
 */
export function useTerminalWindowBehavior({
  scrollContainerRef,
  inputRef,
  windowState,
  isMaximized,
  maximizeWindow,
  restoreWindow,
  focusInput,
  registerFocus,
}: TerminalWindowBehaviorParams): void {
  // Track pending focus request from Cmd/Ctrl+K or search hint activation when closed/minimized
  const pendingFocusRef = useRef(false);

  const activateTerminal = useCallback(() => {
    // If terminal is closed or minimized, restore it first
    if (windowState === "closed" || windowState === "minimized") {
      // Mark that we need to focus once the terminal is restored
      pendingFocusRef.current = true;
      restoreWindow();
    } else {
      // Terminal is already visible, focus immediately
      focusInput();
      inputRef.current?.focus();
    }
  }, [windowState, focusInput, inputRef, restoreWindow]);

  useEffect(() => registerFocus?.(activateTerminal), [registerFocus, activateTerminal]);

  // Scroll to the bottom on mount so the latest output is visible.
  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
  }, [scrollContainerRef]);

  // Add effect to scroll to the bottom when maximized
  useEffect(() => {
    // When terminal becomes maximized, scroll to bottom after a brief delay to ensure rendering is complete
    if (isMaximized && scrollContainerRef.current) {
      // Initial scroll attempt
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;

      // Focus the input immediately
      inputRef.current?.focus();

      // Use MutationObserver to detect when content changes and scroll again
      const observer = new MutationObserver(() => {
        // Don't auto-scroll to bottom if SelectionView is active - let it handle its own navigation
        // Check if SelectionView is actually rendered in the DOM (more reliable than closure state)
        if (scrollContainerRef.current?.querySelector('[data-testid="selection-view"]')) {
          return; // Let SelectionView control scrolling during navigation
        }

        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      });

      // Start observing the scroll container for DOM changes
      observer.observe(scrollContainerRef.current, {
        childList: true,
        subtree: true,
        characterData: true,
      });

      // Also set a timeout as a fallback
      const timer = setTimeout(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
        }
      }, 100);

      return () => {
        observer.disconnect();
        clearTimeout(timer);
      };
    }
    return undefined;
  }, [isMaximized, inputRef, scrollContainerRef]);

  // Add effect to register/unregister click outside handler
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (isMaximized && !scrollContainerRef.current?.contains(event.target as Node)) {
        maximizeWindow(); // Toggle back to normal state
      }
    };

    if (isMaximized) {
      document.addEventListener("mousedown", handleClickOutside);
    }

    // Cleanup function to remove the event listener
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [isMaximized, maximizeWindow, scrollContainerRef]);

  // Effect for handling Escape key when maximized
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // Check if maximized and the key is Escape
      if (isMaximized && event.key === "Escape") {
        maximizeWindow(); // Toggle back to normal state
      }
    };

    if (isMaximized) {
      document.addEventListener("keydown", handleKeyDown);
    }

    // Cleanup function to remove the event listener
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isMaximized, maximizeWindow]);

  // Global keyboard shortcut: ⌘K (Mac) or Ctrl+K (Windows/Linux) to focus terminal
  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      // Check for Cmd+K (Mac) or Ctrl+K (Windows/Linux)
      const isCmdOrCtrl = event.metaKey || event.ctrlKey;
      if (isCmdOrCtrl && event.key.toLowerCase() === "k") {
        event.preventDefault();
        activateTerminal();
      }
    };

    document.addEventListener("keydown", handleGlobalKeyDown);

    return () => {
      document.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, [activateTerminal]);

  // Effect to handle pending focus after terminal is restored from closed/minimized state
  useEffect(() => {
    // Only trigger when terminal becomes visible (normal or maximized) and we have a pending focus
    if (pendingFocusRef.current && windowState !== "closed" && windowState !== "minimized") {
      pendingFocusRef.current = false;
      // Use RAF to ensure the input is fully rendered before focusing
      requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [windowState, inputRef]);
}
