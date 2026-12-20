import {
  baseUrlSchema,
  modelSchema,
  maxParallelSchema,
} from "@/types/schemas/ai-openai-compatible";
import type { OpenAiCompatibleFeatureConfig } from "@/types/ai-openai-compatible";
import type {
  AiUpstreamApiMode,
  EndpointCompatibleEmbeddingConfig,
} from "@/types/schemas/ai-openai-compatible";
import { requireEmbeddingSpaceIdForProviderModelId } from "@/lib/ai/embeddings/embedding-space-registry";

const DEFAULT_MODEL = "qwen3.8-27b-self-hosted";
const DEFAULT_MAX_PARALLEL = 1;
const DEFAULT_EMBEDDING_MODEL = "text-embedding-qwen3-embedding-4b";

function normalizeFeatureEnvKey(feature: string): string {
  return feature
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function readOptionalTrimmedEnv(key: string): string | undefined {
  const value = process.env[key];
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveOpenAiCompatibleFeatureConfig(
  feature: string,
): OpenAiCompatibleFeatureConfig {
  const normalized = normalizeFeatureEnvKey(feature);

  const featureBaseUrl = readOptionalTrimmedEnv(`AI_${normalized}_OPENAI_BASE_URL`);
  const featureModel = readOptionalTrimmedEnv(`AI_${normalized}_LLM_MODEL`);
  const featureApiKey = readOptionalTrimmedEnv(`AI_${normalized}_OPENAI_API_KEY`);
  const featureMaxParallel = readOptionalTrimmedEnv(`AI_${normalized}_MAX_PARALLEL`);

  const defaultBaseUrl = readOptionalTrimmedEnv("AI_DEFAULT_OPENAI_BASE_URL");
  const defaultModel = readOptionalTrimmedEnv("AI_DEFAULT_LLM_MODEL");
  const defaultApiKey = readOptionalTrimmedEnv("AI_DEFAULT_OPENAI_API_KEY");
  const defaultMaxParallel = readOptionalTrimmedEnv("AI_DEFAULT_MAX_PARALLEL");

  const configuredBaseUrl = featureBaseUrl ?? defaultBaseUrl;
  if (!configuredBaseUrl) {
    throw new Error(
      `Set AI_${normalized}_OPENAI_BASE_URL or AI_DEFAULT_OPENAI_BASE_URL to use ${feature}.`,
    );
  }
  const baseUrl = baseUrlSchema.parse(configuredBaseUrl);
  const preferredModel =
    feature === "book-analysis" || feature === "bookmark-analysis"
      ? "muse-glimmer-1.5-self-hosted"
      : (defaultModel ?? DEFAULT_MODEL);
  const model = modelSchema.parse(featureModel ?? preferredModel);
  const apiKey = featureApiKey ?? defaultApiKey;
  const maxParallel = maxParallelSchema.parse(
    Number(featureMaxParallel ?? defaultMaxParallel ?? DEFAULT_MAX_PARALLEL),
  );

  return apiKey ? { baseUrl, model, apiKey, maxParallel } : { baseUrl, model, maxParallel };
}

export function buildOpenAiApiBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.hash = "";
  url.search = "";

  const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  url.pathname = basePath.endsWith("/v1") ? basePath : `${basePath}/v1`;

  return url.toString();
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const url = new URL(buildOpenAiApiBaseUrl(baseUrl));
  const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/chat/completions`;
  return url.toString();
}

export function buildResponsesUrl(baseUrl: string): string {
  const url = new URL(buildOpenAiApiBaseUrl(baseUrl));
  const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/responses`;
  return url.toString();
}

export function resolvePreferredUpstreamModel(model: string): {
  primaryModel: string;
  fallbackModel: string | undefined;
} {
  const modelCandidates = model
    .split(",")
    .map((candidate) => candidate.trim())
    .filter((candidate) => candidate.length > 0);
  const primaryModel = modelCandidates[0] ?? model;
  const fallbackModel = modelCandidates[1];
  return { primaryModel, fallbackModel };
}

export function buildUpstreamQueueKey(args: {
  baseUrl: string;
  model: string;
  apiMode: AiUpstreamApiMode;
}): string {
  const upstreamUrl =
    args.apiMode === "responses"
      ? buildResponsesUrl(args.baseUrl)
      : buildChatCompletionsUrl(args.baseUrl);
  const { primaryModel } = resolvePreferredUpstreamModel(args.model);
  return `${upstreamUrl}::${primaryModel}`;
}

export function resolveDefaultEndpointCompatibleEmbeddingConfig(): EndpointCompatibleEmbeddingConfig | null {
  const embeddingModel = readOptionalTrimmedEnv("AI_DEFAULT_EMBEDDING_MODEL");
  if (!embeddingModel) {
    return null;
  }

  const baseUrl = readOptionalTrimmedEnv("AI_DEFAULT_OPENAI_BASE_URL");
  if (!baseUrl) {
    throw new Error("AI_DEFAULT_EMBEDDING_MODEL is set but AI_DEFAULT_OPENAI_BASE_URL is missing.");
  }

  const apiKey = readOptionalTrimmedEnv("AI_DEFAULT_OPENAI_API_KEY");
  if (!apiKey) {
    throw new Error("AI_DEFAULT_EMBEDDING_MODEL is set but AI_DEFAULT_OPENAI_API_KEY is missing.");
  }

  const model = modelSchema.parse(embeddingModel ?? DEFAULT_EMBEDDING_MODEL);
  const embeddingSpaceId = requireEmbeddingSpaceIdForProviderModelId(model);

  return {
    baseUrl: baseUrlSchema.parse(baseUrl),
    apiKey,
    embeddingSpaceId,
    model,
  };
}
