import { z } from "zod/v4";
import { embeddingSpaceIdSchema } from "@/types/schemas/embedding-space";
import { aiFeatureIdentifierSchema } from "@/types/schemas/ai-feature";
import { CONTENT_EMBEDDING_DOMAINS } from "@/types/db/embeddings";

export const aiUpstreamApiModeSchema = z.enum(["chat_completions", "responses"]);
export type AiUpstreamApiMode = z.infer<typeof aiUpstreamApiModeSchema>;

/**
 * Gateway priority tier sent as the `X-Tier` header to the llm-gateway.
 *
 * Tier selection is per-call — every caller classifies its workload so the
 * gateway can size reserved concurrency and queue depth appropriately.
 *
 *   production-a — live AI chat turns (user-blocking)
 *   production-b — reserved for future live/user-blocking workloads
 *   production-z — live render embeddings (search queries)
 *   default      — unclassified; avoid setting this explicitly
 *   batch        — background jobs and backfills (not user-facing)
 */
export const openAiCompatibleTierSchema = z.enum([
  "production-a",
  "production-b",
  "production-z",
  "default",
  "batch",
]);
export type OpenAiCompatibleTier = z.infer<typeof openAiCompatibleTierSchema>;

/**
 * Stable workload labels recorded by the LLM gateway from the `X-User-ID`
 * header. The tier remains a separate routing header; these labels are the
 * source and operation dimensions used for cost attribution.
 */
export const queryEmbeddingPurposeSchema = z.enum([...CONTENT_EMBEDDING_DOMAINS, "all", "rag"]);
export type QueryEmbeddingPurpose = z.infer<typeof queryEmbeddingPurposeSchema>;

export const openAiCompatibleWorkloadSchema = z.union([
  z.templateLiteral(["williamcallahan.com:", aiFeatureIdentifierSchema, ":live"]),
  z.templateLiteral(["williamcallahan.com:", queryEmbeddingPurposeSchema, "SearchEmbedding:live"]),
  z.templateLiteral([
    "williamcallahan.com:",
    z.enum(CONTENT_EMBEDDING_DOMAINS),
    "IndexEmbedding:batch",
  ]),
  z.literal("williamcallahan.com:bookmarkTagAliases:batch"),
]);
export type OpenAiCompatibleWorkload = z.infer<typeof openAiCompatibleWorkloadSchema>;

const openAiCompatibleToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.object({
    name: z.string().min(1),
    arguments: z.string().min(1),
  }),
});

const openAiCompatibleSystemOrUserMessageSchema = z.object({
  role: z.enum(["system", "user"]),
  content: z.string().min(1),
});

const openAiCompatibleRequestAssistantMessageSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.string().optional(),
    tool_calls: z.array(openAiCompatibleToolCallSchema).optional(),
  })
  .refine((value) => typeof value.content === "string" || (value.tool_calls?.length ?? 0) > 0, {
    message: "Assistant message must include content or tool_calls",
  });

const openAiCompatibleResponsesInputAssistantMessageSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.string().optional(),
    refusal: z.string().optional(),
    tool_calls: z.array(openAiCompatibleToolCallSchema).optional(),
  })
  .refine(
    (value) =>
      typeof value.content === "string" ||
      typeof value.refusal === "string" ||
      (value.tool_calls?.length ?? 0) > 0,
    {
      message: "Assistant message must include content, refusal, or tool_calls",
    },
  );

const openAiCompatibleResponseAssistantMessageSchema = z
  .object({
    role: z.literal("assistant"),
    content: z.string().nullable().optional(),
    refusal: z.string().nullable().optional(),
    tool_calls: z.array(openAiCompatibleToolCallSchema).optional(),
  })
  .refine(
    (value) =>
      typeof value.content === "string" ||
      typeof value.refusal === "string" ||
      (value.tool_calls?.length ?? 0) > 0,
    {
      message: "Assistant message must include content, refusal, or tool_calls",
    },
  );

const openAiCompatibleToolMessageSchema = z.object({
  role: z.literal("tool"),
  content: z.string().min(1),
  tool_call_id: z.string().min(1),
});

export const openAiCompatibleChatRoleSchema = z.enum(["system", "user", "assistant", "tool"]);

