import "server-only";

import crypto from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { isOperationAllowed } from "@/lib/rate-limiter";
import {
  AI_GATE_HTTP_COOKIE_NAME,
  AI_GATE_HTTPS_COOKIE_NAME,
  createAiGateToken,
  getRequestOriginHostname,
  hashUserAgent,
  isAllowedAiGateHostname,
  isKnownCrawlerUserAgent,
} from "@/lib/ai/openai-compatible/gate-token";
import { getClientIp } from "@/lib/utils/request-utils";
import logger from "@/lib/utils/logger";
import { normalizeString } from "@/lib/utils";
import { safeJsonParse } from "@/lib/utils/json-utils";
import { cfVisitorSchema } from "@/types/schemas/api";
import {
  NO_STORE_HEADERS,
  buildApiRateLimitResponse,
  preventCaching,
  requireCloudflareHeaders,
} from "@/lib/utils/api-utils";

const TOKEN_RATE_LIMIT = {
  maxRequests: 30,
  windowMs: 60_000,
} as const;

const TOKEN_TTL_MS = 60_000;

function isSecureRequest(request: NextRequest): boolean {
  const cfVisitor = request.headers.get("cf-visitor");
  if (cfVisitor) {
    const parsed = safeJsonParse(cfVisitor, cfVisitorSchema);
    if (parsed?.scheme) {
      return normalizeString(parsed.scheme) === "https";
    }
  }

  const forwardedProto = request.headers.get("x-forwarded-proto");
  if (forwardedProto) {
    return normalizeString(forwardedProto.split(",")[0] ?? "") === "https";
  }

  const forwarded = request.headers.get("forwarded");
  if (forwarded) {
    const first = forwarded.split(",")[0] ?? "";
    const match = first.match(/proto=([^;]+)/i);
    if (match) {
      return normalizeString(match[1] ?? "") === "https";
    }
  }

  const forwardedSsl = request.headers.get("x-forwarded-ssl");
  if (forwardedSsl && normalizeString(forwardedSsl) === "on") {
    return true;
  }

  return request.nextUrl.protocol === "https:";
}

export function GET(request: NextRequest): NextResponse {
  preventCaching();
  const cloudflareResponse = requireCloudflareHeaders(request.headers, {
    route: "/api/ai/token",
    additionalHeaders: NO_STORE_HEADERS,
  });
  if (cloudflareResponse) {
    return cloudflareResponse;
  }

  const originHost = getRequestOriginHostname(request);
  if (!originHost || !isAllowedAiGateHostname(originHost)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const userAgent = request.headers.get("user-agent") ?? "";
  if (isKnownCrawlerUserAgent(userAgent)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const clientIp = getClientIp(request.headers, { fallback: "anonymous" });
  if (!isOperationAllowed("ai-token", clientIp, TOKEN_RATE_LIMIT)) {
    return buildApiRateLimitResponse({
      retryAfterSeconds: Math.ceil(TOKEN_RATE_LIMIT.windowMs / 1000),
      rateLimitScope: "ai-token",
      rateLimitLimit: TOKEN_RATE_LIMIT.maxRequests,
      rateLimitWindowSeconds: Math.ceil(TOKEN_RATE_LIMIT.windowMs / 1000),
    });
  }

  const secret = process.env.AI_TOKEN_SIGNING_SECRET?.trim();
  if (!secret) {
    logger.error("[AI Token] AI_TOKEN_SIGNING_SECRET is not configured");
    return NextResponse.json(
      { error: "AI token service not configured" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  const nonce = crypto.randomUUID();

  const now = Date.now();
  const token = createAiGateToken(secret, {
    v: 1,
    exp: now + TOKEN_TTL_MS,
    n: nonce,
    ip: clientIp,
    ua: hashUserAgent(userAgent),
  });

  const response = NextResponse.json(
    { token, expiresAt: new Date(now + TOKEN_TTL_MS).toISOString() },
    { status: 200, headers: NO_STORE_HEADERS },
  );

  const isHttps = isSecureRequest(request);
  const cookieName = isHttps ? AI_GATE_HTTPS_COOKIE_NAME : AI_GATE_HTTP_COOKIE_NAME;

  response.cookies.set({
    name: cookieName,
    value: nonce,
    httpOnly: true,
    secure: isHttps,
    sameSite: "strict",
    path: "/",
    maxAge: Math.ceil(TOKEN_TTL_MS / 1000),
  });

  return response;
}
