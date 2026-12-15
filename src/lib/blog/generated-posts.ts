import path from "node:path";
import { authors } from "@/data/blog/authors";
import { getBlogPostImageCdnUrl } from "@/lib/utils/cdn-utils";
import type { GeneratedBlogEntry } from "@/types/blog";
import { generatedBlogBundleSchema } from "@/types/schemas/generated-blog";
import generatedBlogPostsRaw from "../../../generated/blog-posts.json";

const BLOG_POSTS_ROOT = path.join(process.cwd(), "data/blog/posts");

function resolveCoverImage(coverImage: string | undefined): string | undefined {
  if (coverImage === undefined || !coverImage.startsWith("/images/posts/")) return coverImage;

  try {
    const cdnUrl = getBlogPostImageCdnUrl(coverImage);
    if (cdnUrl !== undefined) return cdnUrl;
  } catch {
    // CDN env may be unset in offline tests or local dev; keep local path fallback.
  }

  return coverImage;
}

function loadGeneratedBlogRecords(): readonly GeneratedBlogEntry[] {
  const parsed = generatedBlogBundleSchema.safeParse(generatedBlogPostsRaw);
  if (!parsed.success) {
    console.warn("[blog] Generated blog-posts.json failed schema validation; ignoring bundle.");
    return [];
  }

  const records: GeneratedBlogEntry[] = [];
  for (const entry of parsed.data.posts) {
    const author = authors[entry.authorId];
    if (!author) continue;

    const resolvedCover = resolveCoverImage(entry.coverImage);
    records.push({
      fileName: entry.fileName,
      post: {
        id: entry.id,
        title: entry.title,
        slug: entry.slug,
        excerpt: entry.excerpt,
        content: entry.content,
        ...(entry.rawContent !== undefined && { rawContent: entry.rawContent }),
        publishedAt: entry.publishedAt,
        ...(entry.updatedAt !== undefined && { updatedAt: entry.updatedAt }),
        author,
        tags: entry.tags,
        ...(entry.readingTime !== undefined && { readingTime: entry.readingTime }),
        ...(resolvedCover !== undefined && { coverImage: resolvedCover }),
        ...(entry.coverImageBlurDataURL !== undefined && {
          coverImageBlurDataURL: entry.coverImageBlurDataURL,
        }),
        filePath: path.join(BLOG_POSTS_ROOT, entry.fileName),
        ...(entry.draft === true && { draft: true }),
      },
    });
  }

  return records;
}

let cachedRecords: readonly GeneratedBlogEntry[] | null = null;
let cachedBySlug: Map<string, GeneratedBlogEntry> | null = null;

function ensureLoaded(): readonly GeneratedBlogEntry[] {
  if (cachedRecords === null) {
    cachedRecords = loadGeneratedBlogRecords();
    cachedBySlug = new Map<string, GeneratedBlogEntry>(
      cachedRecords.map((record) => [record.post.slug, record]),
    );
  }
  return cachedRecords;
}

export function getGeneratedBlogRecords(): readonly GeneratedBlogEntry[] {
  return ensureLoaded();
}

export function getGeneratedBlogRecordBySlug(slug: string): GeneratedBlogEntry | undefined {
  ensureLoaded();
  return cachedBySlug?.get(slug);
}
