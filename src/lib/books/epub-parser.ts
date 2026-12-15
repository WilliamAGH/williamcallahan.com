/**
 * ePub Parser Utility (In-Memory, Cloudflare Workers & Node.js Compatible)
 * @module lib/books/epub-parser
 * @description
 * Parses ePub archives directly from an in-memory Buffer using Node/Workers
 * `node:zlib` (`inflateRawSync`) and `cheerio` XML parsing — no temporary files,
 * no `node:fs`, and no native `epub2` dependency.
 */

import { inflateRawSync } from "node:zlib";
import { load } from "cheerio";
import type {
  EpubMetadata,
  EpubChapter,
  OpfManifestEntry,
  ParsedEpub,
  ParsedOpfArchive,
  EpubParseOptions,
} from "@/types/books/parsing";
import { epubMetadataSchema } from "@/types/schemas/book";

const MAX_UNICODE_CODE_POINT = 0x10ffff;
const MIN_CHAPTER_TEXT_LENGTH = 10;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIR_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

// =============================================================================
// IN-MEMORY ZIP EXTRACTION
// =============================================================================

function findZipEndOfCentralDirectory(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error("Invalid EPUB archive: ZIP end-of-central-directory record not found.");
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  const eocdOffset = findZipEndOfCentralDirectory(buffer);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);
  const centralDirEnd = centralDirOffset + centralDirSize;

  const entries = new Map<string, Buffer>();
  let cursor = centralDirOffset;

  while (cursor + 46 <= centralDirEnd && cursor + 46 <= buffer.length) {
    if (buffer.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_SIGNATURE) {
      break;
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const fileName = buffer.subarray(cursor + 46, cursor + 46 + fileNameLength).toString("utf8");
    cursor += 46 + fileNameLength + extraLength + commentLength;

    if (fileName.endsWith("/")) continue;
    if (localHeaderOffset + 30 > buffer.length) continue;
    if (buffer.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_HEADER_SIGNATURE) continue;

    const localFileNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const contentStart = localHeaderOffset + 30 + localFileNameLength + localExtraLength;
    const contentEnd = contentStart + compressedSize;
    if (contentEnd > buffer.length) continue;

    const compressedSlice = buffer.subarray(contentStart, contentEnd);
    if (compressionMethod === ZIP_METHOD_STORE) {
      entries.set(fileName, Buffer.from(compressedSlice));
    } else if (compressionMethod === ZIP_METHOD_DEFLATE) {
      entries.set(fileName, inflateRawSync(compressedSlice));
    }
  }

  return entries;
}

function resolveArchivePath(baseDir: string, relativeHref: string): string {
  const cleanedHref = decodeURIComponent(relativeHref.split("#")[0] ?? relativeHref);
  const segments = (baseDir ? `${baseDir}/${cleanedHref}` : cleanedHref).split("/");
  const resolved: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      resolved.pop();
    } else {
      resolved.push(segment);
    }
  }
  return resolved.join("/");
}

function getArchiveDir(archivePath: string): string {
  const slashIndex = archivePath.lastIndexOf("/");
  return slashIndex === -1 ? "" : archivePath.slice(0, slashIndex);
}

// =============================================================================
// HTML TO TEXT CONVERSION
// =============================================================================

function htmlToText(html: string): string {
  let text = html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "");
  text = text.replace(/<\/(p|div|h[1-6]|li|tr|br|hr)[^>]*>/gi, "\n");
  text = text.replace(/<br[^>]*\/?>/gi, "\n");
  text = text.replace(/<[^>]+>/g, "");

  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const numeric = Number(code);
      return Number.isFinite(numeric) && numeric >= 0 && numeric <= MAX_UNICODE_CODE_POINT
        ? String.fromCodePoint(numeric)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => {
      const numeric = Number.parseInt(code, 16);
      return Number.isFinite(numeric) && numeric >= 0 && numeric <= MAX_UNICODE_CODE_POINT
        ? String.fromCodePoint(numeric)
        : "";
    });

  return text
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word.length > 0).length;
}

