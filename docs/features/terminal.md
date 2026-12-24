# Terminal Architecture Map

## Overview

The "terminal" functionality encompasses components and utilities that manage the display, interaction, and state of terminal-like interfaces within the application. This includes UI elements for terminal windows, input handling, and state management for a cohesive user experience.

**Non-negotiable UX rule:** The terminal **MUST** register with a default window state of `normal`. It should never begin in `closed` or `minimized` states, as that hides the primary interactive surface from users. Any future change to this default requires explicit product owner approval.

## Key Files and Responsibilities

### Core Terminal Components

- **src/components/ui/terminal/terminal-implementation.client.tsx**: Main orchestrator component managing terminal appearance, state integration, and window behaviors. Handles layout (normal vs maximized), event handling, and scroll behavior.
- **src/components/ui/terminal/terminal-loader.client.tsx**: Dynamic loading component that provides a skeleton matching the exact initial state of the terminal (including welcome message) to prevent layout shifts during loading.
- **src/components/ui/terminal/terminal.client.tsx**: Wrapper component that exports the lazy-loaded terminal implementation.
- **src/components/ui/terminal/terminal-header.tsx**: Simple presentational component for window controls and title display.
- **src/components/ui/terminal/terminal-context.client.tsx**: Manages terminal-specific state (command history) with sessionStorage persistence. Provides history management and clearing functionality. Always initializes with a welcome message.
- **src/components/ui/terminal/command-input.client.tsx**: Handles user input with iOS Safari zoom prevention using CSS transforms. Manages command submission.
- **src/components/ui/terminal/history.tsx**: Displays command history with proper formatting and styling.
- **src/components/ui/terminal/selection-view.client.tsx**: Interactive list for search results with keyboard navigation (arrow keys, enter, escape). Handles visual selection feedback.
- **src/components/ui/terminal/use-terminal.client.tsx**: Custom hook orchestrating terminal functionality - input state, command submission, selection handling, and navigation integration.
- **src/components/ui/terminal/use-terminal-window-behavior.client.ts**: Window-level behavior hook: scroll-to-bottom while maximized, outside-click and Escape dismissal, and the global Cmd/Ctrl+K focus shortcut.
- **src/components/ui/terminal/use-terminal-interaction-guards.client.ts**: Interaction hook: global clear shortcuts, outside-tap dismissal of search results, page-scroll guards, and key forwarding to the selection view.
- **src/components/ui/terminal/use-ai-chat-queue.client.tsx**: Dedicated AI chat queue hook that serializes chat requests and caps queued messages for the terminal TUI.

### Supporting Components

- **components/ui/shell-parent-tabs.client.tsx**: Provides shell-like tabbed interface for terminal interactions.
- **components/features/blog-article/software-schema.tsx**: Easter egg command that inserts SoftwareApplication schema.org metadata.

### State Management

- **lib/context/terminal-window-state-context.client.tsx**: React context for managing shared state of terminal window (normal, minimized, maximized, closed).

### Type Definitions

- **types/terminal.ts**: TypeScript definitions for TerminalCommand, SelectionItem, CommandResult, and SearchResult interfaces.

## Logic Flow and Interactions

### Command Processing Flow

```
User Input -> CommandInput -> useTerminal -> commands.client.ts
                                  |
                          TerminalContext (history)
                                  |
                              History Component
```

### Window State Management Flow

```
Window Controls -> TerminalHeader -> GlobalWindowRegistry
                                          |
                              TerminalImplementation (visibility/state)
```

### Key Interactions

1. **User Input**: CommandInput captures user commands, prevents iOS zoom issues
2. **Command Processing**: useTerminal hook processes input through commands.client.ts
3. **History Management**: TerminalContext persists history in sessionStorage
4. **Search Results**: SelectionView provides keyboard-navigable results
5. **Window States**: GlobalWindowRegistry coordinates minimize/maximize/close actions
6. **Navigation / Apps**: Commands can trigger navigation to different pages. `ai`, `chat`, and `ai-chat` enter the in-terminal AI chat experience. Prefix usage (`ai <message>`) performs a one-shot reply without entering modal chat. Chat-mode messages queue client-side (capped) and dispatch sequentially via `use-ai-chat-queue.client.tsx`.
7. **API Integration**: Search commands communicate with /api/search endpoints. A site-wide search lists its word matches as soon as they arrive, with "Finding related results…" where the page count will go, and adds the rest underneath without moving a row, the highlight, or the scroll position. If the rest fails to load, that line says so and the first rows stay. Picking a row, canceling, clearing, or leaving the page aborts the request and frees the prompt at once
8. **Bookmark Focus**: A site-wide search sends `focus=bookmarks` to `/api/search/all` when the reader is on `/bookmarks` (or a `/bookmarks/...` page), or when the input contains the `--bookmarks` flag (`-b` is the short form, and either flag is stripped from the query before it is sent). The focused domain then keeps up to 50 bookmark hits while every other domain keeps its 24. A focus the `scope` parameter excludes is ignored, so it never spends the focused budget on a domain that did not run. The merged list sorts every content row before every `[Tags] > …` row and by score within each group, so tag rows fill only the slots content left empty. The `bookmarks <query>` section command is unchanged and still searches bookmarks only.

