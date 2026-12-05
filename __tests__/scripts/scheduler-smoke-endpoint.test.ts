import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  isolateSchedulerSmokeInputs,
  runNormalSchedulerSmoke,
  schedulerSmokeMode,
} from "../../config/vitest/scheduler-smoke";
import { withSchedulerSmokeFixture } from "../../config/vitest/scheduler-smoke-fixture";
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

it("never hands inherited bookmark settings to the NORMAL fixture or child", async () => {
  const inherited = {
    BOOKMARKS_API_URL: "https://bookmarks.example.test/api/v1",
    BOOKMARKS_LIST_ID: "inherited-list",
    BOOKMARK_BEARER_TOKEN: "inherited-bookmark-token",
  };
  for (const [key, setting] of Object.entries(inherited)) vi.stubEnv(key, setting);
  const handedToFixture = vi.fn<(...args: unknown[]) => never>(() => {
    throw new Error("stop before Docker");
  });
  vi.resetModules();
  vi.doMock("../../config/vitest/scheduler-smoke-fixture", () => ({
    withSchedulerSmokeFixture: handedToFixture,
  }));
  try {
    const launcher = await import("../../config/vitest/scheduler-smoke");
    vi.stubEnv("S3_TEST_MODE", "NORMAL");
    launcher.isolateSchedulerSmokeInputs(schedulerSmokePath);
    await expect(launcher.runNormalSchedulerSmoke(1)).rejects.toThrow("stop before Docker");
  } finally {
    vi.doUnmock("../../config/vitest/scheduler-smoke-fixture");
  }

  const handoff = JSON.stringify(handedToFixture.mock.calls);
  for (const setting of Object.values(inherited)) expect(handoff).not.toContain(setting);
});

it("refuses to launch the updater when a storage fixture prerequisite is unavailable", async () => {
  vi.stubEnv("PATH", "/dev/null");
  selectMode("NORMAL");
  await expect(runNormalSchedulerSmoke(1)).rejects.toThrow(
    "Disposable scheduler smoke expired fixture cleanup listing failed",
  );
});

it("removes expired and its own containers although the Docker CLI writes notices", async () => {
  const bin = mkdtempSync(join(tmpdir(), "scheduler-smoke-docker-"));
  const [expired, live, own] = ["a", "b", "c"].map((digit) => digit.repeat(64));
  // Stands in for a Docker CLI that prints a notice on every call, as the podman shim does.
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
shift 4
echo "notice: emulated Docker CLI" >&2
case "$1 $*" in
  "ps "*scheduler-smoke.run=*) printf '%s 99999999999\\n' ${own} ;;
  "ps "*scheduler-smoke.expires-at*) printf '%s 1\\n%s 99999999999\\n' ${expired} ${live} ;;
  "rm "*) shift 3; printf '%s\\n' "$@" >>"${bin}/removed" ;;
  "create "*) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
  try {
    await expect(
      withSchedulerSmokeFixture(resolve(import.meta.dirname, "../.."), async () => "unreached"),
    ).rejects.toThrow("container creation failed");
    expect(readFileSync(join(bin, "removed"), "utf8").split("\n").filter(Boolean)).toEqual([
      expired,
      own,
    ]);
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
