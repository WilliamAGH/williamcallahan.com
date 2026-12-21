/**
 * Simple Tabs Enhancement for MDX
 *
 * Progressively enhances any number of MDX tab buttons and panels using
 * `data-tab` and `data-active` attributes, without hardcoded tab names.
 */

"use client";

import { useEffect } from "react";
import "./simple-tabs.css";

function activateTab(group: Element, tabId: string): void {
  group.setAttribute("data-active-tab", tabId);

  const buttons = group.querySelectorAll(".mdx-tab-button");
  for (const button of buttons) {
    const isActive = button.getAttribute("data-tab") === tabId;
    button.setAttribute("data-active", String(isActive));
    button.setAttribute("aria-selected", String(isActive));
  }

  const panels = group.querySelectorAll(".mdx-tab-panel");
  for (const panel of panels) {
    const isActive = panel.getAttribute("data-tab") === tabId;
    panel.setAttribute("data-active", String(isActive));
    if (isActive) {
      panel.removeAttribute("hidden");
    } else {
      panel.setAttribute("hidden", "");
    }
  }
}

export function SimpleTabsEnhancer() {
  useEffect(() => {
    const controller = new AbortController();
    const tabGroups = document.querySelectorAll(".mdx-tab-group");

    for (const group of tabGroups) {
      const buttons = group.querySelectorAll(".mdx-tab-button");
      const initialTabId =
        group.getAttribute("data-active-tab") ?? buttons[0]?.getAttribute("data-tab") ?? null;

      if (initialTabId) {
        activateTab(group, initialTabId);
      }

      for (const button of buttons) {
        button.addEventListener(
          "click",
          (event: Event) => {
            if (!(event.currentTarget instanceof HTMLElement)) return;
            const tabId = event.currentTarget.getAttribute("data-tab");
            if (!tabId) return;
            activateTab(group, tabId);
          },
          { signal: controller.signal },
        );
      }
    }

    return () => {
      controller.abort();
    };
  }, []);

  return null;
}