### CV Page Rendering Exception

- `TerminalLoader` now checks `usePathname()` and returns `null` on `/cv` so the curriculum vitae page renders without the terminal window. The provider hierarchy stays mounted which preserves window registry state and keeps restore buttons consistent while hiding the UI surface for that route only.

## Architecture Strengths

- **Separation of Concerns**: Command logic completely decoupled from React components
- **Robust State Management**: Multi-layered approach with appropriate scope for each state type
- **Window Management Pattern**: Scalable system supporting multiple window-like components
- **Error Resilience**: Comprehensive error handling throughout
- **Performance Optimizations**: Code splitting, memoization, efficient DOM operations
- **Session Persistence**: History preserved within session using sessionStorage

## Implementation Details

### Keyboard/Mouse Mode Switching

The SelectionView component implements a modal navigation system similar to terminal emulators (WezTerm, tmux):

- **Keyboard Mode**: Activated by arrow keys, completely disables mouse hover visual feedback
- **Mouse Mode**: Activated by mouse movement or clicks
- **Mode Isolation**: Uses CSS `pointer-events: none` in keyboard mode to prevent hover states
- **Clear Visual Indicators**: Shows which navigation mode is currently active
- **Binary State Management**: Ensures only one input method is active at a time

### Performance Optimizations

- **Lazy Loading**: Search module loads on-demand to keep initial bundle small
- **Event Listener Management**: Keyboard listeners are properly scoped and cleaned up
- **Memoization**: Heavy computations cached to prevent unnecessary recalculations
- **Efficient DOM Updates**: Minimal re-renders through careful state management

### Type Safety Approach

- **Zod Validation**: All API responses validated at runtime
- **Type Guards**: External data verified before use
- **Strict TypeScript**: No implicit any types or unsafe assertions
- **Comprehensive Interfaces**: All data structures fully typed

### Accessibility Features

- **ARIA Patterns**: Selection list implements proper listbox/option roles
- **Screen Reader Support**: Full navigation announcements
- **Keyboard Navigation**: Complete keyboard-only operation support
- **Focus Management**: Proper focus trapping and restoration

### Event Management Strategy

- **Scoped Listeners**: Keyboard events bound to terminal container, not global
- **Event Delegation**: Efficient handling of dynamic content
- **Conflict Prevention**: Window state changes coordinated through GlobalWindowRegistry
- **Clean Lifecycle**: All listeners properly removed on unmount

### Loading State Implementation

- **Skeleton Accuracy**: The skeleton component (terminal-loader.client.tsx) exactly mirrors the initial state of the terminal, including the welcome message
- **Layout Shift Prevention**: By matching the skeleton's content to the actual initial state, we prevent Cumulative Layout Shift (CLS) issues
- **Dynamic Import**: Terminal is lazy-loaded with Next.js dynamic() and ssr: false for client-side rendering
- **Consistent Sizing**: Both skeleton and actual terminal use identical padding, margins, and max-height values

### Provider Location & Resilience

- `TerminalProvider` and `TerminalLoader` remain localized within a terminal-only `Suspense` boundary in `src/app/layout.tsx`. The boundary contains their client-rendering bailout so sibling page content remains server-rendered, and it uses `TerminalSkeleton` to preserve terminal geometry while they resolve.
- Terminal history is cleared on route change by listening to the current pathname inside the provider (no coupling to navigation components).
- Error boundaries wrap the terminal subtree so failures degrade gracefully while the rest of the page remains fully functional.
- Cross-links: See repository overview in [00-architecture-entrypoint.md](./00-architecture-entrypoint.md) and mapping in [file-overview-map.md](../file-overview-map.md).
