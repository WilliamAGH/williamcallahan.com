import "server-only";

import type { AnalysisDomain } from "@/types/ai-analysis";
import type { AnalysisFeatureId } from "@/types/features/ai-chat";
import { bookAiAnalysisResponseSchema } from "@/types/schemas/book-ai-analysis";
import { bookmarkAiAnalysisResponseSchema } from "@/types/schemas/bookmark-ai-analysis";
import { projectAiAnalysisResponseSchema } from "@/types/schemas/project-ai-analysis";

export const ANALYSIS_SCHEMA_BY_FEATURE = {
  "bookmark-analysis": bookmarkAiAnalysisResponseSchema,
  "book-analysis": bookAiAnalysisResponseSchema,
  "project-analysis": projectAiAnalysisResponseSchema,
} satisfies Record<
  AnalysisFeatureId,
  | typeof bookmarkAiAnalysisResponseSchema
  | typeof bookAiAnalysisResponseSchema
  | typeof projectAiAnalysisResponseSchema
>;

export const ANALYSIS_DOMAIN_BY_FEATURE = {
  "bookmark-analysis": "bookmarks",
  "book-analysis": "books",
  "project-analysis": "projects",
} satisfies Record<AnalysisFeatureId, AnalysisDomain>;

export const ANALYSIS_FIELD_CONFIG: Record<
  AnalysisFeatureId,
  {
    requiredFields: readonly string[];
    requiredStringFields: readonly string[];
    requiredListFields: readonly string[];
    detailKey: "contextualDetails" | "technicalDetails";
    nullableDetailFields: readonly string[];
    audienceField: "targetAudience" | "idealReader" | "targetUsers";
  }
> = {
  "bookmark-analysis": {
    requiredFields: [
      "summary",
      "category",
      "highlights",
      "contextualDetails",
      "relatedResources",
      "targetAudience",
    ],
    requiredStringFields: ["summary", "category", "targetAudience"],
    requiredListFields: ["highlights", "relatedResources"],
    detailKey: "contextualDetails",
    nullableDetailFields: ["primaryDomain", "format", "accessMethod"],
    audienceField: "targetAudience",
  },
  "book-analysis": {
    requiredFields: [
      "summary",
      "category",
      "keyThemes",
      "idealReader",
      "contextualDetails",
      "relatedReading",
      "whyItMatters",
    ],
    requiredStringFields: ["summary", "category", "idealReader", "whyItMatters"],
    requiredListFields: ["keyThemes", "relatedReading"],
    detailKey: "contextualDetails",
    nullableDetailFields: ["writingStyle", "readingLevel", "commitment"],
    audienceField: "idealReader",
  },
  "project-analysis": {
    requiredFields: [
      "summary",
      "category",
      "keyFeatures",
      "targetUsers",
      "technicalDetails",
      "relatedProjects",
      "uniqueValue",
    ],
    requiredStringFields: ["summary", "category", "targetUsers", "uniqueValue"],
    requiredListFields: ["keyFeatures", "relatedProjects"],
    detailKey: "technicalDetails",
    nullableDetailFields: ["architecture", "complexity", "maturity"],
    audienceField: "targetUsers",
  },
};

/**
 * Patterns identifying leaked reasoning/meta-instructions or fenced JSON blocks
 * inside parsed analysis string fields, without rejecting legitimate technical
 * formats (e.g. `opencode.jsonc`, `json5`), markdown fences, or ordinary English.
 */
export const PROMPT_LEAKAGE_PATTERNS: readonly RegExp[] = [
  /\bthe user wants (?:me to|us to|(?:strict|valid|only|structured)\s+json|json\s+only|(?:a|an)\s+json\s+(?:object|response|payload|output))\b/i,
  /\bprovide strict json\b/i,
  /\bplaceholder for the final answer\b/i,
  /```(?:json(?:c|5)?)?\s*[[{]/i,
  /<\/(?:think|thinking|thought|reasoning|analysis|final|assistant|system|user)\s*>/i,
];
