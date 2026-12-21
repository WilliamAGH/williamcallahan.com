import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PHASE_PRODUCTION_SERVER } from "next/constants";

const VALID_DEPLOYMENT_ID = /^[A-Za-z0-9_-]+$/;
const MIN_STATIC_GENERATION_CONCURRENCY = 1;
const MAX_STATIC_GENERATION_CONCURRENCY = 16;
const DEFAULT_MULTI_CORE_STATIC_CONCURRENCY = 2;

// Turbopack resolves modules and runs webpack loaders (Sentry's, @svgr) only inside its root, and pnpm's
// global virtual store sits outside the project, so the root is the closest directory holding both.
export function resolveTurbopackRoot(): string {
  const packageStoreDir = realpathSync("node_modules/next");
  let root = process.cwd();
  while (path.relative(root, packageStoreDir).startsWith("..")) root = path.dirname(root);
  return root;
}

export function requireUrlSafeReleaseId(value: string, source: string): string {
  if (!VALID_DEPLOYMENT_ID.test(value)) {
    throw new Error(
      `[next.config] ${source} may contain only letters, numbers, hyphens, and underscores.`,
    );
  }
  return value;
}

export function resolveProductionReleaseId(phase: string): string | null {
  if (process.env.NODE_ENV !== "production") return null;

  const deploymentId = process.env.NEXT_DEPLOYMENT_ID?.trim();
  if (deploymentId) return requireUrlSafeReleaseId(deploymentId, "NEXT_DEPLOYMENT_ID");

  let releaseIdError: unknown;
  if (phase === PHASE_PRODUCTION_SERVER) {
    // The Git-free image carries its build commit here. Never use .next/BUILD_ID,
    // which is Next's generated build identity rather than the source revision.
    try {
      const releaseFile = readFileSync(".next/RELEASE_ID", "utf8").trim();
      return requireUrlSafeReleaseId(releaseFile, "build-time .next/RELEASE_ID");
    } catch (error) {
      // A local production server may have Git but no built release artifact.
      // An unreadable or malformed artifact must not silently select another identity.
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") {
        throw error;
      }
      releaseIdError = error;
    }
  }

  let gitError: unknown;
  try {
    const gitHead = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const releaseId = requireUrlSafeReleaseId(gitHead, "local git HEAD");
    console.warn("[next.config] NEXT_DEPLOYMENT_ID is unset; using local git HEAD.");
    return releaseId;
  } catch (error) {
    gitError = error;
  }

  if (phase !== PHASE_PRODUCTION_SERVER) {
    throw new Error(
      "[next.config] Production builds require a URL-safe NEXT_DEPLOYMENT_ID or local git HEAD.",
      { cause: gitError },
    );
  }

  const gitMessage = gitError instanceof Error ? gitError.message : String(gitError);
  const releaseIdMessage =
    releaseIdError instanceof Error ? releaseIdError.message : String(releaseIdError);
  throw new Error(
    `[next.config] Production requires NEXT_DEPLOYMENT_ID, local git HEAD, or a build-time .next/RELEASE_ID. Git failed: ${gitMessage}. RELEASE_ID failed: ${releaseIdMessage}.`,
    { cause: releaseIdError },
  );
}

export function applyReleaseEnvironment(releaseId: string | null): void {
  if (releaseId) {
    // Next 16 reads this value for `?dpl=`; generateBuildId uses the same identity.
    process.env.NEXT_DEPLOYMENT_ID = releaseId;
    process.env.NEXT_PUBLIC_GIT_HASH = releaseId;
    process.env.SENTRY_RELEASE = releaseId;
  }
}

export function resolveStaticGenerationMaxConcurrency(): number {
  const raw = process.env.STATIC_GEN_CONCURRENCY;
  const parsed = raw ? Number(raw) : Number.NaN;
  if (
    Number.isFinite(parsed) &&
    parsed >= MIN_STATIC_GENERATION_CONCURRENCY &&
    parsed <= MAX_STATIC_GENERATION_CONCURRENCY
  ) {
    return parsed;
  }

  try {
    return os.cpus().length >= DEFAULT_MULTI_CORE_STATIC_CONCURRENCY
      ? DEFAULT_MULTI_CORE_STATIC_CONCURRENCY
      : MIN_STATIC_GENERATION_CONCURRENCY;
  } catch (error) {
    console.warn(
      "[next.config] Could not determine CPU count; using one static generation worker.",
      error,
    );
    return MIN_STATIC_GENERATION_CONCURRENCY;
  }
}
