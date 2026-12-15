/**
 * Pre-build script to initialize build-generated JSON placeholders.
 *
 * Ensures `generated/csp-hashes.json` is ALWAYS reset to empty arrays before
 * every build, and ensures `generated/blog-posts.json` exists with a valid empty
 * payload when not yet populated by `scripts/generate-blog-data.ts`.
 *
 * @module init-csp-hashes
 */

import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const LOG_PREFIX = "[Init CSP Hashes]";
const outputFile = resolve(process.cwd(), "generated/csp-hashes.json");
const blogPostsFile = resolve(process.cwd(), "generated/blog-posts.json");
const outputDir = resolve(outputFile, "..");

if (!existsSync(outputDir)) {
  mkdirSync(outputDir, { recursive: true });
}

// ALWAYS-RESET GUARANTEE: never add an existence guard for csp-hashes.json.
writeFileSync(outputFile, JSON.stringify({ scriptSrc: [], styleSrc: [] }, null, 2));
console.log(`${LOG_PREFIX} csp-hashes.json reset to empty arrays at ${outputFile}`);

if (!existsSync(blogPostsFile)) {
  writeFileSync(blogPostsFile, JSON.stringify({ generatedAt: null, posts: [] }, null, 2));
  console.log(`${LOG_PREFIX} Initialized empty blog-posts.json placeholder at ${blogPostsFile}`);
}
