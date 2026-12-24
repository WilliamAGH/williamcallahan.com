import type { AiChatModelStreamUpdate } from "@/types/schemas/ai-openai-compatible-client";
import type {
  AiUpstreamApiMode,
  OpenAiCompatibleResponseFormat,
  ReasoningEffort,
} from "@/types/schemas/ai-openai-compatible";

export interface AiChatRequest {
  userText?: string;
  system?: string;
  messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature?: number;
  top_p?: number;
  reasoning_effort?: ReasoningEffort | null;
  response_format?: OpenAiCompatibleResponseFormat;
  apiMode?: AiUpstreamApiMode;
  conversationId?: string;
  /** Entity whose analysis this request generates; the server persists the validated result. */
  analysisEntityId?: string;
}

export interface AiChatClientOptions {
  signal?: AbortSignal;
  forceNewToken?: boolean;
  onStreamEvent?: (update: AiChatModelStreamUpdate) => void;
}

export interface AiBrowserTokenCache {
  token: string;
  expiresAtMs: number;
}
