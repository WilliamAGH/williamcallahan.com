import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  postgres: vi.fn<(url: string, options: { connection: Record<string, unknown> }) => object>(
    () => ({}),
  ),
}));

vi.mock("postgres", () => ({ default: mocks.postgres }));
vi.mock("drizzle-orm/postgres-js", () => ({ drizzle: vi.fn<() => object>(() => ({})) }));
vi.mock("@/lib/server/shutdown-cleanup", () => ({
  registerShutdownCleanup: vi.fn<() => void>(),
}));

describe("db connection session settings", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.postgres.mockClear();
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@localhost:5432/db");
    delete (globalThis as { drizzleClientSingleton?: unknown }).drizzleClientSingleton;
  });

  it("mutes NOTICE-level server messages so ts_parse 'word is too long' notices stay out of logs", async () => {
    await import("@/lib/db/connection");

    expect(mocks.postgres).toHaveBeenCalledTimes(1);
    const options = mocks.postgres.mock.calls[0]?.[1];
    if (!options) throw new Error("postgres client was created without options");
    expect(options.connection.client_min_messages).toBe("warning");
    expect(options.connection.application_name).toMatch(/^williamcallahan\.com:/);
  });
});
