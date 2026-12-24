export type OpenAiCompatibleFeatureConfig = {
  baseUrl: string;
  model: string;
  apiKey?: string;
};

import type { AiGateTokenPayloadV1 } from "@/types/schemas/ai-chat";

export type AiGateTokenVerificationResult =
  | { ok: true; payload: AiGateTokenPayloadV1 }
  | { ok: false; reason: "invalid_format" | "invalid_signature" | "expired" | "mismatch" };
