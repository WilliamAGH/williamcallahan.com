/**
 * @fileoverview Unit tests for dynamic data-attribute SimpleTabsEnhancer
 * @vitest-environment jsdom
 */

import { describe, expect, it } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { SimpleTabsEnhancer } from "@/components/ui/simple-tabs.client";

describe("SimpleTabsEnhancer", () => {
  it("supports an arbitrary number of custom tabs via data-active attributes", () => {
    const tabs = ["rust", "go", "zig", "kotlin", "swift", "python"];

    const { container } = render(
      <div>
        <div className="mdx-tab-group" data-active-tab="go">
          <div className="mdx-tab-list" role="tablist">
            {tabs.map((tab) => (
              <button key={tab} type="button" className="mdx-tab-button" data-tab={tab}>
                {tab}
              </button>
            ))}
          </div>
          {tabs.map((tab) => (
            <div key={tab} className="mdx-tab-panel" data-tab={tab}>
              Panel {tab}
            </div>
          ))}
        </div>
        <SimpleTabsEnhancer />
      </div>,
    );

    const group = container.querySelector(".mdx-tab-group");
    expect(group?.getAttribute("data-active-tab")).toBe("go");
    expect(
      container.querySelector('.mdx-tab-panel[data-tab="go"]')?.getAttribute("data-active"),
    ).toBe("true");
    expect(
      container.querySelector('.mdx-tab-panel[data-tab="rust"]')?.getAttribute("data-active"),
    ).toBe("false");

    const swiftButton = container.querySelector<HTMLButtonElement>(
      '.mdx-tab-button[data-tab="swift"]',
    );
    expect(swiftButton).not.toBeNull();
    fireEvent.click(swiftButton!);

    expect(group?.getAttribute("data-active-tab")).toBe("swift");
    expect(
      container.querySelector('.mdx-tab-panel[data-tab="swift"]')?.getAttribute("data-active"),
    ).toBe("true");
    expect(
      container.querySelector('.mdx-tab-panel[data-tab="go"]')?.getAttribute("data-active"),
    ).toBe("false");
  });

  it("activates the first tab by default when data-active-tab is omitted", () => {
    const { container } = render(
      <div>
        <div className="mdx-tab-group">
          <button type="button" className="mdx-tab-button" data-tab="alpha">
            Alpha
          </button>
          <button type="button" className="mdx-tab-button" data-tab="beta">
            Beta
          </button>
          <div className="mdx-tab-panel" data-tab="alpha">
            Alpha Content
          </div>
          <div className="mdx-tab-panel" data-tab="beta">
            Beta Content
          </div>
        </div>
        <SimpleTabsEnhancer />
      </div>,
    );

    expect(
      container.querySelector('.mdx-tab-panel[data-tab="alpha"]')?.getAttribute("data-active"),
    ).toBe("true");
    expect(
      container.querySelector('.mdx-tab-panel[data-tab="beta"]')?.getAttribute("data-active"),
    ).toBe("false");
  });
});
