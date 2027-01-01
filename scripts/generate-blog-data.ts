/**
 * Build-Time Blog Data Generator
 *
 * Pre-compiles repository MDX blog posts (`data/blog/posts/*.mdx`) and computes
 * cover image blur placeholders (`plaiceholder`/`sharp`) at build time into
 * `generated/blog-posts.json`. This eliminates runtime filesystem reads and
 * native `sharp` / `plaiceholder` execution on Cloudflare Workers (`workerd`).
 *
 * @module scripts/generate-blog-data
 */

import fs from "node:fs/promises";
import path from "node:path";
import { getPlaiceholder } from "plaiceholder";
import { authors } from "@/data/blog/authors";
import { compileBlogMdxModule, serializeBlogMdxContent } from "@/lib/blog/mdx-compiler";
import { BLOG_POSTS_DIRECTORY, parseBlogMdxDocument } from "@/lib/blog/validation";
import { formatSeoDate } from "@/lib/seo/utils";
import type { GeneratedBlogPostSnapshot } from "@/types/schemas/generated-blog";

const PUBLIC_DIRECTORY = path.join(process.cwd(), "public");
const OUTPUT_FILE = path.join(process.cwd(), "generated", "blog-posts.json");
const MDX_MODULES_DIRECTORY = path.join(process.cwd(), "generated", "blog-mdx");
const MDX_INDEX_TYPES =
  'import type { ComponentType } from "react";\nexport declare const GENERATED_BLOG_MDX_COMPONENTS: Readonly<Record<string, ComponentType>>;\n';

async function generateBlurDataURL(localImagePath: string): Promise<string | undefined> {
  if (!localImagePath.startsWith("/images/posts/")) return undefined;

  const normalizedPath = path.normalize(path.join(PUBLIC_DIRECTORY, localImagePath));
  if (!normalizedPath.startsWith(PUBLIC_DIRECTORY)) {
    console.warn(`[Generate Blog Data] Blocked invalid cover image path: ${localImagePath}`);
    return undefined;
  }

  const imageBuffer = await fs.readFile(normalizedPath);
  const { base64 } = await getPlaiceholder(imageBuffer, { size: 10 });
  return base64;
}

async function main(): Promise<void> {
  const directoryEntries = await fs.readdir(BLOG_POSTS_DIRECTORY);
  const fileNames = directoryEntries.filter((fileName) => fileName.endsWith(".mdx")).toSorted();

  const seenSlugs = new Set<string>();
  const compiledPosts: GeneratedBlogPostSnapshot[] = [];
  const compiledMdxModules: Array<{ slug: string; moduleFile: string; code: string }> = [];

  for (const fileName of fileNames) {
    const filePath = path.join(BLOG_POSTS_DIRECTORY, fileName);
    const source = await fs.readFile(filePath, "utf8");
    const document = parseBlogMdxDocument(source);
    if (!document) {
      console.warn(`[Generate Blog Data] Invalid frontmatter in ${fileName}; skipping.`);
      continue;
    }

    const { content, frontmatter } = document;
    if (!authors[frontmatter.author]) {
      console.warn(
        `[Generate Blog Data] Unknown author "${frontmatter.author}" in ${fileName}; skipping.`,
      );
      continue;
    }

    if (seenSlugs.has(frontmatter.slug)) {
      console.warn(
        `[Generate Blog Data] Duplicate frontmatter slug "${frontmatter.slug}" in ${fileName}; skipping.`,
      );
      continue;
    }
    seenSlugs.add(frontmatter.slug);

    const [mdxSource, mdxModuleCode, coverImageBlurDataURL] = await Promise.all([
      serializeBlogMdxContent(content),
      compileBlogMdxModule(content),
      frontmatter.coverImage !== undefined
        ? generateBlurDataURL(frontmatter.coverImage)
        : Promise.resolve(undefined),
    ]);

    const moduleFile = `post-${compiledMdxModules.length}.mjs`;
    compiledMdxModules.push({
      slug: frontmatter.slug,
      moduleFile,
      code: mdxModuleCode,
    });

    compiledPosts.push({
      fileName,
      id: `mdx-${frontmatter.slug}`,
      title: frontmatter.title,
      slug: frontmatter.slug,
      excerpt: frontmatter.excerpt,
      content: { compiledSource: mdxSource.compiledSource, scope: {}, frontmatter: {} },
      rawContent: content,
      publishedAt: formatSeoDate(frontmatter.publishedAt),
      ...(frontmatter.updatedAt !== undefined && {
        updatedAt: formatSeoDate(frontmatter.updatedAt),
      }),
      authorId: frontmatter.author,
      tags: frontmatter.tags,
      ...(frontmatter.readingTime !== undefined && { readingTime: frontmatter.readingTime }),
      ...(frontmatter.coverImage !== undefined && { coverImage: frontmatter.coverImage }),
      ...(coverImageBlurDataURL !== undefined && { coverImageBlurDataURL }),
      ...(frontmatter.draft === true && { draft: true }),
    });
  }

  await fs.rm(MDX_MODULES_DIRECTORY, { recursive: true, force: true });
  await fs.mkdir(MDX_MODULES_DIRECTORY, { recursive: true });
  const importLines: string[] = ['"use client";'];
  const mapEntries: string[] = [];
  for (let i = 0; i < compiledMdxModules.length; i += 1) {
    const mod = compiledMdxModules[i];
    if (!mod) continue;
    await fs.writeFile(path.join(MDX_MODULES_DIRECTORY, mod.moduleFile), mod.code, "utf8");
    const ident = `MdxPost_${i}`;
    importLines.push(`import ${ident} from "./${mod.moduleFile}";`);
    mapEntries.push(`  ${JSON.stringify(mod.slug)}: ${ident},`);
  }
  const indexModuleSource = [
    ...importLines,
    "export const GENERATED_BLOG_MDX_COMPONENTS = {",
    ...mapEntries,
    "};",
    "",
  ].join("\n");
  await Promise.all([
    fs.writeFile(path.join(MDX_MODULES_DIRECTORY, "index.mjs"), indexModuleSource, "utf8"),
    fs.writeFile(path.join(MDX_MODULES_DIRECTORY, "index.d.mts"), MDX_INDEX_TYPES, "utf8"),
  ]);

  await fs.mkdir(path.dirname(OUTPUT_FILE), { recursive: true });
  const payload = JSON.stringify({
    generatedAt: new Date().toISOString(),
    posts: compiledPosts,
  });
  await fs.writeFile(OUTPUT_FILE, payload, "utf8");
  console.log(
    `[Generate Blog Data] Compiled ${compiledPosts.length} MDX posts (${Buffer.byteLength(payload, "utf8").toLocaleString()} bytes) and ${compiledMdxModules.length} static ES modules to ${MDX_MODULES_DIRECTORY}`,
  );
}

main().catch((error: unknown) => {
  console.error("[Generate Blog Data] Failed:", error);
  process.exit(1);
});
