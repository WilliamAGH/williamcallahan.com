#!/usr/bin/env node
/**
 * Seed blog_posts from validated MDX frontmatter.
 *
 * This script runs under Node.js; withDatabase registers the repository
 * TypeScript resolver only for the canonical database mutation import.
 */

import fs from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import { blogPostInputSchema } from "../src/types/schemas/blog-frontmatter.ts";
import { withDatabase } from "./lib/with-database.node.mjs";

const PREFIX = "[seed-blog-posts]";

/** @param {string} flag */
function hasFlag(flag) {
  return process.argv.slice(2).includes(flag);
}

/** @param {string} postsDirectory @param {string[]} fileNames */
async function readBlogPostInputs(postsDirectory, fileNames) {
  return Promise.all(
    fileNames.map(async (fileName) => {
      const source = await fs.readFile(path.join(postsDirectory, fileName), "utf8");
      /** @type {{ content: string, data: unknown }} */
      const { content, data } = matter(source);
      return blogPostInputSchema.parse({ frontmatter: data, rawContent: content });
    }),
  );
}

/** @param {import("../src/types/schemas/blog-frontmatter.ts").BlogPostInput[]} posts */
async function upsertValidatedBlogPosts(posts) {
  return withDatabase(async () => {
    const { upsertBlogPosts } = await import("../src/lib/db/mutations/blog-posts.ts");
    return upsertBlogPosts(posts);
  });
}

async function run() {
  const postsDirectory = path.join(process.cwd(), "data/blog/posts");
  const directoryEntries = await fs.readdir(postsDirectory);
  const fileNames = directoryEntries.filter((fileName) => fileName.endsWith(".mdx")).toSorted();
  const posts = await readBlogPostInputs(postsDirectory, fileNames);

  console.log(`${PREFIX} Found ${posts.length} MDX files`);
  if (hasFlag("--dry-run")) {
    for (const { frontmatter } of posts) {
      console.log(`  ${frontmatter.slug}: ${frontmatter.title}`);
    }
    console.log(`${PREFIX} Dry run complete.`);
    return;
  }

  const upserted = await upsertValidatedBlogPosts(posts);
  console.log(`${PREFIX} Upserted ${upserted} blog posts`);
}

await run();
