/**
 * @file mdx-content.client.tsx - Client-side component for rendering MDX (Markdown Extended) content.
 * This component leverages `next-mdx-remote` to render serialized MDX strings,
 * applying a comprehensive set of custom components and styles for various HTML elements
 * and custom directives. It enhances the standard Markdown rendering with features like
 * optimized images, syntax-highlighted code blocks, specialized UI elements (e.g., BackgroundInfo,
 * CollapseDropdown, FinancialMetrics), and consistent typography and layout through Tailwind CSS `prose` classes.
 * It also includes dynamic adjustments such as SVG transform processing post-render.
 */
"use client";

import { MDXProvider } from "@mdx-js/react";
import type { MDXComponents } from "mdx/types";
import React, { useEffect, useMemo, useRef, type JSX } from "react";
import { CollapseDropdownProvider } from "@/lib/context/collapse-dropdown-context.client";
import { cn } from "@/lib/utils";
import { processSvgTransforms } from "@/lib/image-handling/svg-transform-fix";
import type { MDXContentProps } from "@/types/features/blog";
import { ExternalLink } from "../../../ui/external-link.client";
import {
  BackgroundInfoRenderer,
  CollapseDropdownRenderer,
  InstructionTabRenderer,
  InstructionToggleTabsRenderer,
  MacOSCodeWindowRenderer,
  MacOSWindowRenderer,
  MDXCodeBlockRenderer,
  MetricsGroupRenderer,
  ShellParentTabsRenderer,
  ShellTabRenderer,
  TweetEmbedRenderer,
} from "./mdx-block-renderers.client";
import {
  AnchorRenderer,
  BlockquoteRenderer,
  CodeRenderer,
  H1Renderer,
  H2Renderer,
  H3Renderer,
  HrRenderer,
  LiRenderer,
  OlRenderer,
  SupRenderer,
  TableRenderer,
  TbodyRenderer,
  TdRenderer,
  TheadRenderer,
  ThRenderer,
  TrRenderer,
  UlRenderer,
} from "./mdx-element-renderers.client";
import { ArticleGallery, MdxImage } from "./mdx-media-renderers.client";
import { PreRenderer } from "./mdx-pre-renderer.client";
import { buildMdxComponent } from "./mdx-runtime.client";
import { SoftwareSchema } from "./software-schema";
import { GENERATED_BLOG_MDX_COMPONENTS } from "../../../../../generated/blog-mdx/index.mjs";

