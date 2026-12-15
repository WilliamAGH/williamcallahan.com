/**
 * OG Image Fetcher (Cloudflare Workers & Node.js compatible)
 * @module lib/og-image/fetch-image
 * @description
 * Fetches external images, enforces SSRF and pixel-limit decompression bomb guards
 * using pure-JS header inspection (no native sharp/libvips binaries), and returns
 * Satori-compatible base64 data URLs.
 */

import type { BoundedImageMetadata, OgImageBox } from "@/types/opengraph";
import {
  ensureAbsoluteUrl,
  FETCH_TIMEOUT_MS,
  MAX_IMAGE_SIZE_BYTES,
  MAX_INPUT_PIXELS,
} from "./security";

const SATORI_SUPPORTED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/svg+xml",
]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_MIN_BYTES = 24;
const PNG_WIDTH_OFFSET = 16;
const PNG_HEIGHT_OFFSET = 20;

const GIF_MIN_BYTES = 10;
const GIF_HEADER_BYTES = 6;
const GIF_WIDTH_OFFSET = 6;
const GIF_HEIGHT_OFFSET = 8;

const JPEG_MIN_BYTES = 4;
const JPEG_MARKER_PREFIX = 0xff;
const JPEG_SOI_MARKER = 0xd8;
const JPEG_EOI_MARKER = 0xd9;
const JPEG_TEM_MARKER = 0x01;
const JPEG_RST0_MARKER = 0xd0;
const JPEG_RST7_MARKER = 0xd7;
const JPEG_SOF_RANGE_1_START = 0xc0;
const JPEG_SOF_RANGE_1_END = 0xc3;
const JPEG_SOF_RANGE_2_START = 0xc5;
const JPEG_SOF_RANGE_2_END = 0xc7;
const JPEG_SOF_RANGE_3_START = 0xc9;
const JPEG_SOF_RANGE_3_END = 0xcb;
const JPEG_SOF_RANGE_4_START = 0xcd;
const JPEG_SOF_RANGE_4_END = 0xcf;
const JPEG_MIN_SEGMENT_BYTES = 2;
const JPEG_SOF_HEADER_BYTES = 7;
const JPEG_SOF_HEIGHT_OFFSET = 3;
const JPEG_SOF_WIDTH_OFFSET = 5;

const WEBP_MIN_BYTES = 30;
const WEBP_RIFF_END = 4;
const WEBP_FORMAT_START = 8;
const WEBP_FORMAT_END = 12;
const WEBP_CHUNK_END = 16;
const WEBP_VP8L_SIGNATURE_OFFSET = 20;
const WEBP_VP8L_SIGNATURE = 0x2f;
const WEBP_VP8L_BITS_OFFSET = 21;
const WEBP_VP8L_DIM_MASK = 0x3fff;
const WEBP_VP8L_HEIGHT_SHIFT = 14;
const WEBP_VP8_SYNC_OFFSET_0 = 23;
const WEBP_VP8_SYNC_OFFSET_1 = 24;
const WEBP_VP8_SYNC_OFFSET_2 = 25;
const WEBP_VP8_SYNC_BYTE_0 = 0x9d;
const WEBP_VP8_SYNC_BYTE_1 = 0x01;
const WEBP_VP8_SYNC_BYTE_2 = 0x2a;
const WEBP_VP8_WIDTH_OFFSET = 26;
const WEBP_VP8_HEIGHT_OFFSET = 28;
const WEBP_VP8X_WIDTH_OFFSET = 24;
const WEBP_VP8X_HEIGHT_OFFSET = 27;
const BYTE_SHIFT_8 = 8;
const BYTE_SHIFT_16 = 16;

const SVG_SNIPPET_MAX_BYTES = 4096;
const REGEX_CAPTURE_SECOND = 2;

export class ImagePixelLimitError extends Error {
  constructor() {
    super(`Input image exceeds ${MAX_INPUT_PIXELS} pixel limit`);
    this.name = "ImagePixelLimitError";
  }
}

function readUInt24LE(buffer: Buffer, offset: number): number {
  const low = buffer.at(offset) ?? 0;
  const mid = buffer.at(offset + 1) ?? 0;
  const high = buffer.at(offset + 2) ?? 0;
  return low | (mid << BYTE_SHIFT_8) | (high << BYTE_SHIFT_16);
}

function readPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < PNG_MIN_BYTES) return null;
  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (buffer.at(index) !== PNG_SIGNATURE[index]) return null;
  }
  return {
    width: buffer.readUInt32BE(PNG_WIDTH_OFFSET),
    height: buffer.readUInt32BE(PNG_HEIGHT_OFFSET),
  };
}

function readGifDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < GIF_MIN_BYTES) return null;
  const header = buffer.subarray(0, GIF_HEADER_BYTES).toString("ascii");
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  return {
    width: buffer.readUInt16LE(GIF_WIDTH_OFFSET),
    height: buffer.readUInt16LE(GIF_HEIGHT_OFFSET),
  };
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= JPEG_SOF_RANGE_1_START && marker <= JPEG_SOF_RANGE_1_END) ||
    (marker >= JPEG_SOF_RANGE_2_START && marker <= JPEG_SOF_RANGE_2_END) ||
    (marker >= JPEG_SOF_RANGE_3_START && marker <= JPEG_SOF_RANGE_3_END) ||
    (marker >= JPEG_SOF_RANGE_4_START && marker <= JPEG_SOF_RANGE_4_END)
  );
}

function readJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (
    buffer.length < JPEG_MIN_BYTES ||
    buffer.at(0) !== JPEG_MARKER_PREFIX ||
    buffer.at(1) !== JPEG_SOI_MARKER
  ) {
    return null;
  }

  let offset = JPEG_MIN_SEGMENT_BYTES;
  while (offset + JPEG_SOF_HEIGHT_OFFSET < buffer.length) {
    if (buffer.at(offset) !== JPEG_MARKER_PREFIX) break;
    while (offset < buffer.length && buffer.at(offset) === JPEG_MARKER_PREFIX) offset++;
    if (offset >= buffer.length) break;

    const marker = buffer.at(offset);
    if (marker === undefined) break;
    offset++;

    const isStandaloneMarker =
      marker === JPEG_SOI_MARKER ||
      marker === JPEG_EOI_MARKER ||
      marker === JPEG_TEM_MARKER ||
      (marker >= JPEG_RST0_MARKER && marker <= JPEG_RST7_MARKER);
    if (isStandaloneMarker) continue;

    if (offset + 1 >= buffer.length) break;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < JPEG_MIN_SEGMENT_BYTES || offset + segmentLength > buffer.length) break;

    if (isJpegSofMarker(marker) && offset + JPEG_SOF_HEADER_BYTES <= buffer.length) {
      return {
        height: buffer.readUInt16BE(offset + JPEG_SOF_HEIGHT_OFFSET),
        width: buffer.readUInt16BE(offset + JPEG_SOF_WIDTH_OFFSET),
      };
    }

    offset += segmentLength;
  }

  return null;
}

function readWebpDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < WEBP_MIN_BYTES) return null;
  if (
    buffer.subarray(0, WEBP_RIFF_END).toString("ascii") !== "RIFF" ||
    buffer.subarray(WEBP_FORMAT_START, WEBP_FORMAT_END).toString("ascii") !== "WEBP"
  ) {
    return null;
  }

  const chunkType = buffer.subarray(WEBP_FORMAT_END, WEBP_CHUNK_END).toString("ascii");
  if (chunkType === "VP8X") {
    return {
      width: 1 + readUInt24LE(buffer, WEBP_VP8X_WIDTH_OFFSET),
      height: 1 + readUInt24LE(buffer, WEBP_VP8X_HEIGHT_OFFSET),
    };
  }

  if (chunkType === "VP8L" && buffer.at(WEBP_VP8L_SIGNATURE_OFFSET) === WEBP_VP8L_SIGNATURE) {
    const bits = buffer.readUInt32LE(WEBP_VP8L_BITS_OFFSET);
    return {
      width: (bits & WEBP_VP8L_DIM_MASK) + 1,
      height: ((bits >> WEBP_VP8L_HEIGHT_SHIFT) & WEBP_VP8L_DIM_MASK) + 1,
    };
  }

  if (
    chunkType === "VP8 " &&
    buffer.at(WEBP_VP8_SYNC_OFFSET_0) === WEBP_VP8_SYNC_BYTE_0 &&
    buffer.at(WEBP_VP8_SYNC_OFFSET_1) === WEBP_VP8_SYNC_BYTE_1 &&
    buffer.at(WEBP_VP8_SYNC_OFFSET_2) === WEBP_VP8_SYNC_BYTE_2
  ) {
    return {
      width: buffer.readUInt16LE(WEBP_VP8_WIDTH_OFFSET) & WEBP_VP8L_DIM_MASK,
      height: buffer.readUInt16LE(WEBP_VP8_HEIGHT_OFFSET) & WEBP_VP8L_DIM_MASK,
    };
  }

  return null;
}

