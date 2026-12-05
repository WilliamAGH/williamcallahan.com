import { resolve } from "node:path";
import { z } from "zod/v4";
import { DATA_UPDATER_FLAGS } from "../../src/lib/constants/cli-flags";
import {
  bookmarkApiEnvSchema,
  envSchema,
  schedulerSmokeModeSchema,
} from "../../src/types/schemas/env";
import { s3EndpointSchema } from "../../src/types/schemas/s3-config";

const schedulerSmokeFile = resolve(
  import.meta.dirname,
  "../../__tests__/smoke/update-data.smoke.test.ts",
);
const bookmarksApiSmokeFile = resolve(
  import.meta.dirname,
  "../../__tests__/smoke/bookmarks-api.smoke.test.ts",
);
type SchedulerSmokeMode = z.infer<typeof schedulerSmokeModeSchema>;

const liveSchedulerEnv = envSchema
  .pick({
    S3_BUCKET: true,
    S3_ACCESS_KEY_ID: true,
    S3_SECRET_ACCESS_KEY: true,
    S3_REGION: true,
    NEXT_PUBLIC_S3_CDN_URL: true,
  })
  .extend({
    S3_SERVER_URL: s3EndpointSchema.nonoptional(),
    DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
    DEPLOYMENT_ENV: z
      .string()
      .refine((name) => ["production", "prod"].includes(name.trim().toLowerCase())),
    AUDIOBOOKSHELF_URL: z.url({ protocol: /^https?$/ }),
    AUDIOBOOKSHELF_API_KEY: z.string().min(1),
    AUDIOBOOKSHELF_LIBRARY_ID: z.string().min(1),
    GITHUB_REPO_OWNER: z.string().optional(),
    ...bookmarkApiEnvSchema.shape,
  });
const githubTokenKeys = [
  "GITHUB_ACCESS_TOKEN_COMMIT_GRAPH",
  "GITHUB_API_TOKEN",
  "GITHUB_TOKEN",
] as const;
const liveSchedulerKeys = [...Object.keys(liveSchedulerEnv.shape), ...githubTokenKeys];

let schedulerSmokeInputs:
  | { mode: SchedulerSmokeMode | undefined; injectedEnv: Partial<NodeJS.ProcessEnv> }
  | undefined;

export function isolateSchedulerSmokeInputs(testPath: string | undefined): void {
  const isSchedulerSmoke = testPath === schedulerSmokeFile;
  const { data: mode } = schedulerSmokeModeSchema.safeParse(process.env.S3_TEST_MODE || "DRY");
  delete process.env.S3_TEST_MODE;
  const wantsLiveInputs = isSchedulerSmoke && mode !== undefined && mode !== "DRY";
  const isStandaloneBookmarksSmoke = testPath === bookmarksApiSmokeFile && mode === "DRY";
  const injectedEnv: Partial<NodeJS.ProcessEnv> = {};
  for (const key of liveSchedulerKeys) {
    if (isStandaloneBookmarksSmoke && Object.hasOwn(bookmarkApiEnvSchema.shape, key)) continue;
    if (wantsLiveInputs) {
      const injected = process.env[key];
      if (injected?.trim()) injectedEnv[key] = injected;
    }
    delete process.env[key];
  }
  schedulerSmokeInputs = isSchedulerSmoke ? { mode, injectedEnv } : undefined;
}

export function schedulerSmokeCommand(): {
  mode: SchedulerSmokeMode;
  args: string[];
  env: NodeJS.ProcessEnv;
  timeout: number;
} {
  if (!schedulerSmokeInputs) {
    throw new Error("Scheduler smoke must run with the website Vitest setup.");
  }
  const { mode, injectedEnv } = schedulerSmokeInputs;
  if (mode === undefined) throw new Error("S3_TEST_MODE must be DRY, NORMAL, or FULL.");
  const args = ["--import", "tsx", "scheduler/data-updater.ts"];
  const testEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", VERBOSE: "true" };
  if (mode === "DRY") {
    return { mode, args, env: { ...testEnv, DRY_RUN: "true" }, timeout: 30_000 };
  }

  const validated = liveSchedulerEnv.safeParse(injectedEnv);
  if (!validated.success) {
    const invalidKeys = [...new Set(validated.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(
      `${mode} scheduler smoke requires valid injected settings: ${invalidKeys.join(", ")}.`,
    );
  }
  const githubTokenKey = githubTokenKeys.find((key) => injectedEnv[key] !== undefined);
  if (!githubTokenKey) {
    throw new Error(
      `${mode} scheduler smoke requires an injected GitHub token (${githubTokenKeys.join(", ")}).`,
    );
  }

  const env = {
    ...testEnv,
    ...validated.data,
    S3_TEST_MODE: mode,
    [githubTokenKey]: injectedEnv[githubTokenKey],
  };
  if (mode === "NORMAL") {
    // Bookmarks read the environment limit; the updater passes its CLI limit to other operations.
    args.push(`${DATA_UPDATER_FLAGS.TEST_LIMIT_PREFIX}1`);
    return { mode, args, env: { ...env, S3_TEST_LIMIT: "1" }, timeout: 30_000 };
  }
  return { mode, args, env, timeout: 180_000 };
}
