import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  isolateSchedulerSmokeInputs,
  runDrySchedulerSmoke,
  runNormalSchedulerSmoke,
  schedulerSmokeMode,
} from "../../config/vitest/scheduler-smoke";
import {
  schedulerSmokeBudgetExceeded,
  withSchedulerSmokeFixture,
} from "../../config/vitest/scheduler-smoke-fixture";
import { isS3ReadOnly } from "@/lib/utils/s3-read-only";

const schedulerSmokePath = resolve(import.meta.dirname, "../smoke/update-data.smoke.test.ts");
const bookmarksSmokePath = resolve(import.meta.dirname, "../smoke/bookmarks-api.smoke.test.ts");

function selectMode(mode: string | undefined, file = schedulerSmokePath) {
  vi.stubEnv("S3_TEST_MODE", mode);
  isolateSchedulerSmokeInputs(file);
}

afterEach(() => vi.unstubAllEnvs());

it("discards inherited write targets and upstream credentials even in NORMAL", () => {
  const inherited = {
    DATABASE_URL: "postgresql://db.example.test/shared",
    S3_SERVER_URL: "https://storage.example.test",
    S3_BUCKET: "shared-bucket",
    S3_ACCESS_KEY_ID: "parent-access-key",
    S3_SECRET_ACCESS_KEY: "parent-secret-key",
    BOOKMARKS_API_URL: "https://bookmarks.example.test/api/v1",
    BOOKMARKS_LIST_ID: "parent-list",
    BOOKMARK_BEARER_TOKEN: "parent-bookmark-token",
    GITHUB_TOKEN: "parent-github-token",
    AUDIOBOOKSHELF_API_KEY: "parent-audiobook-token",
  };
  for (const [key, setting] of Object.entries(inherited)) vi.stubEnv(key, setting);
  selectMode("NORMAL");

  expect(schedulerSmokeMode()).toBe("NORMAL");
  for (const key of Object.keys(inherited)) expect(process.env[key]).toBeUndefined();
});

type SmokeFixture = Parameters<Parameters<typeof withSchedulerSmokeFixture>[1]>[0];
const fixtureToken = "fixture-loopback-token";

/**
 * Runs the NORMAL launcher's own callback on a stub fixture. The launcher starts its child with
 * process.execPath, so a stand-in executable records the exact environment the real child would get.
 */
async function launchOnStubFixture(
  remainingMs: number,
  runFile?: NonNullable<Parameters<typeof runDrySchedulerSmoke>[0]>["runFile"],
) {
  const handedToFixture: unknown[] = [];
  const recorder = runFile ? undefined : mkdtempSync(join(tmpdir(), "scheduler-smoke-child-"));
  const childEnvFile = recorder ? join(recorder, "env") : undefined;
  if (recorder && childEnvFile) {
    writeFileSync(join(recorder, "node"), `#!/bin/sh\nenv -0 >"${childEnvFile}"\nexit 3\n`, {
      mode: 0o755,
    });
  }
  const stub: SmokeFixture = {
    env: {
      DATABASE_URL: "postgresql://127.0.0.1:5432/scheduler_smoke",
      S3_SERVER_URL: "http://127.0.0.1:3900",
      S3_BUCKET: "scheduler-smoke",
      BOOKMARKS_API_URL: "http://127.0.0.1:4000/api/v1",
      BOOKMARKS_LIST_ID: "scheduler-smoke",
      BOOKMARK_BEARER_TOKEN: fixtureToken,
    },
    redact: (text) => text.replaceAll(fixtureToken, "[redacted]"),
    remainingMs: () => remainingMs,
    listLogos: async () => [],
    readLogo: async () => Buffer.alloc(0),
    readBookmarks: () => ({ bookmarks: [], tagLinks: [], tagIndex: [] }),
  };
  vi.resetModules();
  vi.doMock("../../config/vitest/scheduler-smoke-fixture", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../config/vitest/scheduler-smoke-fixture")>()),
    // Every argument is recorded, so any value the launcher hands the fixture is checked.
    withSchedulerSmokeFixture: async (...args: Parameters<typeof withSchedulerSmokeFixture>) => {
      handedToFixture.push(args);
      return args[1](stub);
    },
  }));
  const { execPath } = process;
  try {
    const launcher = await import("../../config/vitest/scheduler-smoke");
    vi.stubEnv("S3_TEST_MODE", "NORMAL");
    launcher.isolateSchedulerSmokeInputs(schedulerSmokePath);
    if (recorder) {
      process.execPath = join(recorder, "node");
    }
    const failure = await launcher
      .runNormalSchedulerSmoke(1, runFile ? { runFile } : undefined)
      .then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    const childEnv =
      childEnvFile && existsSync(childEnvFile)
        ? Object.fromEntries(
            readFileSync(childEnvFile, "utf8")
              .split("\0")
              .filter(Boolean)
              .map((entry) => [
                entry.slice(0, entry.indexOf("=")),
                entry.slice(entry.indexOf("=") + 1),
              ]),
          )
        : undefined;
    return { failure, handedToFixture, childEnv };
  } finally {
    process.execPath = execPath;
    vi.doUnmock("../../config/vitest/scheduler-smoke-fixture");
    if (recorder) {
      rmSync(recorder, { recursive: true, force: true });
    }
  }
}

