/**
 * Terminal Component
 *
 * A command-line interface component that provides interactive navigation
 * and search functionality. Fully responsive across all device sizes.
 */

"use client";

// Import the new generalized context hook
import { useRegisteredWindowState } from "@/lib/context/global-window-registry-context.client";
import { TERMINAL_WINDOW_ID } from "@/types/ui/window";
import { cn } from "@/lib/utils";
import { TerminalSquare } from "lucide-react"; // Import specific icon
import { useRef } from "react";
import { CommandInput } from "./command-input.client";
import { History } from "./history";
import { SelectionView } from "./selection-view.client";
// Import the history context hook
import { useTerminalContext } from "./terminal-context.client";
import { TerminalHeader } from "./terminal-header";
import { useTerminal } from "./use-terminal.client";
import { useTerminalInteractionGuards } from "./use-terminal-interaction-guards.client";
import { useTerminalWindowBehavior } from "./use-terminal-window-behavior.client";
import { AiChatHeader, AiChatInput, AiChatEmptyState } from "./ai-chat-tui.client";

export function Terminal() {
  // Ref for the scrollable content area
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  // --- Get State from Hooks ---
  // History state from TerminalContext
  const { history: terminalHistory } = useTerminalContext();

  // Register this window instance and get its state/actions
  /**
   * IMPORTANT: The terminal should always register in the `normal` state.
   * Do NOT change the `initialState` argument to "closed" or "minimized" —
   * doing so hides the terminal on initial render and breaks expected UX.
   */
  const {
    windowState,
    close: closeWindow, // Rename actions for consistency if desired
    minimize: minimizeWindow,
    maximize: maximizeWindow,
    restore: restoreWindow, // Used by ⌘K shortcut to restore closed/minimized terminal
    registerFocus,
  } = useRegisteredWindowState(TERMINAL_WINDOW_ID, TerminalSquare, "Restore Terminal", "normal");

  // Local terminal interaction logic (input, selection, etc.)
  const {
    input,
    setInput,
    // history is now managed by useTerminalHistory, remove from here if useTerminal doesn't need it internally
    selection,
    moreResults,
    handleSubmit,
    handleSelection,
    cancelSelection,
    inputRef,
    focusInput,
    isSubmitting: isCommandSubmitting,
    isChatSubmitting,
    activeApp,
    clearAndExitChat,
    sendChatMessage,
    cancelActiveRequest,
    aiQueueMessage,
    queuedCount,
    queueLimit,
    queueNotice,
  } = useTerminal();

  const isMaximized = windowState === "maximized";

  useTerminalWindowBehavior({
    scrollContainerRef,
    inputRef,
    windowState,
    isMaximized,
    maximizeWindow,
    restoreWindow,
    focusInput,
    registerFocus,
  });
  useTerminalInteractionGuards({
    scrollContainerRef,
    selection,
    activeApp,
    cancelSelection,
    clearAndExitChat,
    focusInput,
  });

  // --- Conditional Rendering ---

  // Closed or minimized windows are hidden - the FloatingTerminalButton handles restoration
  if (windowState === "closed" || windowState === "minimized") {
    return null;
  }

  // Render content immediately with visibility handling to prevent flicker.
  // Use CSS opacity transition instead of conditional rendering for registration state.
  // This ensures the same DOM structure is rendered on server and client.

  // Render normal or maximized view
  // Define class sets for clarity
  const commonTerminalClasses =
    "bg-[#1a1b26] border border-gray-700 font-mono text-sm cursor-text overflow-hidden flex flex-col shadow-xl";
  // Margin handled with responsive utilities
  // Add z-10 to ensure it stays below the mobile menu dropdown
  const normalTerminalClasses =
    "relative z-10 mx-auto mt-4 mb-4 sm:mt-8 sm:mb-8 w-full max-w-[calc(100vw-2rem)] sm:max-w-3xl p-4 sm:p-6 rounded-lg";
  const maximizedTerminalClasses =
    "fixed left-0 right-0 top-14 bottom-0 z-[60] w-full h-[calc(100vh-56px)] p-6 border-0 rounded-none"; // Full window below nav

  // Define classes for the inner scrollable area
  const commonScrollClasses = "text-gray-300 custom-scrollbar overflow-y-auto";
  const normalScrollClasses = "max-h-[300px] sm:max-h-[400px]";
  const maximizedScrollClasses = "flex-grow"; // No padding here, handled by outer div now

  return (
    <>
      {/* Backdrop for maximized state */}
      {isMaximized && (
        <button
          type="button"
          data-testid="terminal-backdrop"
          className="fixed left-0 right-0 top-14 bottom-0 z-[59] bg-black/50 backdrop-blur-sm"
          onClick={() => {
            maximizeWindow();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              maximizeWindow();
            }
          }}
          aria-label="Toggle terminal size"
        />
      )}

      {/* Terminal Container - conditionally styled for maximized/normal state */}
      <section
        data-testid="terminal-container"
        className={cn(
          commonTerminalClasses,
          isMaximized ? maximizedTerminalClasses : normalTerminalClasses,
        )}
        aria-label="Terminal"
      >
        {/* Header */}
        <div className="flex-shrink-0">
          <TerminalHeader
            onClose={closeWindow}
            onMinimize={minimizeWindow}
            onMaximize={maximizeWindow}
            isMaximized={isMaximized}
            onClear={clearAndExitChat}
          />
        </div>

        {/* Scrollable Content Area */}
        <section
          className={cn(
            commonScrollClasses,
            isMaximized ? maximizedScrollClasses : normalScrollClasses,
            // On a phone even a short first list nearly fills the box, so it takes the full height
            // at once instead of nudging the page a second time.
            selection && moreResults && !isMaximized && "min-h-[300px] sm:min-h-0",
          )}
          ref={scrollContainerRef}
          aria-label="Terminal content area"
        >
          <div className="whitespace-pre-wrap break-words select-text">
            {/* AI Chat Mode: Header at top */}
            {activeApp === "ai-chat" && <AiChatHeader onClearAndExit={clearAndExitChat} />}

            {/* History: Always rendered, mode determines filtering */}
            {/* In chat mode, shows only chat messages; otherwise shows all */}
            <History
              history={terminalHistory}
              mode={activeApp === "ai-chat" ? "chat" : "default"}
            />

            {/* AI Chat Mode: Empty state when no messages */}
            {activeApp === "ai-chat" &&
              terminalHistory.filter((h) => h.type === "chat").length === 0 && <AiChatEmptyState />}

            {/* Selection view OR Input (mutually exclusive) */}
            {selection ? (
              <SelectionView
                items={selection}
                onSelectAction={handleSelection}
                onExitAction={cancelSelection}
                moreResults={moreResults}
                scrollContainerRef={scrollContainerRef}
              />
            ) : activeApp === "ai-chat" ? (
              <AiChatInput
                isSubmitting={isChatSubmitting}
                queueMessage={aiQueueMessage}
                queuedCount={queuedCount}
                queueLimit={queueLimit}
                queueNotice={queueNotice}
                onSend={sendChatMessage}
                onClearAndExit={clearAndExitChat}
                onCancelRequest={cancelActiveRequest}
              />
            ) : (
              <CommandInput
                ref={inputRef}
                value={input}
                onChange={setInput}
                onSubmit={() => {
                  void handleSubmit();
                }}
                disabled={isCommandSubmitting}
              />
            )}
          </div>
        </section>
      </section>
    </>
  );
}

export default Terminal;
