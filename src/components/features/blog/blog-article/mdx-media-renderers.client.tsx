"use client";

import { type JSX } from "react";
import Image from "next/image";
import { Base64Image } from "@/components/utils/base64-image.client";
import { cn } from "@/lib/utils";
import {
  getBlogPostImageCdnUrl,
  getOptimizedImageSrc,
  shouldBypassOptimizer,
} from "@/lib/utils/cdn-utils";
import { BlogImageResolutionError } from "@/types/features/blog";
import type { ArticleImageProps, ArticleGalleryProps } from "@/types/features/blog";

import { toKeyed } from "./mdx-keyed-children";

/**
 * Resolves a blog image path to its optimized source URL.
 * Throws BlogImageResolutionError if optimization fails ([RC0b] - no silent fallbacks).
 *
 * Resolution paths:
 * - Data URLs → passed through unchanged (already embedded)
 * - Local `/images/posts/...` → CDN URLs via cover-image-map.json
 * - CDN URLs → passed through for Next.js optimization
 * - External URLs → proxied for SSRF protection
 *
 * @throws {BlogImageResolutionError} When image cannot be resolved to optimized URL
 */
function resolveBlogImageSrc(src: string): string {
  // Data URLs pass through unchanged - already embedded
  if (src.startsWith("data:")) {
    return src;
  }

  // Local blog post images: convert to CDN URLs using the cover image map
  if (src.startsWith("/images/posts/")) {
    const cdnUrl = getBlogPostImageCdnUrl(src);
    if (cdnUrl) {
      return cdnUrl;
    }
    throw new BlogImageResolutionError(
      src,
      `Missing CDN mapping. Run: tsx scripts/sync-blog-cover-images.ts`,
    );
  }

  // For all other URLs, use getOptimizedImageSrc which handles:
  // - CDN URLs → direct pass-through
  // - External URLs → proxy for SSRF protection
  // - Other local paths → pass-through
  const optimizedSrc = getOptimizedImageSrc(src);
  if (optimizedSrc === undefined) {
    throw new BlogImageResolutionError(src, `Unsupported URL format for optimization`);
  }
  return optimizedSrc;
}

/**
 * @component MdxImage
 * Renders an image within MDX content with caption support and width controls.
 * - Data URLs render via Base64Image for proper sizing.
 * - Local paths (`/images/posts/...`) are resolved to CDN URLs for optimization.
 * - External URLs are proxied for SSRF protection.
 * - Defaults to ~75% width on large screens; override with size, widthPct, or vwPct.
 *
 * @param {ArticleImageProps} props - The properties for the MdxImage component.
 * @param {string} [props.src=''] - The source URL or Base64 data string of the image.
 * @param {string} [props.alt=''] - The alternative text for the image.
 * @param {string} [props.caption] - Optional caption to display below the image.
 * @param {'full' | 'medium' | 'small'} [props.size='medium'] - Preset display size (ignored if widthPct/vwPct provided).
 * @param {number} [props.widthPct] - Optional container-relative width percentage (0–100).
 * @param {number} [props.vwPct] - Optional viewport-relative width percentage (0–100).
 * @param {boolean} [props.priority=false] - Whether the image is a priority for loading.
 * @returns {JSX.Element | null} The rendered image wrapped in a <figure> with an optional <figcaption>,
 *                               or null if `src` is missing/invalid.
 */
export const MdxImage = ({
  src = "",
  alt = "",
  caption,
  size = "medium",
  priority = false,
  widthPct,
  vwPct,
}: ArticleImageProps): JSX.Element | null => {
  if (typeof src !== "string" || !src) return null;

  // Responsive width defaults: center and keep images narrower than the content width
  // Default (medium): 75% on large screens, wider on small screens for readability
  let widthClass = "w-full md:w-5/6 lg:w-3/4";

  if (size === "full") {
    widthClass = "w-full";
  } else if (size === "small") {
    widthClass = "w-full sm:w-5/6 md:w-2/3 lg:w-1/2";
  }

  // Resolve the image source to an optimized URL (throws on failure per [RC0b])
  const resolvedSrc = resolveBlogImageSrc(src);
  const isDataUrl = src.startsWith("data:");

  // Choose the appropriate image component based on URL type
  let content: JSX.Element;

  if (isDataUrl) {
    // Data URLs: use Base64Image component (handles hydration properly)
    content = (
      <Base64Image
        src={src}
        alt={alt}
        width={1600}
        height={800}
        className="rounded-lg shadow-md w-full h-auto"
        preload={priority}
      />
    );
  } else {
    // All other URLs: use Next.js Image with proper optimization
    // - CDN URLs: Next.js optimizer handles WebP conversion, srcset
    // - Proxy URLs: bypass optimizer (already processed by API route)
    const useUnoptimized = shouldBypassOptimizer(resolvedSrc);
    content = (
      <Image
        src={resolvedSrc}
        alt={alt}
        width={1600}
        height={800}
        className="rounded-lg shadow-md w-full h-auto"
        preload={priority}
        sizes="(max-width: 768px) 100vw, (max-width: 1024px) 83vw, 75vw"
        {...(useUnoptimized ? { unoptimized: true } : {})}
      />
    );
  }

  const clampToStep = (value: number) => {
    const clamped = Math.max(0, Math.min(100, value));
    return Math.round(clamped / 5) * 5;
  };

  let widthModifierClass: string | undefined;
  if (typeof vwPct === "number" && !Number.isNaN(vwPct)) {
    widthModifierClass = `mdx-figure-vw-${clampToStep(vwPct)}`;
  } else if (typeof widthPct === "number" && !Number.isNaN(widthPct)) {
    widthModifierClass = `mdx-figure-w-${clampToStep(widthPct)}`;
  }

  return (
    <figure className={cn(widthClass, "mx-auto my-6", widthModifierClass)}>
      {content}
      {caption && (
        <figcaption className="mt-3 text-center text-sm text-muted-foreground">
          {caption}
        </figcaption>
      )}
    </figure>
  );
};

/**
 * @component ArticleGallery
 * A container component for creating a visually distinct gallery of images or other media
 * within MDX content. It applies specific styling for layout, background, and spacing.
 *
 * @param {ArticleGalleryProps} props - The properties for the ArticleGallery component.
 * @param {ReactNode} props.children - The elements to be rendered inside the gallery.
 * @param {string} [props.className=''] - Optional additional CSS classes for the gallery container.
 * @returns {JSX.Element} The rendered gallery container as a `<div>` element.
 */
export const ArticleGallery = ({ children, className = "" }: ArticleGalleryProps): JSX.Element => {
  return (
    <div
      className={`flow-root space-y-8 my-6 p-4 bg-gray-50 dark:bg-gray-800/30 rounded-lg ${className}`}
    >
      {toKeyed(children)}
    </div>
  );
};
