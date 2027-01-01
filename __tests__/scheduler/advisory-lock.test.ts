import { describe, expect, it, vi } from "vitest";
import type { AdvisoryLockClient } from "@/types/scripts";
import {
  computeSchedulerJobLockId,
  withSchedulerAdvisoryLock,
} from "../../scheduler/lib/advisory-lock";

interface MockSqlHarness {
  client: AdvisoryLockClient;
  queries: string[];
  endSpy: ReturnType<typeof vi.fn<AdvisoryLockClient["end"]>>;
}

function createMockSql(acquired: boolean, failLock = false): MockSqlHarness {
  const queries: string[] = [];
  const endSpy = vi.fn<AdvisoryLockClient["end"]>(async () => {});
  const sqlFn = vi.fn<(...args: Parameters<AdvisoryLockClient>) => ReturnType<AdvisoryLockClient>>(
    async (strings, ...values) => {
      const rendered = strings.reduce(
        (acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ""),
        "",
      );
      queries.push(rendered.trim());
      if (rendered.includes("pg_try_advisory_lock")) {
        if (failLock) {
          throw new Error("db unreachable");
        }
        return [{ acquired }];
      }
      return [{ pg_advisory_unlock: true }];
    },
  );
  const client = Object.assign(sqlFn, { end: endSpy });
  return { client, queries, endSpy };
}

describe("scheduler advisory lock", () => {
  it("computes stable signed 32-bit job lock IDs", () => {
    const bookmarksA = computeSchedulerJobLockId("Bookmarks");
    const bookmarksB = computeSchedulerJobLockId("Bookmarks");
    const books = computeSchedulerJobLockId("Books");
    expect(bookmarksA).toBe(bookmarksB);
    expect(bookmarksA).not.toBe(books);
    expect(bookmarksA | 0).toBe(bookmarksA);
  });

  it("runs directly when DATABASE_URL is unset", async () => {
    const task = vi.fn<() => Promise<string>>(async () => "ok");
    const result = await withSchedulerAdvisoryLock("Bookmarks", task, { databaseUrl: "" });
    expect(result).toEqual({ ran: true, locked: false, value: "ok" });
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("acquires lock, runs task, unlocks, and closes client", async () => {
    const harness = createMockSql(true);
    const task = vi.fn<() => Promise<number>>(async () => 42);
    const result = await withSchedulerAdvisoryLock("Bookmarks", task, {
      databaseUrl: "postgres://example/db",
      createClient: () => harness.client,
    });
    expect(result).toEqual({ ran: true, locked: true, value: 42 });
    expect(task).toHaveBeenCalledTimes(1);
    expect(harness.queries[0]).toContain("pg_try_advisory_lock");
    expect(harness.queries[1]).toContain("pg_advisory_unlock");
    expect(harness.endSpy).toHaveBeenCalledWith({ timeout: 5 });
  });

  it("skips task and closes client when lock is held elsewhere", async () => {
    const harness = createMockSql(false);
    const task = vi.fn<() => Promise<void>>(async () => {});
    const result = await withSchedulerAdvisoryLock("Books", task, {
      databaseUrl: "postgres://example/db",
      createClient: () => harness.client,
    });
    expect(result).toEqual({ ran: false, locked: false });
    expect(task).not.toHaveBeenCalled();
    expect(harness.queries).toHaveLength(1);
    expect(harness.endSpy).toHaveBeenCalledWith({ timeout: 5 });
  });

  it("unlocks and closes client even when task throws", async () => {
    const harness = createMockSql(true);
    const task = vi.fn<() => Promise<void>>(async () => {
      throw new Error("boom");
    });
    await expect(
      withSchedulerAdvisoryLock("GitHub", task, {
        databaseUrl: "postgres://example/db",
        createClient: () => harness.client,
      }),
    ).rejects.toThrow("boom");
    expect(harness.queries[1]).toContain("pg_advisory_unlock");
    expect(harness.endSpy).toHaveBeenCalledWith({ timeout: 5 });
  });

  it("fails open and closes client when lock query fails", async () => {
    const harness = createMockSql(false, true);
    const task = vi.fn<() => Promise<string>>(async () => "fallback");
    const result = await withSchedulerAdvisoryLock("Logos", task, {
      databaseUrl: "postgres://example/db",
      createClient: () => harness.client,
    });
    expect(result).toEqual({ ran: true, locked: false, value: "fallback" });
    expect(task).toHaveBeenCalledTimes(1);
    expect(harness.endSpy).toHaveBeenCalledWith({ timeout: 5 });
  });
});
