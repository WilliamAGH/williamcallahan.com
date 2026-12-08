export type OpenAiCompatibleFeatureConfig = {
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxParallel: number;
};

export type AiUpstreamQueueSnapshot = {
  running: number;
  pending: number;
  maxParallel: number;
};

export type AiUpstreamQueuePosition = AiUpstreamQueueSnapshot & {
  inQueue: boolean;
  position: number | null;
};

export type UpstreamQueueDeferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

export type UpstreamQueuePendingTask = {
  id: string;
  priority: number;
  signal: AbortSignal;
  started: UpstreamQueueDeferred<void>;
  result: UpstreamQueueDeferred<string>;
  run: () => Promise<string>;
};

export type UpstreamQueuePositionListenerEntry = {
  listener: (position: AiUpstreamQueuePosition) => void;
  lastKey: string;
};

import type { AiGateTokenPayloadV1 } from "@/types/schemas/ai-chat";

export type AiGateTokenVerificationResult =
  | { ok: true; payload: AiGateTokenPayloadV1 }
  | { ok: false; reason: "invalid_format" | "invalid_signature" | "expired" | "mismatch" };
