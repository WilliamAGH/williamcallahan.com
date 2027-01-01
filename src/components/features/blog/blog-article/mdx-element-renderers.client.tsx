"use client";

import Link from "next/link";
import React, { type ComponentProps, isValidElement } from "react";
import { cn } from "@/lib/utils";
import { ExternalLink } from "../../../ui/external-link.client";

import { toKeyed, withKeyedChildren } from "./mdx-keyed-children";

export const CodeRenderer = ({ className, children, ...rest }: ComponentProps<"code">) => {
  const isBlockCode = className?.includes("language-"); // Heuristic for code within <pre>

  return (
    <code
      className={cn(
        "font-medium align-middle font-mono", // Base styles
        isBlockCode
          ? "whitespace-pre" // For <code> inside <pre>: respect all whitespace. Display will be handled by CSS.
          : "bg-gray-100/80 dark:bg-gray-800/70 text-gray-900 dark:text-gray-100 px-1.5 sm:px-2 py-0.5 rounded-md whitespace-normal break-words ring-1 ring-inset ring-black/5 dark:ring-white/10", // Styles for INLINE <code>
        "text-[13px] leading-relaxed",
        className, // Merge className from MDX (e.g., language-bash)
      )}
      {...rest}
    >
      {children}
    </code>
  );
};

export const AnchorRenderer = (props: ComponentProps<"a">) => {
  const { href, children, className, ...rest } = props;

  const unwrapParagraph = (node: React.ReactNode): React.ReactNode => {
    if (
      isValidElement<{ children?: React.ReactNode }>(node) &&
      node.type === "p" &&
      Object.hasOwn(node, "props")
    ) {
      return (node as React.ReactElement<{ children?: React.ReactNode }>).props.children;
    }
    return node;
  };

  const normalizedChildren = toKeyed(
    React.Children.map(children, (child: React.ReactNode) => unwrapParagraph(child)) ?? [],
  );
  if (!href) {
    return (
      <a {...rest} className={className}>
        {normalizedChildren}
      </a>
    );
  }

  // Treat footnote-style anchors (#fn*, #ref*) specially: keep them clickable
  // but remove default link styling so superscripts render cleanly.
  if (href.startsWith("#fn") || href.startsWith("#ref")) {
    return (
      <a href={href} {...rest} className={cn("no-underline text-inherit", className)}>
        {normalizedChildren}
      </a>
    );
  }

  if (href.startsWith("http://") || href.startsWith("https://")) {
    return (
      <ExternalLink href={href} {...rest} className={className}>
        {normalizedChildren}
      </ExternalLink>
    );
  }
  if (href.startsWith("/")) {
    const { onClick, onMouseEnter, onTouchStart, ...linkProps } = rest;
    return (
      <Link
        href={href}
        {...linkProps}
        {...(onClick === undefined ? {} : { onClick })}
        {...(onMouseEnter === undefined ? {} : { onMouseEnter })}
        {...(onTouchStart === undefined ? {} : { onTouchStart })}
        className={className}
      >
        {normalizedChildren}
      </Link>
    );
  }
  return (
    <a href={href} className="text-inherit no-underline hover:underline" {...rest}>
      {normalizedChildren}
    </a>
  );
};

export const SupRenderer = ({ className, children, ...rest }: ComponentProps<"sup">) => (
  <sup className={cn("align-super text-[0.75em] leading-none ml-0.5", className)} {...rest}>
    {children}
  </sup>
);

export const H1Renderer = ({ children, ...props }: ComponentProps<"h1">) => (
  <h1 className="text-3xl font-bold text-gray-900 dark:text-white leading-tight" {...props}>
    {children}
  </h1>
);

export const H2Renderer = ({ children, ...props }: ComponentProps<"h2">) => (
  <h2 className="text-2xl font-bold text-gray-900 dark:text-white leading-tight" {...props}>
    {children}
  </h2>
);

export const H3Renderer = ({ children, ...props }: ComponentProps<"h3">) => (
  <h3 className="text-xl font-bold text-gray-900 dark:text-white leading-tight" {...props}>
    {children}
  </h3>
);

export const UlRenderer = ({ className, children, ...rest }: ComponentProps<"ul">) => (
  <ul
    {...rest}
    className={cn("pl-6 list-disc text-gray-700 dark:text-gray-300 text-base", className)}
  >
    {withKeyedChildren(children, "li")}
  </ul>
);

export const OlRenderer = ({ className, children, ...rest }: ComponentProps<"ol">) => (
  <ol
    {...rest}
    className={cn("pl-6 list-decimal text-gray-700 dark:text-gray-300 text-base", className)}
  >
    {withKeyedChildren(children, "li")}
  </ol>
);

export const LiRenderer = (props: ComponentProps<"li">) => (
  <li className="mb-1 pl-1 text-gray-700 dark:text-gray-300 text-base" {...props} />
);

export const BlockquoteRenderer = ({ children, ...rest }: ComponentProps<"blockquote">) => (
  <blockquote
    className="pl-4 border-l-4 border-blue-500 dark:border-blue-400 italic text-gray-700 dark:text-gray-300 bg-blue-50 dark:bg-blue-900/20 py-3 px-4 rounded-r-md shadow-sm text-base"
    {...rest}
  >
    {toKeyed(children)}
  </blockquote>
);

export const HrRenderer = (props: ComponentProps<"hr">) => <hr className="hidden" {...props} />;

export const TableRenderer = (props: ComponentProps<"table">) => {
  const { children, className, ...restProps } = props;
  return (
    <div className="overflow-x-auto rounded-lg border border-gray-200 dark:border-gray-700 shadow-sm">
      <table
        {...restProps}
        className={cn(
          "min-w-full divide-y divide-gray-200 dark:divide-gray-700",
          "bg-white dark:bg-gray-900", // Table background
          className,
        )}
      >
        {toKeyed(children)}
      </table>
    </div>
  );
};

export const TbodyRenderer = (props: ComponentProps<"tbody">) => {
  const { children, ...rest } = props;
  return <tbody {...rest}>{toKeyed(children)}</tbody>;
};

export const TrRenderer = (props: ComponentProps<"tr">) => {
  const { children, ...rest } = props;
  return <tr {...rest}>{toKeyed(children)}</tr>;
};

export const TheadRenderer = (props: ComponentProps<"thead">) => {
  const { children, ...rest } = props;
  return (
    <thead className="bg-gray-50 dark:bg-gray-800" {...rest}>
      {toKeyed(children)}
    </thead>
  );
};

export const ThRenderer = (props: ComponentProps<"th">) => (
  <th
    scope="col"
    className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-gray-600 dark:text-gray-300 whitespace-nowrap"
    {...props}
  />
);

export const TdRenderer = (props: ComponentProps<"td">) => (
  <td className="px-4 py-3 text-sm text-gray-700 dark:text-gray-300 whitespace-nowrap" {...props} />
);
