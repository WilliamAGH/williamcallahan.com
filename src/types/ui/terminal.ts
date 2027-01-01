/**
 * Terminal Component Types
 *
 * SCOPE: Types for the interactive terminal component and its sub-components.
 */

// Import discriminated union types from domain
import type { RefObject } from "react";
import type { SelectionEntry, TerminalCommand } from "../terminal";
import type { WindowStateValue } from "./window";

// Terminal Component Types
export interface TerminalProps {
  /** Optional callback when navigation occurs */
  onNavigate?: (path: string) => void;
  /** Initial command history */
  initialHistory?: TerminalCommand[];
  maxItems?: number;
}

export interface CommandInputProps {
  /** Current input value */
  value: string;
  /** Callback when input changes */
  onChange: (value: string) => void;
  /** Callback when command is submitted */
  onSubmit: (command: string) => void;
  /** Whether the input is disabled */
  disabled?: boolean;
}

export interface TerminalContextValue {
  /** Current command history */
  history: TerminalCommand[];
  /** Add a command to history */
  addCommand: (command: TerminalCommand) => void;
  /** Clear command history */
  clearHistory: () => void;
  /** Current input value */
  currentInput: string;
  /** Set current input value */
  setCurrentInput: (input: string) => void;
}

export interface TerminalContextType extends TerminalContextValue {
  resetTerminal: () => void;
  addToHistory: (command: TerminalCommand) => void;
  removeFromHistory: (commandId: string) => void;
}

export interface TerminalHeaderProps {
  /** Window title */
  title?: string;
  /** Whether the terminal is active */
  isActive?: boolean;
  /** Optional close callback */
  onClose?: () => void;
  /** Optional minimize callback */
  onMinimize?: () => void;
  /** Optional maximize callback */
  onMaximize?: () => void;
  /** Whether window is maximized */
  isMaximized?: boolean;
  /** Optional clear/reset callback */
  onClear?: () => void;
}

/**
 * What became of the rest of a search whose first rows are already listed: still being found,
 * added below them, not there to add, or lost to a failure.
 */
export type MoreResultsStatus = "finding" | "added" | "none" | "failed";

export interface SelectionViewProps {
  items: Array<{
    id: string;
    label: string;
    description: string;
    path: string;
  }>;
  onSelectAction: (item: { id: string; label: string; description: string; path: string }) => void;
  onExitAction: () => void;
  /** Set for a list whose first rows were shown before the search had finished */
  moreResults?: MoreResultsStatus | undefined;
  /** Ref to the scrollable container that should be kept in sync */
  scrollContainerRef?: React.RefObject<HTMLElement | null>;
}

export interface HistoryProps {
  /** Command history to display */
  history: TerminalCommand[];
  /** Maximum number of commands to show */
  maxItems?: number;
  /**
   * Display mode for filtering history
   * - "default": Show all command types (standard terminal mode)
   * - "chat": Show only chat messages (AI chat mode)
   */
  mode?: "default" | "chat";
}

export interface TerminalWindowStateContextType {
  windowState: WindowStateValue;
  closeWindow: () => void;
  minimizeWindow: () => void;
  maximizeWindow: () => void;
  restoreWindow: () => void;
  isReady: boolean;
}

export interface TerminalWindowStateProviderProps {
  children: React.ReactNode;
  terminalId: string;
  initialState?: WindowStateValue;
}

/**
 * Props for the TerminalSearchHint component
 * Displays a keyboard shortcut badge to hint users to use ⌘K/Ctrl+K
 */
export interface TerminalSearchHintProps {
  /** Context determines the content type referenced in the hint text */
  context?: "bookmarks" | "blog" | "projects" | "books" | "thoughts";
}

// ─────────────────────────────────────────────────────────────────────────────
// AI Chat TUI Component Props
// ─────────────────────────────────────────────────────────────────────────────

/** Props for the AI Chat header bar with exit button */
export interface AiChatHeaderProps {
  /** Callback to clear chat history and exit chat mode */
  onClearAndExit: () => void;
}

/** Props for the AI Chat input field and thinking indicator */
export interface AiChatInputProps {
  /** Whether a request is currently in progress */
  isSubmitting: boolean;
  /** Optional queue status message */
  queueMessage?: string | null;
  /** Number of queued messages waiting to be sent */
  queuedCount: number;
  /** Maximum number of queued messages allowed */
  queueLimit: number;
  /** Optional queue notice to display (e.g., full queue) */
  queueNotice?: string | null;
  /** Callback to send a chat message */
  onSend: (userText: string) => Promise<boolean> | boolean;
  /** Callback to clear and exit chat mode */
  onClearAndExit: () => void;
  /** Callback to cancel the current request */
  onCancelRequest: () => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// AI Chat Queue Types
// ─────────────────────────────────────────────────────────────────────────────

export const ABORT_REASON_USER_CANCEL = "user_cancel";
export const ABORT_REASON_SUPERSEDED = "superseded";
export const ABORT_REASON_CLEAR_EXIT = "clear_exit";
export const ABORT_REASON_UNMOUNT = "unmount";
export const ABORT_REASON_ROUTE_CHANGE = "route_change";

/** Every reason the terminal itself passes to AbortController.abort(). */
export const TERMINAL_CHAT_ABORT_REASONS = [
  ABORT_REASON_USER_CANCEL,
  ABORT_REASON_SUPERSEDED,
  ABORT_REASON_CLEAR_EXIT,
  ABORT_REASON_UNMOUNT,
  ABORT_REASON_ROUTE_CHANGE,
] as const;

export type TerminalChatAbortReason = (typeof TERMINAL_CHAT_ABORT_REASONS)[number];

/**
 * fetch() rejects with signal.reason verbatim, so an abort the terminal issued
 * arrives as one of these strings rather than a DOMException. Test the signal
 * for "was this aborted"; test the reason for "did we expect it".
 */
export function isTerminalChatAbortReason(reason: unknown): reason is TerminalChatAbortReason {
  return (TERMINAL_CHAT_ABORT_REASONS as readonly unknown[]).includes(reason);
}

export interface AiChatQueueConfig {
  history: TerminalCommand[];
  addToHistory: (command: TerminalCommand) => void;
  conversationId: string;
  feature: string;
}

export interface AiChatQueueResult {
  queueChatMessage: (userText: string) => boolean;
  sendImmediateMessage: (userText: string, signal?: AbortSignal) => Promise<void>;
  abortChatRequest: (reason: TerminalChatAbortReason) => void;
  clearQueue: () => void;
  isSubmitting: boolean;
  queuedCount: number;
  queueLimit: number;
  queueNotice: string | null;
  aiQueueMessage: string | null;
}

export interface TerminalWindowBehaviorParams {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  windowState: WindowStateValue;
  isMaximized: boolean;
  maximizeWindow: () => void;
  restoreWindow: () => void;
  focusInput: () => void;
  registerFocus?: ((focusHandler: () => void) => () => void) | undefined;
}

export interface TerminalInteractionGuardsParams {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  selection: SelectionEntry[] | null;
  activeApp: "ai-chat" | null;
  cancelSelection: () => void;
  clearAndExitChat: () => void;
  focusInput: () => void;
}