/** Maps MDX elements and custom tags to stable module-scope renderers. */
const components: MDXComponents = {
  /** Custom renderer for `<pre>` elements using the PreRenderer component that can access context */
  pre: PreRenderer,
  /**
   * Custom renderer for inline `<code>` elements.
   * Applies specific background, padding, and font styling for inline code snippets,
   * differentiating them from block-level code displays.
   * @param {ComponentProps<'code'>} codeProps - Props passed to the `<code>` element.
   * @returns {JSX.Element} The styled inline code snippet.
   */
  code: CodeRenderer,
  /** Renderer for the custom `MetricsGroup` component, providing specific layout. */
  MetricsGroup: MetricsGroupRenderer,
  /** Renderer for `<img>` tags, delegating to the {@link MdxImage} component for enhanced features like captions and optimized loading. */
  img: MdxImage,
  /** Renderer for the custom `ArticleGallery` component, used for displaying a collection of images. */
  ArticleGallery: ArticleGallery,
  /** Alias for `img` renderer, ensuring {@link MdxImage} is also used for the custom `ArticleImage` tag if used in MDX. */
  ArticleImage: MdxImage,
  /** Renderer for the custom `BackgroundInfo` component. */
  BackgroundInfo: BackgroundInfoRenderer,
  /** Renderer for the custom `CollapseDropdown` component. */
  CollapseDropdown: CollapseDropdownRenderer,
  /** Direct mapping for the `ExternalLink` component, used for links opening in a new tab. */
  ExternalLink,
  /** Renderer for the custom `InstructionToggleTabs` component (which maps to `InstructionMacOSFrameTabs`). */
  InstructionToggleTabs: InstructionToggleTabsRenderer,
  /** Renderer for the `InstructionMACOSTab` component with MacOSFrameContext provider. */
  InstructionTab: InstructionTabRenderer,
  /** Renderer for the custom `ShellParentTabs` component. */
  ShellParentTabs: ShellParentTabsRenderer,
  /** Renderer for the `ShellTab` component with MacOSFrameContext provider. */
  ShellTab: ShellTabRenderer,
  /** Renderer for the custom `MacOSWindow` component. */
  MacOSWindow: MacOSWindowRenderer,
  /** Renderer for the custom `MacOSCodeWindow` component. */
  MacOSCodeWindow: MacOSCodeWindowRenderer,
  /** Renderer for `MDXCodeBlock` if used directly as a component tag in MDX (as opposed to via a `<pre>` tag). */
  MDXCodeBlock: MDXCodeBlockRenderer,
  /** Renderer for the custom `SoftwareSchema` component, typically for structured data. */
  SoftwareSchema,
  /**
   * Custom renderer for anchor `<a>` tags.
   * This function intelligently handles different types of links:
   * - Footnote links (starting with `#fn`): Rendered as simple text spans to avoid link behavior.
   * - External links (starting with `http://` or `https://`): Rendered using the `ExternalLink` component, which typically adds `target="_blank"` and appropriate `rel` attributes.
   * - Internal links (starting with `/`): Rendered using Next.js `Link` for client-side navigation.
   * - Other hash links: Rendered as standard `<a>` tags for in-page navigation.
   * @param {ComponentProps<'a'>} props - Props passed to the `<a>` element.
   * @returns {JSX.Element} The appropriately rendered link or span element.
   */
  a: AnchorRenderer,
  // Ensure consistent superscript rendering across prose and custom containers
  sup: SupRenderer,
  /** Renderer for `<h1>` elements, applying specific Tailwind CSS classes for styling. */
  h1: H1Renderer,
  /** Renderer for `<h2>` elements, applying specific Tailwind CSS classes for styling. */
  h2: H2Renderer,
  /** Renderer for `<h3>` elements, applying specific Tailwind CSS classes for styling. */
  h3: H3Renderer,
  // Remove custom <p> renderer to avoid ever creating nested <p> inside raw HTML structures.
  // Let Tailwind Typography's prose styles handle paragraph styling globally.
  /** Renderer for `<ul>` (unordered list) elements. Styling primarily handled by `prose`. */
  ul: UlRenderer,
  /** Renderer for `<ol>` (ordered list) elements. Styling primarily handled by `prose`. */
  ol: OlRenderer,
  /** Renderer for `<li>` (list item) elements. Includes a small bottom margin for spacing. Styling primarily handled by `prose`. */
  li: LiRenderer,
  /** Renderer for `<blockquote>` elements, applying distinct styling for visual emphasis. */
  blockquote: BlockquoteRenderer,
  /** Renderer for `<hr>` (horizontal rule) elements. Currently styled to be hidden. */
  hr: HrRenderer,
  /**
   * Custom renderer for `<table>` elements.
   * Wraps the HTML table in a `<div>` to enable horizontal scrolling on smaller viewports (`overflow-x-auto`)
   * and applies consistent border, shadow, and background styling.
   * @param {ComponentProps<'table'>} props - Props passed to the `<table>` element.
   * @returns {JSX.Element} The styled and wrapped table.
   */
  table: TableRenderer,
  tbody: TbodyRenderer,
  tr: TrRenderer,
  /** Renderer for `<thead>` (table head) elements, applying background styling. */
  thead: TheadRenderer,
  /** Renderer for `<th>` (table header cell) elements, applying text, padding, and alignment styling. */
  th: ThRenderer,
  /** Renderer for `<td>` (table data cell) elements, applying text and padding styling. */
  td: TdRenderer,
  /**
   * Renderer for the custom `TweetEmbed` component.
   * Wrapped in a `div` with `not-prose` to prevent Tailwind Typography styles from interfering
   * with the TweetEmbed component's own internal styling.
   */
  TweetEmbed: TweetEmbedRenderer,
};

/**
 * @component MDXContent
 * The primary client-side component for rendering serialized MDX (Markdown Extended) content.
 * It utilizes `MDXRemote` from `next-mdx-remote` to parse and render the MDX string.
 * A key feature is its extensive customization of HTML elements and support for custom components
 * through the `components` prop passed to `MDXRemote`.
 * This allows for tailored styling (via Tailwind CSS and `prose` classes) and enhanced functionality
 * for elements like code blocks, images, tables, lists, and blockquotes.
 * It also incorporates a `useEffect` hook to perform post-render adjustments, such as fixing SVG transformations.
 *
 * @param {MDXContentProps} props - The properties for the MDXContent component.
 * @param {MDXRemoteSerializeResult} props.content - The serialized MDX data to render.
 * @returns {JSX.Element} The rendered MDX content, structured within an `<article>` tag with applied prose styling.
 */