function formatChapterIdAsTitle(id: string): string {
  const prefixMap: Record<string, string> = {
    fm: "Front Matter",
    ch: "Chapter",
    chapter: "Chapter",
    part: "Part",
    sec: "Section",
    app: "Appendix",
    appendix: "Appendix",
    toc: "Table of Contents",
    cover: "Cover",
    title: "Title Page",
    copyright: "Copyright",
    dedication: "Dedication",
    preface: "Preface",
    intro: "Introduction",
    conclusion: "Conclusion",
    epilogue: "Epilogue",
    prologue: "Prologue",
    bib: "Bibliography",
    index: "Index",
    glossary: "Glossary",
    ack: "Acknowledgments",
  };

  const match = id.match(/^([a-z]+)[-_]?(\d+)?$/i);
  if (match) {
    const [, prefix, num] = match;
    const lowerPrefix = prefix?.toLowerCase() ?? "";
    const label = prefixMap[lowerPrefix] || prefix;
    return num ? `${label} ${parseInt(num, 10)}` : (label ?? id);
  }

  return id.replace(/[-_]/g, " ").replace(/\b\w/g, (character) => character.toUpperCase());
}

// =============================================================================
// OPF / METADATA PARSING
// =============================================================================

function parseOpfArchive(buffer: Buffer): ParsedOpfArchive {
  const entries = readZipEntries(buffer);
  const containerXml = entries.get("META-INF/container.xml")?.toString("utf8");
  if (!containerXml) {
    throw new Error("Invalid EPUB archive: META-INF/container.xml not found.");
  }

  const $container = load(containerXml, { xml: true });
  const opfPath = $container("rootfile").first().attr("full-path")?.trim();
  if (!opfPath) {
    throw new Error("Invalid EPUB archive: OPF rootfile path missing in container.xml.");
  }

  const opfXml = entries.get(opfPath)?.toString("utf8");
  if (!opfXml) {
    throw new Error(`Invalid EPUB archive: OPF file "${opfPath}" not found.`);
  }

  const opfDir = getArchiveDir(opfPath);
  const $opf = load(opfXml, { xml: true });

  const readFirstText = (selectors: readonly string[]): string | undefined => {
    for (const selector of selectors) {
      const text = $opf(selector).first().text().trim();
      if (text.length > 0) return text;
    }
    return undefined;
  };

  const readAllTexts = (selectors: readonly string[]): string[] | undefined => {
    const found: string[] = [];
    for (const selector of selectors) {
      $opf(selector).each((_idx, el) => {
        const text = $opf(el).text().trim();
        if (text.length > 0 && !found.includes(text)) found.push(text);
      });
    }
    return found.length > 0 ? found : undefined;
  };

  let isbn: string | undefined;
  let uuid: string | undefined;
  $opf("dc\\:identifier, identifier").each((_idx, el) => {
    const text = $opf(el).text().trim();
    const scheme = ($opf(el).attr("opf:scheme") ?? $opf(el).attr("scheme") ?? "").toLowerCase();
    if (!text) return;
    if (scheme === "isbn" || text.toLowerCase().startsWith("urn:isbn:")) {
      isbn ??= text.replace(/^urn:isbn:/i, "");
    } else if (scheme === "uuid" || text.toLowerCase().startsWith("urn:uuid:")) {
      uuid ??= text.replace(/^urn:uuid:/i, "");
    }
  });

  let series: string | undefined;
  let seriesIndex: number | undefined;
  let coverId: string | undefined;
  $opf("meta").each((_idx, el) => {
    const name = $opf(el).attr("name") ?? "";
    const property = $opf(el).attr("property") ?? "";
    const contentAttr = $opf(el).attr("content")?.trim();
    const text = $opf(el).text().trim();
    if (name === "cover" && contentAttr) {
      coverId ??= contentAttr;
    }
    if (name === "calibre:series" && contentAttr) {
      series ??= contentAttr;
    }
    if (property === "belongs-to-collection" && text) {
      series ??= text;
    }
    if (name === "calibre:series_index" && contentAttr) {
      const parsedIndex = Number(contentAttr);
      if (Number.isFinite(parsedIndex)) seriesIndex ??= parsedIndex;
    }
    if (property === "group-position" && text) {
      const parsedIndex = Number(text);
      if (Number.isFinite(parsedIndex)) seriesIndex ??= parsedIndex;
    }
  });

  const metadata = epubMetadataSchema.parse({
    title: readFirstText(["dc\\:title", "title"]) ?? "Unknown Title",
    author: readFirstText(["dc\\:creator", "creator"]) ?? "Unknown Author",
    authorFileAs: $opf("dc\\:creator, creator").first().attr("opf:file-as")?.trim() || undefined,
    publisher: readFirstText(["dc\\:publisher", "publisher"]),
    language: readFirstText(["dc\\:language", "language"]),
    description: readFirstText(["dc\\:description", "description"]),
    date: readFirstText(["dc\\:date", "date"]),
    subjects: readAllTexts(["dc\\:subject", "subject"]),
    isbn,
    uuid,
    series,
    seriesIndex,
    rights: readFirstText(["dc\\:rights", "rights"]),
    contributors: readAllTexts(["dc\\:contributor", "contributor"]),
    coverId,
  });

  const manifestById = new Map<string, OpfManifestEntry>();
  $opf("manifest item").each((_idx, el) => {
    const id = $opf(el).attr("id")?.trim();
    const href = $opf(el).attr("href")?.trim();
    if (!id || !href) return;
    manifestById.set(id, {
      id,
      href,
      mediaType: $opf(el).attr("media-type")?.trim() ?? "",
      properties: $opf(el).attr("properties")?.trim() ?? "",
    });
  });

  const spineItemIds: string[] = [];
  $opf("spine itemref").each((_idx, el) => {
    const idref = $opf(el).attr("idref")?.trim();
    if (idref) spineItemIds.push(idref);
  });

  const tocTitleByPath = new Map<string, string>();
  const tocId = $opf("spine").attr("toc")?.trim();
  const tocItem = tocId ? manifestById.get(tocId) : undefined;
  if (tocItem) {
    const tocPath = resolveArchivePath(opfDir, tocItem.href);
    const tocDir = getArchiveDir(tocPath);
    const tocXml = entries.get(tocPath)?.toString("utf8");
    if (tocXml) {
      const $toc = load(tocXml, { xml: true });
      $toc("navPoint").each((_idx, el) => {
        const label = $toc(el).find("navLabel text").first().text().trim();
        const src = $toc(el).find("content").first().attr("src")?.trim();
        if (label && src) {
          tocTitleByPath.set(resolveArchivePath(tocDir, src), label);
        }
      });
    }
  }

  return {
    entries,
    opfDir,
    metadata,
    manifestById,
    spineItemIds,
    tocTitleByPath,
  };
}

