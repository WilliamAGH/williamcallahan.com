/**
 * Pure text builder functions for domain embedding backfill.
 *
 * Labels align with canonical contracts in embedding-field-specs-{content,entities}.ts.
 * Each function takes a raw SQL row and returns a labeled text string
 * suitable for the embedding model, or null if the row has no usable content.
 *
 * @module scripts/domain-embedding-text-builders
 */

import { BLOG_POST_EMBEDDING_FIELDS } from "../src/lib/db/embedding-field-specs-content.ts";

/**
 * @template {import("drizzle-orm").Table} Table
 * @typedef {import("drizzle-orm").InferSelectModel<Table, { dbColumnNames: true }>} SqlRow
 */
/** @import { ArtifactJson } from "./migrate-s3-data-to-pg.node.mjs" */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/ai-analysis.ts").aiAnalysisLatest>, "domain" | "entity_id"> & {payload: ArtifactJson}} AiAnalysisRow */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/opengraph.ts").opengraphMetadata>, "url_hash" | "url"> & {payload: ArtifactJson}} OgRow */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/thoughts.ts").thoughts>, "id" | "title" | "content" | "category" | "tags">} ThoughtRow */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/investments.ts").investments>, "id" | "name" | "description" | "category" | "stage" | "location" | "type" | "invested_year"> & {status: string, operating_status: string, accelerator: ArtifactJson}} InvestmentRow */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/books-individual.ts").booksIndividual>, "id" | "title" | "subtitle" | "publisher" | "description" | "ai_summary" | "thoughts"> & {authors: ArtifactJson, genres: ArtifactJson}} BookRow */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/blog-posts.ts").blogPosts>, "id" | "title" | "excerpt" | "author_name" | "raw_content"> & {tags: ArtifactJson; [column: string]: unknown}} BlogPostRow */
/** @typedef {Pick<SqlRow<typeof import("../src/lib/db/schema/projects.ts").projects>, "id" | "name" | "description" | "short_summary" | "url" | "github_url" | "note"> & {tags: ArtifactJson, tech_stack: ArtifactJson}} ProjectRow */

/** @param {unknown} candidate */
function trimmedStrings(candidate) {
  if (!Array.isArray(candidate)) return [];
  /** @type {readonly unknown[]} */
  const entries = candidate;
  return entries.flatMap((entry) =>
    typeof entry === "string" && entry.trim() ? [entry.trim()] : [],
  );
}

/** @param {AiAnalysisRow} row */
export function buildAiAnalysisText(row) {
  const payload = row.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const sections = [];
  const analysis = payload.analysis ?? payload;
  if (typeof analysis !== "object" || Array.isArray(analysis)) return null;
  if (typeof analysis.summary === "string" && analysis.summary.trim())
    sections.push(`AI Analysis Summary: ${analysis.summary.trim()}`);
  const highlights = trimmedStrings(analysis.highlights ?? analysis.keyHighlights);
  if (highlights.length > 0) sections.push(`AI Analysis Key Points: ${highlights.join("; ")}`);
  const themes = trimmedStrings(analysis.keyThemes ?? analysis.themes);
  if (themes.length > 0) sections.push(`AI Analysis Themes: ${themes.join("; ")}`);
  return sections.length > 0 ? sections.join("\n") : null;
}

/** @param {OgRow["payload"]} payload */
export function readOgTitle(payload) {
  if (payload && typeof payload === "object" && !Array.isArray(payload))
    return payload.title ?? payload.ogTitle;
  return undefined;
}

/** @param {OgRow} row */
export function buildOgText(row) {
  const payload = row.payload;
  if (!payload || typeof payload !== "object") return null;
  const sections = [];
  const title = readOgTitle(payload);
  if (typeof title === "string" && title.trim())
    sections.push(`OpenGraph Page Title: ${title.trim()}`);
  const desc = Array.isArray(payload) ? undefined : (payload.description ?? payload.ogDescription);
  if (typeof desc === "string" && desc.trim())
    sections.push(`OpenGraph Page Description: ${desc.trim()}`);
  if (typeof row.url === "string" && row.url.trim()) sections.push(`Page URL: ${row.url.trim()}`);
  return sections.length > 0 ? sections.join("\n") : null;
}

/** @param {ThoughtRow} row */
export function buildThoughtText(row) {
  const sections = [`Thought Title: ${row.title}`];
  if (typeof row.content === "string" && row.content.trim())
    sections.push(`Thought Full Text: ${row.content.trim()}`);
  if (typeof row.category === "string" && row.category.trim())
    sections.push(`Topic Category: ${row.category.trim()}`);
  if (Array.isArray(row.tags) && row.tags.length > 0)
    sections.push(`Topic Tags: ${row.tags.filter(Boolean).join(", ")}`);
  return sections.join("\n");
}

