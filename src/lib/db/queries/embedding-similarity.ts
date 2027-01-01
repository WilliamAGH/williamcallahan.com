import { sql } from "drizzle-orm";

import { db } from "@/lib/db/connection";
import type { ContentEmbeddingDomain } from "@/types/db/embeddings";
import type { ScoredCandidate, SimilarityCandidate } from "@/types/related-content";

const DEFAULT_LIMIT = 30;
const RECENCY_HALF_LIFE_DAYS = 180;
const COSINE_WEIGHT = 0.65;
const RECENCY_WEIGHT = 0.1;
const DOMAIN_DIVERSITY_WEIGHT = 0.05;
const QUALITY_WEIGHT = 0.1;
const TAG_ALIGNMENT_WEIGHT = 0.1;
const NEUTRAL_TAG_ALIGNMENT = 0.5;

function computeRecencyBoost(contentDate: string | null): number {
  if (!contentDate) {
    return 0.5;
  }

  const parsed = Date.parse(contentDate);
  if (!Number.isFinite(parsed)) {
    return 0.5;
  }

  const ageDays = Math.max(0, (Date.now() - parsed) / (1000 * 60 * 60 * 24));
  return Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
}

function computeDomainDiversityBoost(
  sourceDomain: ContentEmbeddingDomain,
  candidateDomain: ContentEmbeddingDomain,
): number {
  return sourceDomain === candidateDomain ? 0.4 : 1;
}

function computeQualityProxy(input: {
  hasDescription: boolean;
  isFavorite: boolean;
  hasWordCount: boolean;
}): number {
  const signals = [input.hasDescription, input.isFavorite, input.hasWordCount];
  const signalCount = signals.filter(Boolean).length;
  return signalCount / signals.length;
}

function computeTagAlignmentBoost(tagOverlap: number | undefined): number {
  if (typeof tagOverlap !== "number" || !Number.isFinite(tagOverlap)) {
    return NEUTRAL_TAG_ALIGNMENT;
  }
  return Math.min(1, Math.max(0, tagOverlap));
}

export function computeEmbeddingBlendScore(input: {
  similarity: number;
  contentDate: string | null;
  sourceDomain: ContentEmbeddingDomain;
  candidateDomain: ContentEmbeddingDomain;
  hasDescription: boolean;
  isFavorite: boolean;
  hasWordCount: boolean;
  tagOverlap?: number | undefined;
}): number {
  const recencyBoost = computeRecencyBoost(input.contentDate);
  const domainDiversityBoost = computeDomainDiversityBoost(
    input.sourceDomain,
    input.candidateDomain,
  );
  const qualityProxy = computeQualityProxy({
    hasDescription: input.hasDescription,
    isFavorite: input.isFavorite,
    hasWordCount: input.hasWordCount,
  });
  const tagAlignmentBoost = computeTagAlignmentBoost(input.tagOverlap);

  return (
    COSINE_WEIGHT * input.similarity +
    RECENCY_WEIGHT * recencyBoost +
    DOMAIN_DIVERSITY_WEIGHT * domainDiversityBoost +
    QUALITY_WEIGHT * qualityProxy +
    TAG_ALIGNMENT_WEIGHT * tagAlignmentBoost
  );
}

export function rankEmbeddingCandidates(options: {
  sourceDomain: ContentEmbeddingDomain;
  candidates: SimilarityCandidate[];
  bookmarkQualityById?:
    | ReadonlyMap<string, { hasDescription: boolean; isFavorite: boolean; hasWordCount: boolean }>
    | undefined;
  maxPerDomain?: number | undefined;
  maxTotal?: number | undefined;
}): ScoredCandidate[] {
  const {
    sourceDomain,
    candidates,
    bookmarkQualityById,
    maxPerDomain = 5,
    maxTotal = 20,
  } = options;
  const scored = candidates
    .map((candidate) => {
      const quality =
        candidate.domain === "bookmark" && bookmarkQualityById
          ? (bookmarkQualityById.get(candidate.entityId) ?? {
              hasDescription: false,
              isFavorite: false,
              hasWordCount: false,
            })
          : {
              hasDescription: candidate.title.trim().length > 0,
              isFavorite: false,
              hasWordCount: false,
            };

      return {
        ...candidate,
        score: computeEmbeddingBlendScore({
          similarity: candidate.similarity,
          contentDate: candidate.contentDate,
          sourceDomain,
          candidateDomain: candidate.domain,
          hasDescription: quality.hasDescription,
          isFavorite: quality.isFavorite,
          hasWordCount: quality.hasWordCount,
          tagOverlap: candidate.tagOverlap,
        }),
      };
    })
    .toSorted((a, b) => b.score - a.score);

  const domainCounts = new Map<ContentEmbeddingDomain, number>();
  const ranked: ScoredCandidate[] = [];
  for (const candidate of scored) {
    const count = domainCounts.get(candidate.domain) ?? 0;
    if (count >= maxPerDomain) {
      continue;
    }
    domainCounts.set(candidate.domain, count + 1);
    ranked.push(candidate);
    if (ranked.length >= maxTotal) {
      break;
    }
  }

  return ranked;
}

