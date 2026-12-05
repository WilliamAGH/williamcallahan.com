import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  isolateSchedulerSmokeInputs,
  schedulerSmokeCommand,
} from "../../config/vitest/scheduler-smoke";

const schedulerSmokePath = resolve(import.meta.dirname, "../smoke/update-data.smoke.test.ts");
const injected = {
  DATABASE_URL: "postgresql://fixture:fixture@db.example.test/smoke",
  DEPLOYMENT_ENV: "production",
  S3_BUCKET: "fixture-bucket",
  S3_ACCESS_KEY_ID: "fixture-access-key",
  S3_SECRET_ACCESS_KEY: "fixture-secret-key",
  S3_REGION: "fixture-region",
  NEXT_PUBLIC_S3_CDN_URL: "https://cdn.example.test",
  AUDIOBOOKSHELF_URL: "https://books.example.test",
  AUDIOBOOKSHELF_API_KEY: "fixture-books-token",
  AUDIOBOOKSHELF_LIBRARY_ID: "fixture-books-list",
  GITHUB_API_TOKEN: "fixture-github-token",
  BOOKMARKS_API_URL: "https://bookmarks.example.test",
  BOOKMARKS_LIST_ID: "fixture-bookmark-list",
  BOOKMARK_BEARER_TOKEN: "fixture-bookmarks-token",
};

afterEach(() => vi.unstubAllEnvs());

it.each(["NORMAL", "FULL"])("requires an explicitly injected S3 endpoint in %s", (mode) => {
  const command = (endpoint: string | undefined) => {
    Object.entries(injected).forEach(([key, value]) => vi.stubEnv(key, value));
    vi.stubEnv("S3_TEST_MODE", mode);
    vi.stubEnv("S3_SERVER_URL", endpoint);
    isolateSchedulerSmokeInputs(schedulerSmokePath);
    return schedulerSmokeCommand();
  };

  expect(() => command(undefined)).toThrow(/S3_SERVER_URL/);
  expect(() => command("  ")).toThrow(/S3_SERVER_URL/);
  expect(command("https://s3.example.test/").env.S3_SERVER_URL).toBe("https://s3.example.test");
});