/** @param {InvestmentRow} row */
export function buildInvestmentText(row) {
  const sections = [`Company Name: ${row.name}`];
  if (typeof row.description === "string" && row.description.trim())
    sections.push(`Company Description: ${row.description.trim()}`);
  if (typeof row.category === "string" && row.category.trim())
    sections.push(`Business Sector: ${row.category.trim()}`);
  sections.push(`Funding Round at Entry: ${row.stage}`);
  sections.push(`Investment Outcome: ${row.status}`);
  sections.push(`Company Operating State: ${row.operating_status}`);
  if (typeof row.location === "string" && row.location.trim())
    sections.push(`Company Headquarters: ${row.location.trim()}`);
  sections.push(`Investment Vehicle: ${row.type}`);
  sections.push(`Year of Investment: ${row.invested_year}`);
  if (row.accelerator && typeof row.accelerator === "object" && !Array.isArray(row.accelerator)) {
    if (row.accelerator.program)
      sections.push(`Startup Accelerator Program: ${row.accelerator.program}`);
    if (row.accelerator.batch) sections.push(`Accelerator Cohort: ${row.accelerator.batch}`);
  }
  return sections.join("\n");
}

/** @param {BookRow} row */
export function buildBookText(row) {
  const sections = [`Book Title: ${row.title}`];
  if (typeof row.subtitle === "string" && row.subtitle.trim())
    sections.push(`Book Subtitle: ${row.subtitle.trim()}`);
  if (Array.isArray(row.authors) && row.authors.length > 0)
    sections.push(`Authors: ${row.authors.filter(Boolean).join(", ")}`);
  if (Array.isArray(row.genres) && row.genres.length > 0)
    sections.push(`Literary Genres: ${row.genres.filter(Boolean).join(", ")}`);
  if (typeof row.publisher === "string" && row.publisher.trim())
    sections.push(`Publisher Name: ${row.publisher.trim()}`);
  if (typeof row.description === "string" && row.description.trim())
    sections.push(`Book Description: ${row.description.trim()}`);
  if (typeof row.ai_summary === "string" && row.ai_summary.trim())
    sections.push(`AI-Generated Summary: ${row.ai_summary.trim()}`);
  if (typeof row.thoughts === "string" && row.thoughts.trim())
    sections.push(`Personal Reading Notes: ${row.thoughts.trim()}`);
  return sections.join("\n");
}

/** @param {string} sourceKey */
function toDatabaseColumnName(sourceKey) {
  return sourceKey
    .replaceAll(".", "_")
    .replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`);
}

/** @param {unknown} value */
function getEmbeddingValue(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  const values = trimmedStrings(value);
  return values.length > 0 ? values.join(", ") : null;
}

/** @param {BlogPostRow} row */
export function buildBlogPostText(row) {
  const sections = [];
  for (const field of BLOG_POST_EMBEDDING_FIELDS) {
    const value = getEmbeddingValue(row[toDatabaseColumnName(field.sourceKey)]);
    if (value !== null) {
      sections.push(`${field.label}: ${value}`);
      continue;
    }

    if (field.required) {
      throw new Error(`[blog-posts] Missing required embedding field: ${field.sourceKey}`);
    }
  }
  return sections.join("\n");
}

/** @param {ProjectRow} row */
export function buildProjectText(row) {
  const sections = [`Project Name: ${row.name}`];
  if (typeof row.short_summary === "string" && row.short_summary.trim())
    sections.push(`Project Summary: ${row.short_summary.trim()}`);
  if (typeof row.description === "string" && row.description.trim())
    sections.push(`Project Description: ${row.description.trim()}`);
  if (Array.isArray(row.tags) && row.tags.length > 0)
    sections.push(`Topic Tags: ${row.tags.filter(Boolean).join(", ")}`);
  if (Array.isArray(row.tech_stack) && row.tech_stack.length > 0)
    sections.push(`Technology Stack: ${row.tech_stack.filter(Boolean).join(", ")}`);
  if (typeof row.note === "string" && row.note.trim())
    sections.push(`Author Annotation: ${row.note.trim()}`);
  sections.push(`Project Website URL: ${row.url}`);
  if (typeof row.github_url === "string" && row.github_url.trim())
    sections.push(`Source Code Repository URL: ${row.github_url.trim()}`);
  return sections.join("\n");
}