export const openAiCompatibleChatMessageSchema = z.union([
  openAiCompatibleSystemOrUserMessageSchema,
  openAiCompatibleRequestAssistantMessageSchema,
  openAiCompatibleToolMessageSchema,
]);

export type OpenAiCompatibleChatMessage = z.infer<typeof openAiCompatibleChatMessageSchema>;

const openAiCompatibleFunctionToolSchema = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().optional(),
  }),
});

const openAiCompatibleToolChoiceSchema = z.union([
  z.enum(["none", "auto", "required"]),
  z.object({
    type: z.literal("function"),
    function: z.object({
      name: z.string().min(1),
    }),
  }),
]);

// Mirrors the gateway's full accepted vocabulary (OPENAI_REASONING_EFFORTS). The per-model ceiling
// is the gateway's business: it clamps a requested level to whatever that model declares in
// `reasoning.effort_levels` on /v1/models, so a narrower list here only removes reachable levels.
export const reasoningEffortSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

const responseFormatTextSchema = z.object({ type: z.literal("text") });

const responseFormatJsonObjectSchema = z.object({ type: z.literal("json_object") });

const responseFormatJsonSchemaConfigSchema = z.object({
  name: z.string().min(1),
  schema: z.record(z.string(), z.unknown()),
  strict: z.boolean().optional(),
  description: z.string().optional(),
});

const responseFormatJsonSchema = z.object({
  type: z.literal("json_schema"),
  json_schema: responseFormatJsonSchemaConfigSchema,
});

export const openAiCompatibleResponseFormatSchema = z.union([
  responseFormatTextSchema,
  responseFormatJsonObjectSchema,
  responseFormatJsonSchema,
]);

export type OpenAiCompatibleResponseFormat = z.infer<typeof openAiCompatibleResponseFormatSchema>;

export const openAiCompatibleChatCompletionsRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(openAiCompatibleChatMessageSchema).min(1),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  max_tokens: z.number().int().min(1).max(128000).optional(),
  reasoning_effort: reasoningEffortSchema.nullable().optional(),
  tools: z.array(openAiCompatibleFunctionToolSchema).optional(),
  tool_choice: openAiCompatibleToolChoiceSchema.optional(),
  parallel_tool_calls: z.boolean().optional(),
  response_format: openAiCompatibleResponseFormatSchema.optional(),
  prompt_cache_key: z.string().min(1).optional(),
});

export type OpenAiCompatibleChatCompletionsRequest = z.infer<
  typeof openAiCompatibleChatCompletionsRequestSchema
>;

const openAiCompatibleResponsesFunctionToolSchema = z.object({
  type: z.literal("function"),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  parameters: z.record(z.string(), z.unknown()).nullable().optional(),
  strict: z.boolean().nullable().optional(),
});

const openAiCompatibleResponsesToolChoiceSchema = z.union([
  z.enum(["none", "auto", "required"]),
  z.object({
    type: z.literal("allowed_tools"),
    mode: z.enum(["auto", "required"]),
    tools: z.array(z.record(z.string(), z.unknown())),
  }),
  z.object({ type: z.literal("apply_patch") }),
  z.object({ type: z.literal("shell") }),
  z.object({ type: z.literal("function"), name: z.string().min(1) }),
  z.object({ type: z.literal("custom"), name: z.string().min(1) }),
  z.object({
    type: z.literal("mcp"),
    server_label: z.string().min(1),
    name: z.string().nullable().optional(),
  }),
  z.object({
    type: z.enum([
      "file_search",
      "web_search_preview",
      "computer_use_preview",
      "web_search_preview_2025_03_11",
      "image_generation",
      "code_interpreter",
    ]),
  }),
]);

const openAiCompatibleResponsesInputMessageSchema = z.union([
  openAiCompatibleSystemOrUserMessageSchema,
  openAiCompatibleResponsesInputAssistantMessageSchema,
  openAiCompatibleToolMessageSchema,
]);