export function MDXContent({ content, slug }: MDXContentProps): JSX.Element {
  const contentRef = useRef<HTMLDivElement>(null);

  /**
   * @useEffect
   * This effect hook runs once after the component mounts. Its purpose is to find all SVG elements
   * rendered within the MDX content (via `contentRef`) and apply `processSvgTransforms` to each one.
   * This is a workaround for potential issues where SVG transformations might not be correctly
   * applied or interpreted by the browser directly from the MDX source, ensuring SVGs display as intended.
   */
  useEffect(() => {
    if (contentRef.current) {
      const svgs = contentRef.current.querySelectorAll("svg");
      for (const svg of svgs) {
        processSvgTransforms(svg);
      }
    }
  }, []);

  // Development diagnostics: detect invalid HTML structures from MDX output
  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    const root = contentRef.current;
    if (!root) return;

    // 1) Identify nested paragraphs which will cause hydration errors
    const nestedParagraphs = root.querySelectorAll("p p");
    if (nestedParagraphs.length > 0) {
      // Log a concise report with surrounding context
      const report = Array.from(nestedParagraphs)
        .slice(0, 10)
        .map((node) => {
          const outer = node.closest("p");
          const outerId = outer?.getAttribute("id") || "";
          const outerClass = outer?.getAttribute("class") || "";
          const innerClass = (node as HTMLElement).className || "";
          return {
            outerId,
            outerClass,
            innerClass,
            innerHTML: (node as HTMLElement).innerHTML.slice(0, 120),
          };
        });
      // Group logs (development only)
      console.groupCollapsed(
        `[MDX Diagnostics] Found ${nestedParagraphs.length} nested <p> elements (this can cause hydration errors)`,
      );
      console.table(report);
      console.groupEnd();
    }

    // 2) Footnote anchors inventory (#ref*, #fn*)
    const footnoteAnchors = root.querySelectorAll('a[href^="#ref"], a[href^="#fn"]');
    if (footnoteAnchors.length > 0) {
      const sample = Array.from(footnoteAnchors)
        .slice(0, 10)
        .map((a) => ({
          href: (a as HTMLAnchorElement).getAttribute("href"),
          text: a.textContent?.slice(0, 60),
        }));
      console.debug("[MDX Diagnostics] Footnote anchors detected:", {
        count: footnoteAnchors.length,
        sample,
      });
    }

    // 3) Superscripts inventory
    const supers = root.querySelectorAll("sup");
    if (supers.length > 0) {
      console.debug("[MDX Diagnostics] <sup> elements detected:", supers.length);
    }
  }, []);

  const CompiledMdxComponent = useMemo(() => {
    const precompiled = slug ? GENERATED_BLOG_MDX_COMPONENTS[slug] : undefined;
    return precompiled ?? buildMdxComponent(content);
  }, [content, slug]);

  return (
    <CollapseDropdownProvider>
      <article
        ref={contentRef} // Ref for post-render SVG processing
        suppressHydrationWarning={true} // Suppresses minor hydration warnings common with complex MDX
        className={cn(
          // Base prose styles for overall typography and layout
          "prose dark:prose-invert mx-auto",
          // Customizations for prose elements
          "prose-headings:text-gray-900 dark:prose-headings:text-white",
          "prose-h1:font-bold prose-h1:leading-tight",
          "prose-h2:font-bold prose-h2:leading-tight",
          "prose-h3:font-bold prose-h3:leading-tight",
          "prose-a:text-blue-600 dark:prose-a:text-blue-400 hover:prose-a:text-blue-500 dark:hover:prose-a:text-blue-300",
          "prose-p:break-words prose-p:text-base prose-p:leading-7", // Includes custom line height for paragraphs
          "prose-img:rounded-lg prose-img:shadow-md",
          "prose-hr:hidden", // Hides default horizontal rules
          "prose-li:text-base prose-li:leading-7", // Includes custom line height for list items
          "prose-ul:pl-6",
          "prose-ol:pl-6",
          "prose-blockquote:pl-4 prose-blockquote:border-l-4 prose-blockquote:border-blue-500 dark:prose-blockquote:border-blue-400",
          "blog-content", // Marker class for potential global styling or scripting
          "prose-spacing-override", // Custom class to potentially override prose's default vertical spacing for direct children
        )}
      >
        {/* Wrapper div to enforce consistent vertical spacing between direct children of MDX content */}
        <div className="flex flex-col space-y-5">
          <MDXProvider components={components}>
            {React.createElement(CompiledMdxComponent)}
          </MDXProvider>
        </div>
      </article>
    </CollapseDropdownProvider>
  );
}

// Default export for usage, e.g. with next/dynamic or direct import
export default MDXContent;
