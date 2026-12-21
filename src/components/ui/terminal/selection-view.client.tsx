/**
 * Terminal-style **Selection View** (TUI) Component
 * -------------------------------------------------
 * Renders an interactive, command-palette style list inside our faux-terminal UI.
 *
 * Key characteristics to remember (DO **NOT** conflate with standard dropdowns/menus):
 * 1. **One item per line** – implemented with `block w-full` so the look mimics CLI output.
 * 2. **Single-line truncation with ellipsis** – prevents label wrapping which would break the
 *    terminal illusion.
 * 3. **Keyboard navigation first-class** – ↑/↓ to move, Enter to select, Esc to cancel.
 * 4. **Pagination support** – shows ±24 results per "page" with explicit prev/next buttons that are
 *    part of the same list and navigable via keyboard.
 *
 * This component is ONLY intended for the search/command palette terminal UI. If you need a generic
 * list or dropdown, create a new component – do **not** reuse this one.
 */

"use client";

import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import type { SelectionViewProps } from "@/types/ui/terminal";

const ITEMS_PER_PAGE = 24;

function ensureRowVisible(row: HTMLElement, container: HTMLElement) {
  // Buffer zone: keep 3 items visible above/below the current item for smooth scrolling
  const BUFFER_ITEMS = 3;
  const EDGE_OFFSET = 6; // px - small offset from container edges

  // Get the row's parent (the actual list item container)
  const rowContainer = row.parentElement;
  if (!rowContainer) return;

  // Calculate item height from the row container
  const itemHeight = rowContainer.offsetHeight;
  const bufferPixels = BUFFER_ITEMS * itemHeight;

  // Use getBoundingClientRect for accurate positioning
  const rect = rowContainer.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();

  // Calculate relative positions
  const relativeTop = rect.top - containerRect.top;
  const relativeBottom = rect.bottom - containerRect.top;

  // Define the "safe zone" where no scrolling is needed
  const safeZoneTop = bufferPixels;
  const safeZoneBottom = containerRect.height - bufferPixels;

  // Scroll to maintain buffer zone
  if (relativeTop < safeZoneTop) {
    // Item is too close to top - scroll up to restore buffer
    const scrollAmount = relativeTop - safeZoneTop - EDGE_OFFSET;
    container.scrollTop = Math.max(0, container.scrollTop + scrollAmount);
  } else if (relativeBottom > safeZoneBottom) {
    // Item is too close to bottom - scroll down to restore buffer
    const scrollAmount = relativeBottom - safeZoneBottom + EDGE_OFFSET;
    container.scrollTop += scrollAmount;
  }
  // If item is within the safe zone, don't scroll at all
}

