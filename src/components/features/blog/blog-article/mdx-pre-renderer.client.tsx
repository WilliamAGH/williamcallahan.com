"use client";

import React, { type ComponentProps, type ReactElement, isValidElement, useContext } from "react";
import { cn } from "@/lib/utils";
import { MDXCodeBlock } from "../../../ui/code-block/mdx-code-block-wrapper.client";
import { MacOSFrameContext } from "../../../ui/instruction-macos-frame-tabs.client";

/**
 * Hook to check if we're currently inside a macOS frame
 */
const useIsInMacOSFrame = () => useContext(MacOSFrameContext);

/**
 * PreRenderer - MDX code block detection and routing component
 *
 * This component examines <pre> elements from MDX and determines if they
 * are proper code blocks (with language-* classes) or plain text.
 *
 * Known issue: Code blocks inside JSX components (like InstructionTab) may
 * lose their language-* classes during MDX parsing, causing them to render
 * as plain gray boxes instead of syntax-highlighted code blocks.
 *
 * @param props - Pre element props from MDX
 * @returns Either MDXCodeBlock (for proper code) or fallback pre styling
 */
export const PreRenderer = (
  props: ComponentProps<"pre"> & {
    "data-language"?: unknown;
    "data-rehype-pretty-code-fragment"?: unknown;
  },
) => {
  const isInMacOSFrame = useIsInMacOSFrame();

  let isProperCodeBlock = false;

  // Check for data attributes that might indicate code blocks (e.g., from Rehype Pretty Code)
  // Check for existence of the attribute, its value doesn't matter as much as its presence.
  const hasCodeBlockAttrs =
    props["data-language"] !== undefined || props["data-rehype-pretty-code-fragment"] !== undefined;

  // Check 1: Class on the <pre> tag itself (e.g., from Rehype Pretty Code) or data attributes
  if (
    hasCodeBlockAttrs ||
    (props.className &&
      typeof props.className === "string" &&
      props.className.includes("language-"))
  ) {
    isProperCodeBlock = true;
  }

  // Check 2: Class on any direct <code> child, if Check 1 failed (common MDX structure)
  if (
    !isProperCodeBlock &&
    React.Children.toArray(props.children).some(
      (child) =>
        isValidElement<{ className?: string }>(child) &&
        child.type === "code" &&
        typeof child.props.className === "string" &&
        child.props.className.includes("language-"),
    )
  ) {
    isProperCodeBlock = true;
  }

  if (!isProperCodeBlock) {
    // Fallback for non-standard <pre> tags or those without recognized code.
    // Renders with reduced text size for consistency.
    return (
      <div className="not-prose group relative">
        <pre className="bg-gray-100 dark:bg-gray-800 text-gray-900 dark:text-gray-100 p-3 rounded font-mono text-xs break-words whitespace-pre-wrap mb-4">
          {props.children}
        </pre>
      </div>
    );
  }

  // Extract className from the first code child element for proper syntax highlighting
  // Defensively find the first <code> element to handle cases where MDX emits multiple children
  const firstCodeChild = React.Children.toArray(props.children).find(
    (child) => isValidElement<{ className?: string }>(child) && child.type === "code",
  ) as ReactElement<{ className?: string }> | undefined;

  const childClassName =
    typeof firstCodeChild?.props?.className === "string"
      ? firstCodeChild.props.className
      : undefined;

  // Use context to determine if we're in a macOS frame
  return (
    <MDXCodeBlock {...props} embeddedInTabFrame={isInMacOSFrame} className={cn(childClassName)} />
  );
};
