import "server-only";

import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { normalizeString } from "@/lib/utils";
import logger from "@/lib/utils/logger";
import { aiGateTokenPayloadV1Schema, type AiGateTokenPayloadV1 } from "@/types/schemas/ai-chat";
import type { AiGateTokenVerificationResult } from "@/types/ai-openai-compatible";

export const AI_GATE_HTTPS_COOKIE_NAME = "__Host-ai_gate_nonce";
export const AI_GATE_HTTP_COOKIE_NAME = "ai_gate_nonce";

const KNOWN_CRAWLER_USER_AGENT_PATTERN =
  /\b(meta-externalagent|meta-externalfetcher|facebookexternalhit|facebot|bytespider|gptbot|oai-searchbot|chatgpt-user|claudebot|claude-web|anthropic-ai|googlebot|googleother|google-extended|bingbot|msnbot|bingpreview|duckduckbot|yandexbot|baiduspider|applebot|slurp|perplexitybot|ccbot|semrushbot|ahrefsbot|mj12bot|dotbot|petalbot|amazonbot|cohere-ai|youbot|twitterbot|linkedinbot|slackbot|discordbot|whatsapp|telegrambot|scrapy)\b/i;

export function isKnownCrawlerUserAgent(userAgent: string): boolean {
  const trimmed = userAgent.trim();
  if (!trimmed) return false;
  return KNOWN_CRAWLER_USER_AGENT_PATTERN.test(trimmed);
}

export function isAllowedAiGateHostname(hostname: string): boolean {
  const lower = normalizeString(hostname);
  if (lower === "williamcallahan.com" || lower.endsWith(".williamcallahan.com")) return true;
  if (process.env.NODE_ENV !== "production" && (lower === "localhost" || lower === "127.0.0.1"))
    return true;
  return false;
}

function parseHeaderUrl(header: string | null, property: "hostname" | "pathname"): string | null {
  if (!header) return null;
  try {
    return new URL(header)[property];
  } catch (error: unknown) {
    logger.warn("[gate-token] Malformed request header URL", { header, property, error });
    return null;
  }
}

export function getRequestOriginHostname(request: NextRequest): string | null {
  return (
    parseHeaderUrl(request.headers.get("origin"), "hostname") ??
    parseHeaderUrl(request.headers.get("referer"), "hostname")
  );
}

export function getRequestPagePath(request: NextRequest): string | null {
  return parseHeaderUrl(request.headers.get("referer"), "pathname");
}

export function getBearerTokenFromRequest(request: NextRequest): string | null {
  const auth = request.headers.get("authorization");
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

export function getAiGateNonceCookie(request: NextRequest): string | null {
  return (
    request.cookies.get(AI_GATE_HTTPS_COOKIE_NAME)?.value ??
    request.cookies.get(AI_GATE_HTTP_COOKIE_NAME)?.value ??
    null
  );
}

function base64UrlEncode(input: Buffer | string): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecodeToBuffer(input: string): Buffer | null {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = `${normalized}${"=".repeat(padLength)}`;

  try {
    return Buffer.from(padded, "base64");
  } catch (error: unknown) {
    console.error("[gate-token] Failed to base64url-decode input:", input, error);
    return null;
  }
}

function hmacSha256Base64Url(secret: string, data: string): string {
  const digest = crypto.createHmac("sha256", secret).update(data, "utf8").digest();
  return base64UrlEncode(digest);
}

export function hashUserAgent(userAgent: string): string {
  return crypto.createHash("sha256").update(userAgent, "utf8").digest("hex");
}

export function createAiGateToken(secret: string, payload: AiGateTokenPayloadV1): string {
  const payloadJson = JSON.stringify(payload);
  const payloadB64 = base64UrlEncode(payloadJson);
  const sig = hmacSha256Base64Url(secret, payloadB64);
  return `${payloadB64}.${sig}`;
}

function parseAiGateTokenPayload(payload: unknown): AiGateTokenPayloadV1 | null {
  const result = aiGateTokenPayloadV1Schema.safeParse(payload);
  return result.success ? result.data : null;
}

export function verifyAiGateToken(
  secret: string,
  token: string,
  expected: { ip: string; ua: string; nonce: string },
  nowMs = Date.now(),
): AiGateTokenVerificationResult {
  const parts = token.split(".");
  const TOKEN_PART_COUNT = 2;
  if (parts.length !== TOKEN_PART_COUNT) return { ok: false, reason: "invalid_format" };

  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return { ok: false, reason: "invalid_format" };

  const expectedSig = hmacSha256Base64Url(secret, payloadB64);

  const sigBuf = base64UrlDecodeToBuffer(sig);
  const expectedBuf = base64UrlDecodeToBuffer(expectedSig);
  if (!sigBuf || !expectedBuf) return { ok: false, reason: "invalid_signature" };
  if (sigBuf.length !== expectedBuf.length) return { ok: false, reason: "invalid_signature" };
  if (!crypto.timingSafeEqual(sigBuf, expectedBuf))
    return { ok: false, reason: "invalid_signature" };

  const payloadBuf = base64UrlDecodeToBuffer(payloadB64);
  if (!payloadBuf) return { ok: false, reason: "invalid_format" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBuf.toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_format" };
  }

  const payload = parseAiGateTokenPayload(parsed);
  if (!payload) return { ok: false, reason: "invalid_format" };

  if (nowMs > payload.exp) return { ok: false, reason: "expired" };

  if (payload.ip !== expected.ip || payload.ua !== expected.ua || payload.n !== expected.nonce) {
    return { ok: false, reason: "mismatch" };
  }

  return { ok: true, payload };
}
