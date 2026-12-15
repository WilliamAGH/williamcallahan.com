/**
 * Unified Dynamic OG Image Generator
 * @module app/api/og/[entity]/route
 * @description
 * Generates branded 1200×630 OG images for all entity types through a shared composition layer.
 * Uses @vercel/og (Satori) for server-side image generation.
 *
 * Supported entities: books, bookmarks, blog, projects, thoughts, collection
 *
 * @example GET /api/og/books?title=...&coverUrl=...
 * @example GET /api/og/blog?title=...&author=...&coverUrl=...&tags=AI,Next.js
 * @example GET /api/og/thoughts?title=...&subtitle=...
 *
 * @see docs/features/opengraph.md for architecture details
 */

import { ImageResponse } from "next/og";
import type { NextRequest } from "next/server";

import {
  ogEntitySchema,
  ogBookParamsSchema,
  ogBookmarkParamsSchema,
  ogBlogParamsSchema,
  ogPayloadParamsSchema,
  ogProjectParamsSchema,
  ogTextParamsSchema,
} from "@/types/schemas/og-image";
import type { OgEntity } from "@/types/schemas/og-image";
import { fetchImageAsDataUrl, ImagePixelLimitError } from "@/lib/og-image/fetch-image";
import { OG_LAYOUT } from "@/lib/og-image/design-tokens";
import { renderBookLayout } from "@/lib/og-image/layouts/book-layout";
import { renderBookmarkLayout } from "@/lib/og-image/layouts/bookmark-layout";
import { renderBlogLayout } from "@/lib/og-image/layouts/blog-layout";
import { renderProjectLayout } from "@/lib/og-image/layouts/project-layout";
import { renderTextLayout } from "@/lib/og-image/layouts/text-layout";

/**
 * DO NOT ADD `export const runtime = "nodejs"` HERE - DO NOT REMOVE THIS COMMENT
 *
 * Next.js 16 guarantees Node.js runtime for all app/api/* routes by default.
 * Sharp's native bindings work correctly without an explicit runtime export.
 * Adding the runtime export breaks this project's build pipeline (tested empirically).
 *
 * @see docs/standards/nextjs-framework.md for framework runtime guarantees
 */

const COVER_BOX = { width: OG_LAYOUT.coverImageWidth, height: OG_LAYOUT.coverImageHeight };
const SCREENSHOT_BOX = {
  width: OG_LAYOUT.screenshotImageWidth,
  height: OG_LAYOUT.screenshotImageHeight,
};

function decodePayload(
  payload: string,
): { success: true; params: Record<string, string> } | { success: false; message: string } {
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    const result = ogPayloadParamsSchema.safeParse(parsed);
    return result.success
      ? { success: true, params: result.data }
      : { success: false, message: result.error.message };
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Parse search params into a plain object for Zod parsing */
function searchParamsToRecord(searchParams: URLSearchParams): Record<string, string> {
  const payload = searchParams.get("payload");
  if (payload) {
    const decoded = decodePayload(payload);
    if (decoded.success) return decoded.params;
    if ("message" in decoded) {
      console.error("[OG-Image] Invalid payload query param:", decoded.message);
    }
  }

  const record: Record<string, string> = {};
  for (const [key, value] of searchParams.entries()) {
    record[key] = value;
  }
  return record;
}

/** Render the appropriate layout based on entity type */
async function renderEntity(
  entity: OgEntity,
  params: Record<string, string>,
): Promise<React.ReactElement> {
  switch (entity) {
    case "books": {
      const parsed = ogBookParamsSchema.parse(params);
      const coverDataUrl = parsed.coverUrl
        ? await fetchImageAsDataUrl(parsed.coverUrl, COVER_BOX)
        : null;
      return renderBookLayout({ ...parsed, coverDataUrl });
    }
    case "bookmarks": {
      const parsed = ogBookmarkParamsSchema.parse(params);
      const screenshotDataUrl = parsed.screenshotUrl
        ? await fetchImageAsDataUrl(parsed.screenshotUrl, SCREENSHOT_BOX)
        : null;
      return renderBookmarkLayout({ ...parsed, screenshotDataUrl });
    }
    case "blog": {
      const parsed = ogBlogParamsSchema.parse(params);
      const coverDataUrl = parsed.coverUrl
        ? await fetchImageAsDataUrl(parsed.coverUrl, COVER_BOX)
        : null;
      return renderBlogLayout({ ...parsed, coverDataUrl });
    }
    case "projects": {
      const parsed = ogProjectParamsSchema.parse(params);
      const screenshotDataUrl = parsed.screenshotUrl
        ? await fetchImageAsDataUrl(parsed.screenshotUrl, SCREENSHOT_BOX)
        : null;
      return renderProjectLayout({ ...parsed, screenshotDataUrl });
    }
    case "thoughts":
    case "collection": {
      const parsed = ogTextParamsSchema.parse(params);
      return renderTextLayout(parsed);
    }
  }
  const unhandledEntity: never = entity;
  throw new Error(`Unhandled OG entity: ${String(unhandledEntity)}`);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ entity: string }> },
): Promise<ImageResponse | Response> {
  const { entity: rawEntity } = await params;

  const entityResult = ogEntitySchema.safeParse(rawEntity);
  if (!entityResult.success) {
    return new Response(`Invalid entity type: ${rawEntity}`, { status: 400 });
  }

  const { searchParams } = request.nextUrl;
  const queryParams = searchParamsToRecord(searchParams);

  try {
    const jsx = await renderEntity(entityResult.data, queryParams);
    const imageResponse = new ImageResponse(jsx, {
      width: OG_LAYOUT.width,
      height: OG_LAYOUT.height,
    });
    const pngBytes = await imageResponse.arrayBuffer();
    return new Response(pngBytes, {
      status: 200,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400, s-maxage=86400",
      },
    });
  } catch (error) {
    if (error instanceof ImagePixelLimitError) {
      console.warn(`[OG-Image] Rejected ${rawEntity} image: ${error.message}`);
      return new Response(error.message, { status: 413 });
    }
    console.error(`[OG-Image] Error generating ${rawEntity} image:`, error);
    return new Response("Failed to generate OG image", { status: 500 });
  }
}
