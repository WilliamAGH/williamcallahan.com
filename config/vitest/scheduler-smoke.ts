import { execFile } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { DATA_UPDATER_FLAGS } from "../../src/lib/constants/cli-flags";
import { bookmarkApiEnvSchema, schedulerSmokeModeSchema } from "../../src/types/schemas/env";

const checkout = resolvePath(import.meta.dirname, "../..");
const schedulerSmokeFile = resolvePath(checkout, "__tests__/smoke/update-data.smoke.test.ts");
const bookmarksApiSmokeFile = resolvePath(checkout, "__tests__/smoke/bookmarks-api.smoke.test.ts");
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

// The production updater reads the same bookmark settings, so NORMAL never takes them from
// the caller: the fixture's loopback list is the only source the child can authenticate to.
let schedulerSmokeSelection: { requestedMode: string } | undefined;

export function isolateSchedulerSmokeInputs(testPath: string | undefined): void {
  const requestedMode = process.env.S3_TEST_MODE ?? "DRY";
  delete process.env.S3_TEST_MODE;
  const isSchedulerSmoke = testPath === schedulerSmokeFile;
  const standaloneBookmarkRead = testPath === bookmarksApiSmokeFile && requestedMode === "DRY";
  for (const key of strippedKeys) {
    if (standaloneBookmarkRead && Object.hasOwn(bookmarkApiEnvSchema.shape, key)) continue;
    delete process.env[key];
  }
  schedulerSmokeSelection = isSchedulerSmoke ? { requestedMode } : undefined;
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
  return parsed.data;
}

const updater = "scheduler/data-updater.ts";
const testEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", VERBOSE: "true" };

function defaultRunFile(
  file: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    encoding: "utf8";
    timeout: number;
    killSignal: "SIGKILL";
    maxBuffer: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  // Not util.promisify(execFile): under Vitest the builtin loses its custom promisify hook,
  // so the promise resolves to the bare stdout string instead of { stdout, stderr }.
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

async function runChild(
  args: string[],
  env: NodeJS.ProcessEnv,
  redact: (text: string) => string,
  timeout = 45_000,
  runChildFile: typeof defaultRunFile = defaultRunFile,
) {
  let safeFailure: string;
  try {
    const { stdout, stderr } = await runChildFile(process.execPath, args, {
      cwd: checkout,
      env,
      encoding: "utf8",
      timeout,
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

export async function runDrySchedulerSmoke(options?: { runFile?: typeof defaultRunFile }) {
  return runChild(
    ["--import", "tsx", updater],
    { ...testEnv, DRY_RUN: "true" },
    (text) => text,
    undefined,
    options?.runFile,
  );
}

export async function runNormalSchedulerSmoke(
  testLimit: 1 | 2,
  options?: { runFile?: typeof defaultRunFile },
) {
  if (schedulerSmokeMode() !== "NORMAL")
    throw new Error("Select NORMAL for a scheduler write smoke.");
  const { schedulerSmokeBudgetExceeded, withSchedulerSmokeFixture } =
    await import("./scheduler-smoke-fixture");
  return withSchedulerSmokeFixture(checkout, async (fixture) => {
    const logosBefore = await fixture.listLogos();
    // The updater shares the fixture's budget so the case finishes before Vitest's timeout.
    // execFile treats a zero timeout as none, so an exhausted budget never starts the child.
    const timeout = Math.min(45_000, fixture.remainingMs());
    if (timeout <= 0) throw new Error(schedulerSmokeBudgetExceeded);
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
      timeout,
      options?.runFile,
    );
    const logosAfter = await fixture.listLogos();
    return {
      ...child,
      ...fixture.readBookmarks(),
      logosBefore,
      logosAfter,
      logoBytes: await Promise.all(logosAfter.map((key) => fixture.readLogo(key))),
    };
  });
}