it("never hands inherited settings to the NORMAL fixture or the updater child", async () => {
  const inherited = {
    BOOKMARKS_API_URL: "https://bookmarks.example.test/api/v1",
    BOOKMARKS_LIST_ID: "inherited-list",
    BOOKMARK_BEARER_TOKEN: "inherited-bookmark-token",
    DATABASE_URL: "postgresql://db.example.test/shared",
    S3_SERVER_URL: "https://storage.example.test",
    S3_SECRET_ACCESS_KEY: "inherited-secret-key",
    GITHUB_TOKEN: "inherited-github-token",
  };
  for (const [key, setting] of Object.entries(inherited)) vi.stubEnv(key, setting);

  const { failure, handedToFixture, childEnv } = await launchOnStubFixture(45_000);

  expect(failure).toContain("Scheduler child did not exit successfully (3)");
  expect(childEnv?.BOOKMARK_BEARER_TOKEN).toBe(fixtureToken);
  const handoff = JSON.stringify(handedToFixture);
  for (const setting of Object.values(inherited)) {
    expect(handoff).not.toContain(setting);
    expect(Object.values(childEnv ?? {})).not.toContain(setting);
  }
});

it("never starts the updater once the fixture budget is spent", async () => {
  const { failure, childEnv } = await launchOnStubFixture(0);
  expect(failure).toBe(schedulerSmokeBudgetExceeded);
  expect(childEnv).toBeUndefined();
});

it("refuses to launch the updater when a storage fixture prerequisite is unavailable", async () => {
  vi.stubEnv("PATH", "/dev/null");
  selectMode("NORMAL");
  await expect(runNormalSchedulerSmoke(1)).rejects.toThrow(
    "Disposable scheduler smoke expired fixture cleanup listing failed",
  );
});

