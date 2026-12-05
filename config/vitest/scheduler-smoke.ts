import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { z } from "zod/v4";
import { DATA_UPDATER_FLAGS } from "../../src/lib/constants/cli-flags";
import { bookmarkApiEnvSchema, schedulerSmokeModeSchema } from "../../src/types/schemas/env";

const checkout = resolve(import.meta.dirname, "../..");
const schedulerSmokeFile = resolve(checkout, "__tests__/smoke/update-data.smoke.test.ts");
const bookmarksApiSmokeFile = resolve(checkout, "__tests__/smoke/bookmarks-api.smoke.test.ts");
const strippedKeys = [
  ...Object.keys(bookmarkApiEnvSchema.shape),
  "DATABASE_URL",
  "DEPLOYMENT_ENV",
  "S3_BUCKET",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "S3_REGION",
  "S3_SERVER_URL",
  "NEXT_PUBLIC_S3_CDN_URL",
  "AUDIOBOOKSHELF_URL",
  "AUDIOBOOKSHELF_API_KEY",
  "AUDIOBOOKSHELF_LIBRARY_ID",
  "GITHUB_REPO_OWNER",
  "GITHUB_ACCESS_TOKEN_COMMIT_GRAPH",
  "GITHUB_API_TOKEN",
  "GITHUB_TOKEN",
];

type BookmarkSource = z.infer<typeof bookmarkApiEnvSchema>;
let schedulerSmokeSelection:
  | { requestedMode: string; bookmarkSource?: BookmarkSource; invalidBookmarkSource: boolean }
  | undefined;

export function isolateSchedulerSmokeInputs(testPath: string | undefined): void {
  const requestedMode = process.env.S3_TEST_MODE ?? "DRY";
  delete process.env.S3_TEST_MODE;
  const isSchedulerSmoke = testPath === schedulerSmokeFile;
  const standaloneBookmarkRead = testPath === bookmarksApiSmokeFile && requestedMode === "DRY";
  const hasExternalBookmarkSource =
    isSchedulerSmoke &&
    requestedMode === "NORMAL" &&
    Object.keys(bookmarkApiEnvSchema.shape).some((key) => process.env[key] !== undefined);
  const externalBookmarkSource = hasExternalBookmarkSource
    ? bookmarkApiEnvSchema.safeParse(process.env)
    : undefined;
  const validatedSource =
    externalBookmarkSource?.success &&
    new URL(externalBookmarkSource.data.BOOKMARKS_API_URL).protocol === "https:"
      ? externalBookmarkSource.data
      : undefined;
  for (const key of strippedKeys) {
    if (standaloneBookmarkRead && Object.hasOwn(bookmarkApiEnvSchema.shape, key)) continue;
    delete process.env[key];
  }
  schedulerSmokeSelection = isSchedulerSmoke
    ? {
        requestedMode,
        ...(validatedSource ? { bookmarkSource: validatedSource } : {}),
        invalidBookmarkSource: hasExternalBookmarkSource && !validatedSource,
      }
    : undefined;
}

export function schedulerSmokeMode() {
  if (!schedulerSmokeSelection) {
    throw new Error("Scheduler smoke must run with the website Vitest setup.");
  }
  const { requestedMode } = schedulerSmokeSelection;
  const parsed = schedulerSmokeModeSchema.safeParse(requestedMode);
  if (!parsed.success) {
    if (requestedMode === "FULL") {
      throw new Error(
        "FULL is no longer a scheduler smoke mode; use the operational updater for a full refresh.",
      );
    }
    throw new Error("S3_TEST_MODE must be DRY or NORMAL.");
  }
  if (schedulerSmokeSelection.invalidBookmarkSource) {
    throw new Error(
      "A real scheduler smoke source requires an HTTPS bookmark URL, list ID, and bearer token.",
    );
  }
  return parsed.data;
}

const runFile = promisify(execFile);
const updater = "scheduler/data-updater.ts";
const testEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", VERBOSE: "true" };

async function runChild(args: string[], env: NodeJS.ProcessEnv, redact: (text: string) => string) {
  let safeFailure: string;
  try {
    const { stdout, stderr } = await runFile(process.execPath, args, {
      cwd: checkout,
      env,
      encoding: "utf8",
      timeout: 45_000,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout: redact(stdout), stderr: redact(stderr) };
  } catch (error) {
    // execFile's error carries complete stdout and stderr. Do not attach it as a cause.
    const stdout = error && typeof error === "object" && "stdout" in error ? error.stdout : "";
    const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : "";
    const status = error && typeof error === "object" && "code" in error ? error.code : undefined;
    const summary = [stdout, stderr].filter((part): part is string => typeof part === "string");
    safeFailure = `Scheduler child did not exit successfully (${typeof status === "number" ? status : "no exit code"}).\n${redact(summary.join("\n"))}`;
  }
  throw new Error(safeFailure);
}

export async function runDrySchedulerSmoke() {
  return runChild(["--import", "tsx", updater], { ...testEnv, DRY_RUN: "true" }, (text) => text);
}

export async function runNormalSchedulerSmoke(testLimit: 1 | 2) {
  if (schedulerSmokeMode() !== "NORMAL")
    throw new Error("Select NORMAL for a scheduler write smoke.");
  const { withSchedulerSmokeFixture } = await import("./scheduler-smoke-fixture");
  const externalSource = schedulerSmokeSelection?.bookmarkSource;
  return withSchedulerSmokeFixture(checkout, externalSource, async (fixture) => {
    const logosBefore = await fixture.listLogos();
    const child = await runChild(
      [
        "--import",
        "tsx",
        "--import",
        "./config/vitest/scheduler-smoke-upstreams.ts",
        updater,
        DATA_UPDATER_FLAGS.BOOKMARKS,
        DATA_UPDATER_FLAGS.LOGOS,
        `${DATA_UPDATER_FLAGS.TEST_LIMIT_PREFIX}${testLimit}`,
      ],
      { ...testEnv, ...fixture.env, S3_TEST_MODE: "NORMAL", S3_TEST_LIMIT: String(testLimit) },
      fixture.redact,
    );
    const logosAfter = await fixture.listLogos();
    return {
      ...child,
      ...fixture.readBookmarks(),
      usesExternalBookmarks: externalSource !== undefined,
      logosBefore,
      logosAfter,
      logoBytes: await Promise.all(logosAfter.map((key) => fixture.readLogo(key))),
    };
  });
}
