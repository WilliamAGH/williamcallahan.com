import fs from "node:fs/promises";
import path from "node:path";
import { authors } from "@/data/blog/authors";
import { getGeneratedBlogRecordBySlug, getGeneratedBlogRecords } from "@/lib/blog/generated-posts";
import { BLOG_POSTS_DIRECTORY, isValidBlogSlug, parseBlogMdxDocument } from "@/lib/blog/validation";
import { cacheContextGuards, USE_NEXTJS_CACHE, withCacheFallback } from "@/lib/cache";
import { getBlogPostImageCdnUrl } from "@/lib/utils/cdn-utils";
import { isCloudflareWorkerRuntime } from "@/lib/utils/cloudflare-runtime";
import type { BlogPost } from "@/types/blog";
import { formatSeoDate } from "../seo/utils";
import { assertServerOnly } from "../utils/ensure-server-only";

assertServerOnly();

function sanitizeCoverImage(coverImage: string | undefined): string | undefined {
  if (coverImage === undefined || !coverImage.startsWith("/images/posts/")) return coverImage;

  try {
    const cdnUrl = getBlogPostImageCdnUrl(coverImage);
    if (cdnUrl !== undefined) return cdnUrl;
    console.warn(`[blog] Missing cover image manifest entry for ${coverImage}.`);
  } catch (error) {
    console.warn(`[blog] Failed to resolve cover image ${coverImage}:`, error);
  }

  return coverImage;
}

async function createMdxPostFromSource(
  document: NonNullable<ReturnType<typeof parseBlogMdxDocument>>,
  filePath: string,
  skipHeavyProcessing: boolean,
): Promise<BlogPost | null> {
  const { content, frontmatter } = document;
  const author = authors[frontmatter.author];
  if (!author) {
    console.error(`[blog] Unknown author "${frontmatter.author}" in ${filePath}.`);
    return null;
  }

  let mdxSource: BlogPost["content"] = { compiledSource: "", scope: {}, frontmatter: {} };
  if (!skipHeavyProcessing) {
    const mdxCompiler = await import("@/lib/blog/mdx-compiler");
    mdxSource = await mdxCompiler.serializeBlogMdxContent(content);
  }

  const generatedBlur = getGeneratedBlogRecordBySlug(frontmatter.slug)?.post.coverImageBlurDataURL;

  return {
    id: `mdx-${frontmatter.slug}`,
    title: frontmatter.title,
    slug: frontmatter.slug,
    excerpt: frontmatter.excerpt,
    content: mdxSource,
    rawContent: content,
    publishedAt: formatSeoDate(frontmatter.publishedAt),
    ...(frontmatter.updatedAt !== undefined && { updatedAt: formatSeoDate(frontmatter.updatedAt) }),
    author,
    tags: frontmatter.tags,
    ...(frontmatter.readingTime !== undefined && { readingTime: frontmatter.readingTime }),
    coverImage: sanitizeCoverImage(frontmatter.coverImage),
    ...(generatedBlur !== undefined && { coverImageBlurDataURL: generatedBlur }),
    filePath,
    ...(frontmatter.draft === true && { draft: true }),
  };
}

export async function getMDXPost(
  frontmatterSlug: string,
  filePath: string,
  fileContentOverride?: string,
  skipHeavyProcessing = false,
): Promise<BlogPost | null> {
  try {
    const usesCanonicalPostsDir =
      BLOG_POSTS_DIRECTORY === path.join(process.cwd(), "data/blog/posts");
    if (fileContentOverride === undefined && usesCanonicalPostsDir) {
      const precompiled = getGeneratedBlogRecordBySlug(frontmatterSlug);
      if (precompiled) {
        return skipHeavyProcessing
          ? {
              ...precompiled.post,
              content: { compiledSource: "", scope: {}, frontmatter: {} },
            }
          : precompiled.post;
      }

      if (isCloudflareWorkerRuntime()) {
        return null;
      }
    }

    const source =
      fileContentOverride !== undefined ? fileContentOverride : await fs.readFile(filePath, "utf8");
    const document = parseBlogMdxDocument(source);
    if (!document) {
      console.warn(`[blog] Invalid frontmatter in ${filePath}.`);
      return null;
    }

    if (!isValidBlogSlug(frontmatterSlug) || document.frontmatter.slug !== frontmatterSlug) {
      console.warn(`[blog] Frontmatter slug mismatch in ${filePath}.`);
      return null;
    }

    return await createMdxPostFromSource(document, filePath, skipHeavyProcessing);
  } catch (error) {
    console.error(`[blog] Failed to process ${filePath} for slug "${frontmatterSlug}":`, error);
    throw error;
  }
}