export function SelectionView({
  items,
  onSelectAction,
  onExitAction,
  scrollContainerRef,
}: SelectionViewProps) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [page, setPage] = useState(0);
  const prevItemsRef = useRef(items);

  // Track whether user is using keyboard navigation
  // When true, mouse hover won't change selection
  const [isKeyboardMode, setIsKeyboardMode] = useState(false);

  // Ref that always points at the currently highlighted element so we can
  // ensure it stays in view when the user navigates with the keyboard. We
  // intentionally use a mutable ref to avoid unnecessary re-renders.
  const selectedRef = useRef<HTMLButtonElement | null>(null);
  const selectionViewRef = useRef<HTMLDivElement>(null);

  // Reset to the last page & last item when items change
  useEffect(() => {
    if (prevItemsRef.current !== items) {
      const total = Array.isArray(items) ? items.length : 0;
      const lastPage = Math.max(Math.floor((total - 1) / ITEMS_PER_PAGE), 0);
      const lastIndexOnPage = (total - 1) % ITEMS_PER_PAGE;
      setPage(lastPage);
      setSelectedIndex(lastIndexOnPage);
      prevItemsRef.current = items;
      selectionViewRef.current?.focus({ preventScroll: true });
    }
  }, [items]);

  // Ensure items is an array before processing
  const validItems = Array.isArray(items) ? items : [];
  const startIdx = page * ITEMS_PER_PAGE;
  const endIdx = Math.min(startIdx + ITEMS_PER_PAGE, validItems.length);
  const visibleItems = validItems.slice(startIdx, endIdx);
  const hasMoreResults = endIdx < validItems.length;

  // Keep the highlighted row in view after every render: changing pages can
  // replace that row without changing its index.
  // DO NOT REMOVE THIS CODE!
  useLayoutEffect(() => {
    if (selectedRef.current && scrollContainerRef?.current) {
      ensureRowVisible(selectedRef.current, scrollContainerRef.current);
    }
  });

  // --- Keyboard navigation (element-scoped + scroll-container fallback) ---
  const applyNavigationKey = useCallback(
    (key: string): boolean => {
      switch (key) {
        case "ArrowUp": {
          setIsKeyboardMode(true);
          const hasPrev = page > 0;

          // Skip pagination buttons - only navigate through actual items
          if (selectedIndex > 0) {
            setSelectedIndex((i) => i - 1);
          } else if (hasPrev) {
            // Seamlessly load previous page and position cursor at last item
            setPage((p) => p - 1);
            // Calculate the last item index on the previous page
            const prevPageStartIdx = (page - 1) * ITEMS_PER_PAGE;
            const prevPageEndIdx = Math.min(prevPageStartIdx + ITEMS_PER_PAGE, validItems.length);
            const lastItemIndex = prevPageEndIdx - prevPageStartIdx - 1;
            setSelectedIndex(lastItemIndex);
          } else {
            // At the very first item - stay there
            setSelectedIndex(0);
          }
          return true;
        }
        case "ArrowDown": {
          setIsKeyboardMode(true);
          // Skip pagination buttons - only navigate through actual items
          if (selectedIndex < visibleItems.length - 1) {
            setSelectedIndex((i) => i + 1);
          } else if (hasMoreResults) {
            // Seamlessly load next page and position cursor at first item
            setPage((p) => p + 1);
            setSelectedIndex(0);
          } else {
            // At the very last item - stay there
            setSelectedIndex(visibleItems.length - 1);
          }
          return true;
        }
        case "Enter": {
          // Only handle actual item selection, not pagination
          if (selectedIndex < visibleItems.length && visibleItems[selectedIndex]) {
            onSelectAction(visibleItems[selectedIndex]);
          }
          return true;
        }
        case "Escape": {
          onExitAction();
          return true;
        }
        default:
          return false;
      }
    },
    [
      page,
      selectedIndex,
      validItems.length,
      visibleItems,
      hasMoreResults,
      onSelectAction,
      onExitAction,
    ],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return;
    if (applyNavigationKey(e.key)) {
      e.preventDefault();
    }
  };

  // Auto-focus the selection view on mount so keyboard navigation works immediately
  useEffect(() => {
    selectionViewRef.current?.focus({ preventScroll: true });
  }, []);

  // Handle navigation keys directly when the terminal scroll container holds focus outside SelectionView.
  useEffect(() => {
    const container = scrollContainerRef?.current;
    if (!container) return undefined;

    const handleContainerKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.target instanceof Node && selectionViewRef.current?.contains(e.target)) return;
      if (applyNavigationKey(e.key)) {
        e.preventDefault();
        selectionViewRef.current?.focus({ preventScroll: true });
      }
    };

    container.addEventListener("keydown", handleContainerKeyDown);
    return () => {
      container.removeEventListener("keydown", handleContainerKeyDown);
    };
  }, [applyNavigationKey, scrollContainerRef]);

  // No longer exit keyboard mode on mouse move - too aggressive

  // Handle mouse entering an item
  const handleItemMouseEnter = (index: number) => {
    // In keyboard mode, don't change selection on hover
    if (isKeyboardMode) {
      return;
    }
    // In mouse mode, update selection
    setSelectedIndex(index);
  };

  // Handle mouse click on an item - this should exit keyboard mode
  const handleItemClick = (item: {
    id: string;
    label: string;
    description: string;
    path: string;
  }) => {
    if (isKeyboardMode) {
      setIsKeyboardMode(false);
    }
    onSelectAction(item);
  };

  return (
    <div
      className="mt-1 outline-none"
      data-testid="selection-view"
      onKeyDown={handleKeyDown}
      ref={selectionViewRef}
      role="toolbar"
      aria-label="Terminal search results"
      aria-activedescendant={
        selectedIndex >= 0 && visibleItems[selectedIndex]
          ? `option-${visibleItems[selectedIndex].id}`
          : undefined
      }
      tabIndex={0}
    >
      <div className="flex items-center justify-between text-gray-400 text-xs mb-1">
        <div>
          <span className="hidden sm:inline">
            Use ↑↓ to navigate, Enter to select, Esc to cancel
          </span>
          <span className="sm:hidden">Tap to select</span>
          {isKeyboardMode && <span className="ml-2 text-blue-400">[Keyboard Mode]</span>}
          {validItems.length > ITEMS_PER_PAGE && (
            <>
              {" • "}Page {page + 1} of {Math.ceil(validItems.length / ITEMS_PER_PAGE)}
              {" • "}Showing {startIdx + 1}-{endIdx} of {validItems.length}
            </>
          )}
        </div>
        <button
          type="button"
          onClick={onExitAction}
          className="px-2 py-1 rounded text-gray-400 hover:text-gray-200 hover:bg-gray-700 transition-colors"
          aria-label="Cancel search"
        >
          ✕ Cancel
        </button>
      </div>
      <ul
        className="group list-none m-0 p-0"
        data-keyboard-mode={isKeyboardMode}
        aria-label="Search results"
      >
        {visibleItems.map((item, index) => (
          <li key={item.id}>
            <button
              id={`option-${item.id}`}
              ref={index === selectedIndex ? selectedRef : undefined}
              type="button"
              aria-current={index === selectedIndex ? "true" : undefined}
              data-selected={index === selectedIndex}
              /*
               * Styling rules:
               * 1. `block w-full text-left` → each result is forced onto its own line occupying full width.
               * 2. `truncate whitespace-nowrap overflow-hidden` → long labels are clipped with an ellipsis
               *    instead of wrapping to a second line, keeping the list compact and readable.
               * 3. `data-selected:*` → styles apply when this item is keyboard-selected
               * 4. `group-data-[keyboard-mode=false]:*` → hover only applies when NOT in keyboard mode
               */
              className="
                block w-full text-left px-2 py-1 rounded cursor-pointer truncate whitespace-nowrap overflow-hidden
                data-[selected=true]:bg-blue-500/20 data-[selected=true]:text-blue-300
                group-data-[keyboard-mode=false]:data-[selected=false]:hover:bg-gray-800
              "
              onClick={() => handleItemClick(item)}
              onMouseEnter={() => handleItemMouseEnter(index)}
            >
              {item.label}
            </button>
          </li>
        ))}
      </ul>
      <div className="flex justify-between mt-2 text-gray-500 text-xs">
        {page > 0 ? (
          <button
            type="button"
            className="px-2 py-1 rounded cursor-pointer hover:bg-gray-800 hover:text-gray-400"
            onClick={() => {
              setPage((p) => p - 1);
              // Keep cursor at last item of previous page
              const prevPageStartIdx = (page - 1) * ITEMS_PER_PAGE;
              const prevPageEndIdx = Math.min(prevPageStartIdx + ITEMS_PER_PAGE, validItems.length);
              setSelectedIndex(prevPageEndIdx - prevPageStartIdx - 1);
              selectionViewRef.current?.focus({ preventScroll: true });
            }}
            aria-label={`Show previous ${ITEMS_PER_PAGE} results`}
          >
            ← Show previous {ITEMS_PER_PAGE} results
          </button>
        ) : (
          <div /> // Spacer for alignment
        )}
        {hasMoreResults && (
          <button
            type="button"
            className="px-2 py-1 rounded cursor-pointer hover:bg-gray-800 hover:text-gray-400"
            onClick={() => {
              setPage((p) => p + 1);
              setSelectedIndex(0);
              selectionViewRef.current?.focus({ preventScroll: true });
            }}
            aria-label={`Show next ${Math.min(ITEMS_PER_PAGE, validItems.length - endIdx)} results`}
          >
            → Show next {Math.min(ITEMS_PER_PAGE, validItems.length - endIdx)} results
          </button>
        )}
      </div>
    </div>
  );
}
