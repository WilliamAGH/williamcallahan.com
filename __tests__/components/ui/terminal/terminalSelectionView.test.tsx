// __tests__/components/ui/terminal/terminalSelectionView.test.tsx

/**
 * Selection View Tests
 *
 * Tests selection view functionality with proper keyboard navigation
 * and accessibility support.
 */

import { useEffect, useRef } from "react";
import { render, screen, fireEvent, act, within } from "@testing-library/react";
import { SelectionView } from "@/components/ui/terminal/selection-view.client";
import { TerminalSearchHint } from "@/components/ui/terminal/terminal-search-hint";
import {
  GlobalWindowRegistryProvider,
  useSafeWindowRegistry,
} from "@/lib/context/global-window-registry-context.client";
import { TERMINAL_WINDOW_ID } from "@/types/ui/window";
import type { SelectionEntry } from "@/types/terminal";
import type { SelectionViewProps } from "@/types/ui/terminal";

describe("SelectionView Component", () => {
  const mockItems: SelectionEntry[] = [
    {
      id: "option-1",
      label: "Option 1",
      description: "First option",
      path: "/option1",
    },
    {
      id: "option-2",
      label: "Option 2",
      description: "Second option",
      path: "/option2",
    },
    {
      id: "option-3",
      label: "Option 3",
      description: "Third option",
      path: "/option3",
    },
  ];

  const mockHandlers = {
    onSelectAction: vi.fn<SelectionViewProps["onSelectAction"]>(),
    onExitAction: vi.fn<SelectionViewProps["onExitAction"]>(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders selection options with proper styling", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    // Check instructions
    expect(screen.getByText(/Use ↑↓ to navigate/)).toBeInTheDocument();

    // Check options
    const options = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );
    expect(options).toHaveLength(mockItems.length);

    // Check first option is selected via aria-current
    expect(options[0]).toHaveAttribute("aria-current", "true");

    // Check other options are not selected
    expect(options[1]).not.toHaveAttribute("aria-current");
    expect(options[2]).not.toHaveAttribute("aria-current");
  });

  it("handles keyboard navigation", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    const options = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );

    // Initial state - first option selected
    expect(options[0]).toHaveAttribute("aria-current", "true");

    // Navigate down
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });
    expect(options[1]).toHaveAttribute("aria-current", "true");
    expect(options[0]).not.toHaveAttribute("aria-current");

    // Navigate down again
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });
    expect(options[2]).toHaveAttribute("aria-current", "true");
    expect(options[1]).not.toHaveAttribute("aria-current");

    // Navigate up
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowUp",
      });
    });
    expect(options[1]).toHaveAttribute("aria-current", "true");
    expect(options[2]).not.toHaveAttribute("aria-current");
  });

  it("wraps around when navigating beyond bounds", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    const options = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );

    // Try to navigate up from first option - should stay at first
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowUp",
      });
    });
    expect(options[0]).toHaveAttribute("aria-current", "true");

    // Navigate down to last option
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });
    expect(options[2]).toHaveAttribute("aria-current", "true");

    // Navigate down from last option - should stay at last
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });
    expect(options[2]).toHaveAttribute("aria-current", "true");
  });

  it("leaves the reader where they were when related results are added below", () => {
    const view = (items: SelectionEntry[], moreResults: SelectionViewProps["moreResults"]) => (
      <SelectionView
        items={items}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
        moreResults={moreResults}
      />
    );
    const { rerender } = render(view(mockItems, "finding"));
    expect(screen.getByRole("status")).toHaveTextContent("Finding related results…");
    // The room a page count takes is held from the start, so its arrival cannot wrap a new line.
    expect(screen.getByText(/Showing 1-24 of 50/)).toHaveClass("invisible");
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });

    const related = Array.from({ length: 40 }, (_, index) => ({
      id: `related-${index}`,
      label: `Related ${index}`,
      description: "",
      path: `/related-${index}`,
    }));
    rerender(view([...mockItems, ...related], "added"));

    const rows = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );
    expect(rows.slice(0, 4).map((row) => row.textContent)).toEqual([
      "Option 1",
      "Option 2",
      "Option 3",
      "Related 0",
    ]);
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText(/Showing 1-24 of 43/)).not.toHaveClass("invisible");
  });

  it("scrolls to the highlighted row when it changes or loses room, not when results are added", () => {
    // The layout engine is absent here, so the highlighted row reports a place below the box.
    const box = document.createElement("div");
    let space = 400;
    Object.defineProperty(box, "clientHeight", { get: () => space });
    box.getBoundingClientRect = () => new DOMRect(0, 0, 600, space);
    const rowPlace = vi
      .spyOn(HTMLLIElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 900, 600, 28));
    const scrollContainerRef = { current: box };
    const view = (items: SelectionEntry[]) => (
      <SelectionView {...mockHandlers} items={items} scrollContainerRef={scrollContainerRef} />
    );
    const { rerender } = render(view(mockItems.slice(0, 2)));
    expect(box.scrollTop).toBeGreaterThan(0);

    box.scrollTop = 0;
    rerender(view(mockItems));
    expect(box.scrollTop).toBe(0);

    space = 300;
    rerender(view(mockItems));
    expect(box.scrollTop).toBeGreaterThan(0);

    box.scrollTop = 0;
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });
    expect(box.scrollTop).toBeGreaterThan(0);
    rowPlace.mockRestore();
  });

  it("handles selection with Enter key", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    // Navigate to second option
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "ArrowDown",
      });
    });

    // Select option
    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "Enter",
      });
    });

    expect(mockHandlers.onSelectAction).toHaveBeenCalledWith(mockItems[1]);
  });

  it("handles escape to exit", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    act(() => {
      fireEvent.keyDown(screen.getByRole("toolbar", { name: "Terminal search results" }), {
        key: "Escape",
      });
    });

    expect(mockHandlers.onExitAction).toHaveBeenCalled();
  });

  it("handles mouse selection", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    const options = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );

    const secondOption = options[1];
    if (!secondOption) throw new Error("Expected a second selection option");
    act(() => {
      fireEvent.click(secondOption);
    });

    expect(mockHandlers.onSelectAction).toHaveBeenCalledWith(mockItems[1]);
  });

  it("handles mouse hover to change selection", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    const options = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );

    const secondOption = options[1];
    if (!secondOption) throw new Error("Expected a second selection option");
    act(() => {
      fireEvent.mouseEnter(secondOption);
    });

    expect(secondOption).toHaveAttribute("aria-current", "true");
    expect(options[0]).not.toHaveAttribute("aria-current");
  });

  it("shows keyboard navigation instructions", () => {
    render(
      <SelectionView
        items={mockItems}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    const instructions = screen.getByText(/Use ↑↓ to navigate/);
    expect(instructions).toBeInTheDocument();
    expect(instructions).toHaveTextContent(/Enter to select/);
    expect(instructions).toHaveTextContent(/Esc to cancel/);
  });

  it("handles empty items array", () => {
    render(
      <SelectionView
        items={[]}
        onSelectAction={mockHandlers.onSelectAction}
        onExitAction={mockHandlers.onExitAction}
      />,
    );

    // Should still show instructions
    expect(screen.getByText(/Use ↑↓ to navigate/)).toBeInTheDocument();

    // But no options
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("handles navigation keys from the scroll container without synthetic KeyboardEvent dispatch", () => {
    function ScrollContainerHarness() {
      const scrollContainerRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={scrollContainerRef} tabIndex={-1} data-testid="terminal-scroll">
          <SelectionView
            items={mockItems}
            onSelectAction={mockHandlers.onSelectAction}
            onExitAction={mockHandlers.onExitAction}
            scrollContainerRef={scrollContainerRef}
          />
        </div>
      );
    }

    render(<ScrollContainerHarness />);
    const scrollContainer = screen.getByTestId("terminal-scroll");
    const options = within(screen.getByRole("list", { name: "Search results" })).getAllByRole(
      "button",
    );

    scrollContainer.focus();
    act(() => {
      fireEvent.keyDown(scrollContainer, { key: "ArrowDown" });
    });

    expect(options[1]).toHaveAttribute("aria-current", "true");
    expect(document.activeElement).toBe(
      screen.getByRole("toolbar", { name: "Terminal search results" }),
    );
  });

  it("activates the registered terminal focus handler when TerminalSearchHint is clicked", () => {
    const focusHandler = vi.fn<() => void>();

    function HintHarness() {
      const { registerWindowFocus } = useSafeWindowRegistry();
      useEffect(() => registerWindowFocus(TERMINAL_WINDOW_ID, focusHandler), [registerWindowFocus]);
      return <TerminalSearchHint context="bookmarks" />;
    }

    render(
      <GlobalWindowRegistryProvider>
        <HintHarness />
      </GlobalWindowRegistryProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Activate search for bookmarks" }));
    expect(focusHandler).toHaveBeenCalledTimes(1);
  });
});