export async function findSimilarByEmbedding(
  domain: ContentEmbeddingDomain,
  entityId: string,
  limit: number = DEFAULT_LIMIT,
): Promise<SimilarityCandidate[]> {
  const sourceRows = await db.execute<{ exists: number }>(sql`
    SELECT 1 AS exists
    FROM embeddings
    WHERE domain = ${domain}
      AND entity_id = ${entityId}
      AND qwen_4b_fp16_embedding IS NOT NULL
    LIMIT 1
  `);
  if (sourceRows.length === 0) {
    return [];
  }

  const rows = await db.execute<{
    domain: ContentEmbeddingDomain;
    entity_id: string;
    title: string;
    content_date: string | null;
    similarity: number;
  }>(sql`
    SELECT
      e2.domain,
      e2.entity_id,
      e2.title,
      e2.content_date,
      1.0 - (e2.qwen_4b_fp16_embedding <=> e1.qwen_4b_fp16_embedding) AS similarity
    FROM embeddings e1, embeddings e2
    WHERE e1.domain = ${domain}
      AND e1.entity_id = ${entityId}
      AND e2.qwen_4b_fp16_embedding IS NOT NULL
      AND NOT (
        e2.domain = e1.domain
        AND split_part(e2.entity_id, '#chunk-', 1) = split_part(e1.entity_id, '#chunk-', 1)
      )
    ORDER BY e2.qwen_4b_fp16_embedding <=> e1.qwen_4b_fp16_embedding
    LIMIT ${limit * 2}
  `);

  const deduped = new Map<string, SimilarityCandidate>();
  for (const row of rows) {
    const normalizedEntityId =
      row.domain === "book" ? (row.entity_id.split("#chunk-")[0] ?? row.entity_id) : row.entity_id;
    if (
      row.domain === domain &&
      normalizedEntityId === (entityId.split("#chunk-")[0] ?? entityId)
    ) {
      continue;
    }
    const key = `${row.domain}:${normalizedEntityId}`;
    const existing = deduped.get(key);
    if (!existing || row.similarity > existing.similarity) {
      deduped.set(key, {
        domain: row.domain,
        entityId: normalizedEntityId,
        title: row.title,
        similarity: row.similarity,
        contentDate: row.content_date,
      });
    }
    if (deduped.size >= limit) break;
  }

  return Array.from(deduped.values());
}

export async function findRelatedBookmarkIdsForSeeds(options: {
  seedBookmarkIds: string[];
  excludeIds?: readonly string[];
  limit?: number;
  perSeedLimit?: number;
  minSimilarity?: number;
}): Promise<string[]> {
  const {
    seedBookmarkIds,
    excludeIds = [],
    limit = 24,
    perSeedLimit = DEFAULT_LIMIT,
    minSimilarity = 0.72,
  } = options;
  const uniqueSeeds = Array.from(new Set(seedBookmarkIds.filter(Boolean))).slice(0, 3);
  if (uniqueSeeds.length === 0 || limit < 1) {
    return [];
  }

  const excluded = new Set(excludeIds);
  const bestSimilarityById = new Map<string, number>();

  for (const seedId of uniqueSeeds) {
    const candidates = await findSimilarByEmbedding("bookmark", seedId, perSeedLimit);
    for (const candidate of candidates) {
      if (candidate.domain !== "bookmark") {
        continue;
      }
      if (candidate.similarity < minSimilarity || excluded.has(candidate.entityId)) {
        continue;
      }
      const existing = bestSimilarityById.get(candidate.entityId);
      if (existing === undefined || candidate.similarity > existing) {
        bestSimilarityById.set(candidate.entityId, candidate.similarity);
      }
    }
  }

  return Array.from(bestSimilarityById.entries())
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([entityId]) => entityId);
}
