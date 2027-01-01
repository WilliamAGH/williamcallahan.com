import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  postgres: vi.fn<
    (
      url: string,
      options: {
        ssl?: string;
        fetch_types?: boolean;
        prepare?: boolean;
        connection: Record<string, unknown>;
      },
    ) => { url: string }
  >((url) => ({ url })),
  drizzle: vi.fn<(client: { url: string }) => { select: () => string }>((client) => ({
    select: () => client.url,
  })),
  getCloudflareContext: vi.fn<
    () => {
      env: { HYPERDRIVE?: { connectionString: string } };
      ctx: object;
    }
  >(),
}));

vi.mock("postgres", () => ({ default: mocks.postgres }));
vi.mock("drizzle-orm/postgres-js", () => ({ drizzle: mocks.drizzle }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: mocks.getCloudflareContext,
}));
vi.mock("@/lib/server/shutdown-cleanup", () => ({
  registerShutdownCleanup: vi.fn<() => void>(),
}));

describe("db connection session settings", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.postgres.mockClear();
    mocks.drizzle.mockClear();
    mocks.getCloudflareContext.mockReset();
    mocks.getCloudflareContext.mockImplementation(() => {
      throw new Error("No Cloudflare context in plain Node.js");
    });
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@localhost:5432/db");
    delete (globalThis as { drizzleClientSingleton?: unknown }).drizzleClientSingleton;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("mutes NOTICE-level server messages so ts_parse 'word is too long' notices stay out of logs", async () => {
    await import("@/lib/db/connection");

    expect(mocks.postgres).toHaveBeenCalledTimes(1);
    const options = mocks.postgres.mock.calls[0]?.[1];
    if (!options) throw new Error("postgres client was created without options");
    expect(options.ssl).toBe("require");
    expect(options.connection.client_min_messages).toBe("warning");
    expect(options.connection.application_name).toMatch(/^williamcallahan\.com:/);
  });

  it("binds env.HYPERDRIVE.connectionString per request on Cloudflare Workers without requiring DATABASE_URL", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("CLOUDFLARE_WORKER", "1");

    const requestCtxOne = {};
    const requestCtxTwo = {};
    mocks.getCloudflareContext.mockReturnValue({
      env: { HYPERDRIVE: { connectionString: "postgres://hd@hyperdrive-1:5432/db" } },
      ctx: requestCtxOne,
    });

    const { db } = await import("@/lib/db/connection");
    expect(mocks.postgres).not.toHaveBeenCalled();

    // First request reuses its per-request client across multiple calls
    expect(db.select()).toBe("postgres://hd@hyperdrive-1:5432/db");
    expect(db.select()).toBe("postgres://hd@hyperdrive-1:5432/db");
    expect(mocks.postgres).toHaveBeenCalledTimes(1);
    const textArray: unknown = expect.objectContaining({ from: [1009, 1015, 2951] });
    const types: unknown = expect.objectContaining({ textArray });
    expect(mocks.postgres.mock.calls[0]?.[1]).toMatchObject({
      fetch_types: false,
      prepare: true,
      types,
    });
    expect(mocks.postgres.mock.calls[0]?.[1]?.ssl).toBeUndefined();

    // Distinct request context gets an isolated Hyperdrive client
    mocks.getCloudflareContext.mockReturnValue({
      env: { HYPERDRIVE: { connectionString: "postgres://hd@hyperdrive-2:5432/db" } },
      ctx: requestCtxTwo,
    });
    expect(db.select()).toBe("postgres://hd@hyperdrive-2:5432/db");
    expect(mocks.postgres).toHaveBeenCalledTimes(2);
  });

  it("parses PostgreSQL array literals for Hyperdrive queries with fetch_types disabled", async () => {
    const { parsePostgresArrayLiteral } = await import("@/lib/db/connection");

    expect(parsePostgresArrayLiteral("{}")).toEqual([]);
    expect(parsePostgresArrayLiteral("{github.com,arxiv.org}")).toEqual([
      "github.com",
      "arxiv.org",
    ]);
    expect(
      parsePostgresArrayLiteral(
        '{"AI & Machine Learning","a,b","quote\\"here","slash\\\\ok",NULL}',
      ),
    ).toEqual(["AI & Machine Learning", "a,b", 'quote"here', "slash\\ok", null]);
  });
});
