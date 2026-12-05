"use client";

import { type ComponentProps } from "react";
import { cn } from "@/lib/utils";
import type { MetricsGroupProps } from "@/types/ui/data-display";
import { BackgroundInfo } from "../../../ui/background-info.client";
import { MDXCodeBlock } from "../../../ui/code-block/mdx-code-block-wrapper.client";
import { CollapseDropdown } from "../../../ui/collapse-dropdown.client";
import {
  InstructionMACOSTab,
  InstructionMacOSFrameTabs,
  MacOSFrameContext,
} from "../../../ui/instruction-macos-frame-tabs.client";
import { MacOSCodeWindow, MacOSWindow } from "../../../ui/macos-window.client";
import { ShellParentTabs, ShellTab } from "../../../ui/shell-parent-tabs.client";
import { TweetEmbed } from "../tweet-embed";

/* -------------------------------------------------------------------
 * Component renderers extracted to avoid nested component definitions
 * ------------------------------------------------------------------- */

export const MetricsGroupRenderer = ({ title, date, metrics }: MetricsGroupProps) => {
  return (
    <section className="my-4">
      <div className="mx-auto max-w-3xl overflow-hidden rounded-lg border border-gray-200 dark:border-gray-700 shadow-sm bg-white dark:bg-gray-900">
        <div className="px-5 py-4 border-b border-gray-200 dark:border-gray-700">
          <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
          {date ? <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">{date}</p> : null}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-5">
          {Array.isArray(metrics) &&
            metrics.map((m, idx) => {
              const color = m.isPositive
                ? "text-emerald-600 dark:text-emerald-400"
                : m.isNegative
                  ? "text-red-600 dark:text-red-400"
                  : "text-gray-900 dark:text-gray-100";
              return (
                <div key={`${m.label}-${idx}`} className="flex flex-col">
                  <span className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-1">
                    {m.label}
                  </span>
                  <span className={cn("font-medium", color)}>{String(m.value)}</span>
                </div>
              );
            })}
        </div>
      </div>
    </section>
  );
};

export const BackgroundInfoRenderer = (props: ComponentProps<typeof BackgroundInfo>) => (
  <BackgroundInfo {...props} className={cn(props.className)} />
);

export const CollapseDropdownRenderer = (props: ComponentProps<typeof CollapseDropdown>) => (
  <CollapseDropdown {...props} className={cn(props.className)} />
);

export const InstructionToggleTabsRenderer = (
  props: ComponentProps<typeof InstructionMacOSFrameTabs>,
) => <InstructionMacOSFrameTabs {...props} className={cn(props.className)} />;

export const InstructionTabRenderer = (props: ComponentProps<typeof InstructionMACOSTab>) => (
  <MacOSFrameContext.Provider value={true}>
    <InstructionMACOSTab {...props} />
  </MacOSFrameContext.Provider>
);

export const ShellParentTabsRenderer = (props: ComponentProps<typeof ShellParentTabs>) => (
  <ShellParentTabs {...props} className={cn(props.className)} />
);

export const ShellTabRenderer = (props: ComponentProps<typeof ShellTab>) => (
  <MacOSFrameContext.Provider value={true}>
    <ShellTab {...props} />
  </MacOSFrameContext.Provider>
);

export const MacOSWindowRenderer = (props: ComponentProps<typeof MacOSWindow>) => (
  <MacOSWindow {...props} className={cn(props.className)} />
);

export const MacOSCodeWindowRenderer = (props: ComponentProps<typeof MacOSCodeWindow>) => (
  <MacOSCodeWindow {...props} className={cn(props.className)} />
);

export const MDXCodeBlockRenderer = (props: ComponentProps<typeof MDXCodeBlock>) => (
  <MDXCodeBlock {...props} className={cn(props.className)} />
);

export const TweetEmbedRenderer = (props: ComponentProps<typeof TweetEmbed>) => (
  <div className="not-prose">
    <TweetEmbed {...props} />
  </div>
);