it("labels its containers and removes only expired and its own, despite CLI notices", async () => {
  const bin = mkdtempSync(join(tmpdir(), "scheduler-smoke-docker-"));
  const [expired, live, own, blank, malformed] = ["a", "b", "c", "d", "e"].map((digit) =>
    digit.repeat(64),
  );
  const startedAt = Math.floor(Date.now() / 1000);
  // Stands in for a Docker CLI that prints a notice on every call, as the podman shim does.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
shift 4
echo "notice: emulated Docker CLI" >&2
case "$1 $*" in
  "ps "*scheduler-smoke.run=*) printf '%s 99999999999\\n' ${own} ;;
  "ps "*scheduler-smoke.expires-at*) printf '%s 1\\n%s 99999999999\\n%s \\n%s 1x\\n' ${expired} ${live} ${blank} ${malformed} ;;
  "rm "*) shift 3; printf '%s\\n' "$@" >>"${bin}/removed" ;;
  "create "*) printf '%s\\n' "$@" >>"${bin}/created"; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`);
  try {
    await expect(
      withSchedulerSmokeFixture(resolve(import.meta.dirname, "../.."), async () => "unreached"),
    ).rejects.toThrow("container creation failed");
    expect(readFileSync(join(bin, "removed"), "utf8").split("\n").filter(Boolean)).toEqual([
      expired,
      own,
    ]);
    // Without both labels on every container it creates, an interrupted run's containers leak.
    const created = readFileSync(join(bin, "created"), "utf8").split("\n");
    expect(created).toContainEqual(
      expect.stringMatching(/^williamcallahan\.scheduler-smoke\.run=scheduler-smoke-[a-f0-9]{16}$/),
    );
    const expiry = Number(
      created
        .find((argument) => argument.startsWith("williamcallahan.scheduler-smoke.expires-at="))
        ?.split("=")[1],
    );
    expect(expiry).toBeGreaterThan(startedAt);
    expect(expiry).toBeLessThanOrEqual(Math.ceil(Date.now() / 1000) + 270);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

it("rejects FULL instead of running a different smoke mode", () => {
  selectMode("FULL");
  expect(schedulerSmokeMode).toThrow("FULL is no longer a scheduler smoke mode");
});

it.each(["", "LIVE"])("rejects an invalid selector (%j)", (mode) => {
  selectMode(mode);
  expect(schedulerSmokeMode).toThrow("S3_TEST_MODE must be DRY or NORMAL.");
});

it("keeps the standalone read-only bookmark smoke available", () => {
  vi.stubEnv("BOOKMARK_BEARER_TOKEN", "dedicated-list-token");
  selectMode(undefined, bookmarksSmokePath);
  expect(process.env.BOOKMARK_BEARER_TOKEN).toBe("dedicated-list-token");
  expect(schedulerSmokeMode).toThrow("Scheduler smoke must run with the website Vitest setup.");
});

it.each([
  { mode: "NORMAL", updater: "true", readOnly: false },
  { mode: "NORMAL", updater: undefined, readOnly: true },
  { mode: "DRY", updater: "true", readOnly: true },
  { mode: "FULL", updater: "true", readOnly: true },
  { mode: "LIVE", updater: "true", readOnly: true },
])(
  "sets S3 read-only to $readOnly for mode $mode and updater $updater",
  ({ mode, updater, readOnly }) => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("S3_READ_ONLY", undefined);
    vi.stubEnv("S3_TEST_MODE", mode);
    vi.stubEnv("IS_DATA_UPDATER", updater);
    expect(isS3ReadOnly()).toBe(readOnly);
  },
);

it("uses an injected child runner directly from the static import without vi.doMock", async () => {
  const captured: Array<{
    file: string;
    args: string[];
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      encoding: "utf8";
      timeout: number;
      killSignal: "SIGKILL";
      maxBuffer: number;
    };
  }> = [];
  const dryResult = await runDrySchedulerSmoke({
    runFile: async (file, args, options) => {
      captured.push({ file, args, options });
      return { stdout: "dry-ok", stderr: "" };
    },
  });

  expect(dryResult).toEqual({ stdout: "dry-ok", stderr: "" });
  expect(captured).toHaveLength(1);
  expect(captured[0]?.file).toBe(process.execPath);
  expect(captured[0]?.args).toEqual(["--import", "tsx", "scheduler/data-updater.ts"]);
  expect(captured[0]?.options.env).toEqual({
    NODE_ENV: "test",
    VERBOSE: "true",
    DRY_RUN: "true",
  });
  expect(captured[0]?.options.timeout).toBe(45_000);
  expect(captured[0]?.options.killSignal).toBe("SIGKILL");

  await expect(
    runDrySchedulerSmoke({
      runFile: async () => {
        const failure = Object.assign(new Error("spawn failed"), {
          code: 7,
          stdout: "out-line",
          stderr: "err-line",
        });
        throw failure;
      },
    }),
  ).rejects.toThrow("Scheduler child did not exit successfully (7).\nout-line\nerr-line");
});

it("redacts fixture secrets and clamps child timeout when an injected NORMAL runner fails", async () => {
  const observed: Array<{ timeout: number; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const { failure } = await launchOnStubFixture(12_345, async (_file, args, options) => {
    observed.push({ timeout: options.timeout, args, env: options.env });
    throw Object.assign(new Error("child failed"), {
      code: 2,
      stdout: "out",
      stderr: `leaked ${fixtureToken}`,
    });
  });

  expect(failure).toBe("Scheduler child did not exit successfully (2).\nout\nleaked [redacted]");
  expect(observed).toHaveLength(1);
  expect(observed[0]?.timeout).toBe(12_345);
  expect(observed[0]?.args).toContain("--testLimit=1");
  expect(observed[0]?.env.S3_TEST_MODE).toBe("NORMAL");
});
