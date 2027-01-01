/**
 * Complete Work and Education Lists for AI Chat
 *
 * The site search matches words, so "Where has William worked?" finds nothing: no entry contains
 * "worked". Both lists are short enough to hand to the model whole, with dates, and entries that
 * do match the query go first.
 *
 * @module api/ai/chat/profile-lists
 */

import "server-only";

import { certifications, education } from "@/data/education";
import { experiences } from "@/data/experience";
import { searchEducation, searchExperience } from "@/lib/search/searchers/static-searchers";
import type { ScopeSearcher } from "@/types/rag";

const WORK_HISTORY: Awaited<ReturnType<ScopeSearcher>> = experiences.map((job) => ({
  title: job.company,
  description: [job.period, job.location, job.role].filter(Boolean).join(" | "),
  url: `/experience#${job.id}`,
  score: 0,
}));

const EDUCATION: Awaited<ReturnType<ScopeSearcher>> = [
  ...education.map((entry) => ({ ...entry, credential: entry.degree })),
  ...certifications.map((entry) => ({ ...entry, credential: entry.name })),
].map((entry) => ({
  title: entry.institution,
  description: [entry.year, entry.location, entry.credential].filter(Boolean).join(" | "),
  url: `/education#${entry.id}`,
  score: 0,
}));

function listAll(
  entries: Awaited<ReturnType<ScopeSearcher>>,
  search: ScopeSearcher,
): ScopeSearcher {
  const byUrl = new Map(entries.map((entry) => [entry.url, entry]));
  return async (query) => {
    const matches = await search(query);
    const ranked = matches.flatMap((match) => byUrl.get(match.url) ?? []);
    return [...new Set([...ranked, ...entries])];
  };
}

export const listWorkHistory = listAll(WORK_HISTORY, searchExperience);
export const listEducation = listAll(EDUCATION, searchEducation);