function readSvgDimensions(buffer: Buffer): { width: number; height: number } | null {
  const snippet = buffer
    .subarray(0, Math.min(buffer.length, SVG_SNIPPET_MAX_BYTES))
    .toString("utf8");
  const svgTagMatch = snippet.match(/<svg\b([^>]*)>/i);
  if (!svgTagMatch) return null;

  const attrs = svgTagMatch[1] ?? "";
  const widthMatch = attrs.match(/\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)/i);
  const heightMatch = attrs.match(/\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (widthMatch?.[1] && heightMatch?.[1]) {
    return {
      width: Math.ceil(Number(widthMatch[1])),
      height: Math.ceil(Number(heightMatch[1])),
    };
  }

  const viewBoxMatch = attrs.match(
    /\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9]+(?:\.[0-9]+)?)\s+([0-9]+(?:\.[0-9]+)?)/i,
  );
  const viewBoxWidth = viewBoxMatch?.[1];
  const viewBoxHeight = viewBoxMatch?.[REGEX_CAPTURE_SECOND];
  if (viewBoxWidth && viewBoxHeight) {
    return {
      width: Math.ceil(Number(viewBoxWidth)),
      height: Math.ceil(Number(viewBoxHeight)),
    };
  }

  return null;
}

function inspectImageHeader(buffer: Buffer): BoundedImageMetadata {
  const png = readPngDimensions(buffer);
  if (png) return { ...png, format: "png", buffer };

  const jpeg = readJpegDimensions(buffer);
  if (jpeg) return { ...jpeg, format: "jpeg", buffer };

  const gif = readGifDimensions(buffer);
  if (gif) return { ...gif, format: "gif", buffer };

  const webp = readWebpDimensions(buffer);
  if (webp) return { ...webp, format: "webp", buffer };

  const svg = readSvgDimensions(buffer);
  if (svg) return { ...svg, format: "svg", buffer };

  return { width: 0, height: 0, format: "unknown", buffer };
}

function normalizeMimeType(contentType: string, format: BoundedImageMetadata["format"]): string {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "image/jpg") return "image/jpeg";
  if (SATORI_SUPPORTED_MIME_TYPES.has(mime)) return mime;

  switch (format) {
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    default:
      return mime;
  }
}

export async function openPixelBoundedImage(buffer: Buffer): Promise<BoundedImageMetadata> {
  const metadata = inspectImageHeader(buffer);
  if (metadata.width * metadata.height > MAX_INPUT_PIXELS) {
    throw new ImagePixelLimitError();
  }
  return metadata;
}

/**
 * Fetch an image URL and return a base64 data URL safe for Satori rendering.
 * Enforces SSRF guards, streaming size limit, and decompression-bomb pixel ceiling
 * without native image-processing binaries so it runs cleanly on Cloudflare Workers.
 */
export async function fetchImageAsDataUrl(url: string, _box: OgImageBox): Promise<string | null> {
  try {
    const absoluteUrl = ensureAbsoluteUrl(url);
    const response = await fetch(absoluteUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; OG-Image-Bot/1.0)",
        Accept: "image/png, image/jpeg, image/gif, image/svg+xml;q=0.9, image/*;q=0.5",
      },
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      console.error(`[OG-Image] Failed to fetch image: ${response.status}`);
      return null;
    }

    const contentType = response.headers.get("content-type");
    if (!contentType?.startsWith("image/")) {
      console.error(`[OG-Image] Invalid content-type: ${contentType}`);
      return null;
    }

    const reader = response.body?.getReader();
    if (!reader) {
      console.error("[OG-Image] No response body reader available");
      return null;
    }

    const chunks: Uint8Array[] = [];
    let totalSize = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      totalSize += value.length;
      if (totalSize > MAX_IMAGE_SIZE_BYTES) {
        await reader.cancel();
        console.error(
          `[OG-Image] Image exceeds size limit: ${totalSize} > ${MAX_IMAGE_SIZE_BYTES}`,
        );
        return null;
      }
      chunks.push(value);
    }

    const buffer = Buffer.concat(chunks);
    const bounded = await openPixelBoundedImage(buffer);
    const mimeType = normalizeMimeType(contentType, bounded.format);

    if (!SATORI_SUPPORTED_MIME_TYPES.has(mimeType)) {
      console.warn(`[OG-Image] Skipping Satori-unsupported image format: ${mimeType}`);
      return null;
    }

    return `data:${mimeType};base64,${buffer.toString("base64")}`;
  } catch (error) {
    if (error instanceof ImagePixelLimitError) throw error;
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      console.error(`[OG-Image] Fetch aborted/timeout after ${FETCH_TIMEOUT_MS}ms`);
    } else {
      console.error("[OG-Image] Error fetching image:", error);
    }
    // RC1a: error logged; null is the documented contract for callers
  }
  return null;
}