export const openAiCompatibleResponsesRequestSchema = z
  .object({
    model: z.string().min(1),
    input: z.array(openAiCompatibleResponsesInputMessageSchema).min(1),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    max_output_tokens: z.number().int().min(1).max(128000).optional(),
    tools: z.array(openAiCompatibleResponsesFunctionToolSchema).optional(),
    tool_choice: openAiCompatibleResponsesToolChoiceSchema.optional(),
    parallel_tool_calls: z.boolean().optional(),
    prompt_cache_key: z.string().min(1).optional(),
    reasoning: z
      .object({
        effort: reasoningEffortSchema.nullable().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

export type OpenAiCompatibleResponsesRequest = z.infer<
  typeof openAiCompatibleResponsesRequestSchema
>;

const openAiCompatibleChatCompletionsChoiceSchema = z.object({
  message: openAiCompatibleResponseAssistantMessageSchema,
  finish_reason: z.string().optional(),
});

export const openAiCompatibleChatCompletionsResponseSchema = z.object({
  id: z.string().optional(),
  choices: z.array(openAiCompatibleChatCompletionsChoiceSchema).min(1),
});

export type OpenAiCompatibleChatCompletionsResponse = z.infer<
  typeof openAiCompatibleChatCompletionsResponseSchema
>;

const openAiCompatibleResponsesFunctionCallArgumentsSchema = z
  .union([z.string(), z.record(z.string(), z.unknown())])
  .transform((value) => (typeof value === "string" ? value : JSON.stringify(value)));

export const openAiCompatibleResponsesFunctionCallSchema = z.object({
  type: z.literal("function_call"),
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: openAiCompatibleResponsesFunctionCallArgumentsSchema,
});

export type OpenAiCompatibleResponsesFunctionCall = z.infer<
  typeof openAiCompatibleResponsesFunctionCallSchema
>;

/** Narrow schema for extracting output_text from Responses API output items */
export const responsesOutputTextItemSchema = z.object({
  type: z.literal("message"),
  content: z.array(
    z.object({
      type: z.literal("output_text"),
      text: z.string(),
    }),
  ),
});

/** Narrow schema for extracting refusal text from Responses API output items */
export const responsesOutputRefusalItemSchema = z.object({
  type: z.literal("message"),
  content: z.array(
    z.object({
      type: z.literal("refusal"),
      refusal: z.string(),
    }),
  ),
});

/** Combined schema: parse a Responses API output item once and discriminate by content type */
export const responsesOutputMessageItemSchema = z.union([
  responsesOutputTextItemSchema,
  responsesOutputRefusalItemSchema,
]);

export const endpointCompatibleEmbeddingsRequestSchema = z.object({
  model: z.string().min(1),
  input: z.array(z.string().trim().min(1)).min(1),
  dimensions: z.number().int().min(32).max(2560).optional(),
});

export type EndpointCompatibleEmbeddingsRequest = z.infer<
  typeof endpointCompatibleEmbeddingsRequestSchema
>;

export const endpointCompatibleEmbeddingsResponseSchema = z.object({
  object: z.literal("list"),
  data: z
    .array(
      z.object({
        object: z.literal("embedding"),
        embedding: z.array(z.number()).min(1),
        index: z.number().int().nonnegative(),
      }),
    )
    .min(1),
});

export type EndpointCompatibleEmbeddingsResponse = z.infer<
  typeof endpointCompatibleEmbeddingsResponseSchema
>;

/** Resolved config for endpoint-compatible /v1/embeddings calls. */
export const endpointCompatibleEmbeddingConfigSchema = z.object({
  baseUrl: z.string(),
  apiKey: z.string(),
  embeddingSpaceId: embeddingSpaceIdSchema,
  model: z.string(),
});
export type EndpointCompatibleEmbeddingConfig = z.infer<
  typeof endpointCompatibleEmbeddingConfigSchema
>;

const openAiCompatibleResponsesStatusSchema = z.enum([
  "completed",
  "failed",
  "in_progress",
  "cancelled",
  "queued",
  "incomplete",
]);
const openAiCompatibleResponsesErrorSchema = z
  .object({ code: z.string().min(1), message: z.string().min(1) })
  .loose();

export const openAiCompatibleResponsesResponseSchema = z.object({
  id: z.string().min(1),
  output_text: z.string(),
  output: z.array(z.unknown()),
  status: openAiCompatibleResponsesStatusSchema.optional(),
  error: openAiCompatibleResponsesErrorSchema.nullable().optional(),
});

export type OpenAiCompatibleResponsesResponse = z.infer<
  typeof openAiCompatibleResponsesResponseSchema
>;

export const baseUrlSchema = z.url();
export const modelSchema = z.string().min(1);