async function getCachedMDXPost(
  frontmatterSlug: string,
  filePath: string,
  skipHeavyProcessing = false,
): Promise<BlogPost | null> {
  "use cache";
  cacheContextGuards.cacheLife("BlogMDX", "hours");
  cacheContextGuards.cacheTag("BlogMDX", "blog-mdx", `blog-post-${frontmatterSlug}`);
  return getMDXPost(frontmatterSlug, filePath, undefined, skipHeavyProcessing);
}

export async function getMDXPostCached(
  frontmatterSlug: string,
  filePath: string,
  fileContentOverride?: string,
  skipHeavyProcessing = false,
): Promise<BlogPost | null> {
  if (fileContentOverride !== undefined) {
    return getMDXPost(frontmatterSlug, filePath, fileContentOverride, skipHeavyProcessing);
  }

  if (!USE_NEXTJS_CACHE)
    return getMDXPost(frontmatterSlug, filePath, undefined, skipHeavyProcessing);

  return withCacheFallback(
    () => getCachedMDXPost(frontmatterSlug, filePath, skipHeavyProcessing),
    () => getMDXPost(frontmatterSlug, filePath, undefined, skipHeavyProcessing),
  );
}

export async function getAllMDXPosts(skipHeavyProcessing = false): Promise<BlogPost[]> {
  const usesCanonicalPostsDir =
    BLOG_POSTS_DIRECTORY === path.join(process.cwd(), "data/blog/posts");
  const precompiledRecords = usesCanonicalPostsDir ? getGeneratedBlogRecords() : [];
  if (precompiledRecords.length > 0) {
    return precompiledRecords.map(({ post }) =>
      skipHeavyProcessing
        ? { ...post, content: { compiledSource: "", scope: {}, frontmatter: {} } }
        : post,
    );
  }

  if (isCloudflareWorkerRuntime()) {
    throw new Error(
      "[blog] Pre-generated blog-posts.json is empty in Cloudflare Workers runtime. Run generate:blog-data before building.",
    );
  }

  try {
    const directoryEntries = await fs.readdir(BLOG_POSTS_DIRECTORY);
    const fileNames = directoryEntries.filter((file) => file.endsWith(".mdx"));
    const posts = await Promise.all(
      fileNames.map(async (fileName) => {
        const filePath = path.join(BLOG_POSTS_DIRECTORY, fileName);
        try {
          const document = parseBlogMdxDocument(await fs.readFile(filePath, "utf8"));
          if (!document) {
            console.warn(`[blog] Invalid frontmatter in ${fileName}; skipping.`);
            return null;
          }
          return createMdxPostFromSource(document, filePath, skipHeavyProcessing);
        } catch (error) {
          console.error(`[blog] Failed to load ${fileName}:`, error);
          throw error;
        }
      }),
    );

    const seenSlugs = new Set<string>();
    return posts.flatMap((post) => {
      if (!post) return [];
      if (seenSlugs.has(post.slug)) {
        console.warn(`[blog] Duplicate frontmatter slug "${post.slug}" in ${post.filePath}.`);
        return [];
      }
      seenSlugs.add(post.slug);
      return [post];
    });
  } catch (error) {
    console.error("[blog] Failed to load blog posts:", error);
    throw error;
  }
}

async function getCachedAllMDXPosts(skipHeavyProcessing = false): Promise<BlogPost[]> {
  "use cache";
  cacheContextGuards.cacheLife("BlogMDX", "hours");
  cacheContextGuards.cacheTag("BlogMDX", "blog", "mdx", "blog-posts-all");
  return getAllMDXPosts(skipHeavyProcessing);
}

export async function getAllMDXPostsCached(skipHeavyProcessing = false): Promise<BlogPost[]> {
  if (!USE_NEXTJS_CACHE) return getAllMDXPosts(skipHeavyProcessing);
  return withCacheFallback(
    () => getCachedAllMDXPosts(skipHeavyProcessing),
    () => getAllMDXPosts(skipHeavyProcessing),
  );
}

export async function getAllMDXPostsForSearch(): Promise<BlogPost[]> {
  const posts = await getAllMDXPosts();
  return posts.map(({ rawContent: _rawContent, ...post }) => post);
}

export function invalidateBlogCache(): void {
  if (!USE_NEXTJS_CACHE) return;
  cacheContextGuards.revalidateTag("BlogMDX", "blog", "mdx", "blog-posts-all", "blog-mdx");
  console.log("[Blog] Cache invalidated for all blog posts");
}

export function invalidateBlogPostCache(slug: string): void {
  if (!USE_NEXTJS_CACHE) return;
  cacheContextGuards.revalidateTag("BlogMDX", `blog-post-${slug}`);
  console.log(`[Blog] Cache invalidated for post: ${slug}`);
}
