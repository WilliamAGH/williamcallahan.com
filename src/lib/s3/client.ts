/**
 * S3 Client Factory
 *
 * Owns S3Client initialization and re-use. Reads env via config module only.
 *
 * @module lib/s3/client
 */

import { S3Client } from "@aws-sdk/client-s3";
import { FetchHttpHandler, streamCollector } from "@smithy/fetch-http-handler";
import { isCloudflareWorkerRuntime } from "@/lib/utils/cloudflare-runtime";
import { debug, isDebug } from "@/lib/utils/debug";
import { envLogger } from "@/lib/utils/env-logger";
import { getS3Config } from "./config";

const WORKERS_S3_REQUEST_TIMEOUT_MS = 15_000;

let s3ClientInstance: S3Client | null = null;
let cachedConfigKey: string | null = null;
let hasLoggedS3ClientInitialization = false;

export function resetS3Client(): void {
  s3ClientInstance = null;
  cachedConfigKey = null;
}

export function getS3Client(): S3Client {
  const config = getS3Config();

  // Cloudflare Workers isolates forbid reusing TCP/HTTPS sockets across requests and
  // AWS SDK v3's default NodeHttpHandler fails after repeated sequential HEAD/GET calls.
  // Pair FetchHttpHandler with its Web ReadableStream streamCollector and per-call
  // instantiation so S3 response/error deserialization works without Node stream.pipe().
  if (isCloudflareWorkerRuntime()) {
    const workersConfig = {
      region: config.region,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      forcePathStyle: true,
      maxAttempts: 3,
      requestChecksumCalculation: "WHEN_REQUIRED" as const,
      responseChecksumValidation: "WHEN_REQUIRED" as const,
      requestHandler: new FetchHttpHandler({ requestTimeout: WORKERS_S3_REQUEST_TIMEOUT_MS }),
      streamCollector,
    };
    return config.endpoint
      ? new S3Client({ ...workersConfig, endpoint: config.endpoint })
      : new S3Client(workersConfig);
  }

  const configKey = `${config.bucket}|${config.region}|${config.endpoint ?? "default"}|${config.accessKeyId}|${config.secretAccessKey}`;

  if (s3ClientInstance && cachedConfigKey === configKey) {
    return s3ClientInstance;
  }

  const baseConfig = {
    region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    forcePathStyle: true,
    maxAttempts: 5,
    retryMode: "adaptive" as const,
  };

  s3ClientInstance = config.endpoint
    ? new S3Client({ ...baseConfig, endpoint: config.endpoint })
    : new S3Client(baseConfig);
  cachedConfigKey = configKey;

  const initDetails = {
    bucket: config.bucket,
    endpoint: config.endpoint ?? "SDK default",
    region: config.region,
  } as const;

  if (!hasLoggedS3ClientInitialization) {
    envLogger.log("S3 client initialized", initDetails, { category: "S3Utils" });
    hasLoggedS3ClientInitialization = true;
  } else {
    envLogger.debug("S3 client already initialized", initDetails, { category: "S3Utils" });
  }

  if (isDebug) {
    debug(
      `[S3Utils] S3 client initialized (${config.endpoint ? "custom endpoint" : "sdk default endpoint"}).`,
    );
  }

  return s3ClientInstance;
}