// =============================================================================
// PUBLIC EPUB API
// =============================================================================

export async function parseEpubFromBuffer(
  buffer: Buffer,
  options: EpubParseOptions = {},
): Promise<ParsedEpub> {
  const { maxChapters, includeHtml = false } = options;
  const normalizedMaxChapters =
    typeof maxChapters === "number" && Number.isFinite(maxChapters) && maxChapters > 0
      ? Math.floor(maxChapters)
      : undefined;

  const archive = parseOpfArchive(buffer);
  const spineSlice = normalizedMaxChapters
    ? archive.spineItemIds.slice(0, normalizedMaxChapters)
    : archive.spineItemIds;

  const chapters: EpubChapter[] = [];
  for (let index = 0; index < spineSlice.length; index++) {
    const itemId = spineSlice[index];
    if (!itemId) continue;

    const item = archive.manifestById.get(itemId);
    if (!item) continue;

    const chapterPath = resolveArchivePath(archive.opfDir, item.href);
    const htmlBuffer = archive.entries.get(chapterPath);
    if (!htmlBuffer) continue;

    const htmlContent = htmlBuffer.toString("utf8");
    const textContent = htmlToText(htmlContent);
    if (textContent.length < MIN_CHAPTER_TEXT_LENGTH) continue;

    const title = archive.tocTitleByPath.get(chapterPath) ?? formatChapterIdAsTitle(itemId);
    chapters.push({
      id: itemId,
      title,
      order: index,
      htmlContent: includeHtml ? htmlContent : "",
      textContent,
      wordCount: countWords(textContent),
    });
  }

  const totalWordCount = chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0);

  return {
    metadata: archive.metadata,
    chapters,
    totalWordCount,
    totalChapters: chapters.length,
  };
}

export async function extractEpubMetadata(buffer: Buffer): Promise<EpubMetadata> {
  return parseOpfArchive(buffer).metadata;
}

export async function getEpubFullText(
  buffer: Buffer,
  options: EpubParseOptions = {},
): Promise<string> {
  const parsed = await parseEpubFromBuffer(buffer, options);

  const header = [
    `Title: ${parsed.metadata.title}`,
    `Author: ${parsed.metadata.author}`,
    parsed.metadata.publisher && `Publisher: ${parsed.metadata.publisher}`,
    parsed.metadata.date && `Date: ${parsed.metadata.date}`,
    parsed.metadata.isbn && `ISBN: ${parsed.metadata.isbn}`,
    parsed.metadata.description && `Description: ${parsed.metadata.description}`,
    "",
    "---",
    "",
  ]
    .filter(Boolean)
    .join("\n");

  const body = parsed.chapters
    .map((chapter) => {
      const title = chapter.title ? `## ${chapter.title}\n\n` : "";
      return title + chapter.textContent;
    })
    .join("\n\n---\n\n");

  return header + body;
}
