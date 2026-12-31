// @vitest-environment node
import { APIConnectionError, APIConnectionTimeoutError } from "openai";
import { runBookmarkTagTask } from "../../scheduler/lib/bookmark-tag-task";
import {
  isTransientAliasAiError,
  normalizeAliasMappings,
  persistAliasPlan,
  runAliasPlanWithDeferral,
  withTransientAiRetry,
} from "../../scripts/lib/bookmark-tag-alias-plan.mjs";

it("reports the actual tag child failure without replacing it with an exit code alone", async () => {
  // Argument validation fails before database setup or any ingestion write.
  const result = await runBookmarkTagTask("bookmark-tags", ["--repair-cycles"]);
  expect(result.success).toBe(false);
  expect(result.operation).toBe("bookmark-tags");
  expect(result.error).toContain("Tag ingestion exited with code 1");
  expect(result.error).toContain(
    "Use --repair-cycles=canonical-slug[,canonical-slug...] to bound the repair.",
  );
});

describe("bookmark tag alias persistence and transient retry", () => {
  it("rejects unknown tags and established edges while flattening new aliases", async () => {
    const tx = async (strings: TemplateStringsArray) =>
      strings.join("").includes("bookmarks_tags_links")
        ? [{ source_tag_slug: "existing", target_tag_slug: "root" }]
        : [
            { tag_slug: "existing", tag_name: "Existing" },
            { tag_slug: "root", tag_name: "Root" },
          ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const mappings = await normalizeAliasMappings(
        tx,
        [
          { alias: "New", aliasSlug: "new", canonical: "Existing", canonicalSlug: "existing" },
          { alias: "Existing", aliasSlug: "existing", canonical: "New", canonicalSlug: "new" },
          { alias: "Root", aliasSlug: "root", canonical: "New", canonicalSlug: "new" },
          { alias: "New", aliasSlug: "new", canonical: "Invented", canonicalSlug: "invented" },
        ],
        new Map([
          ["new", new Set(["New"])],
          ["existing", new Set(["Existing"])],
          ["root", new Set(["Root"])],
        ]),
      );
      expect(mappings).toEqual([
        { alias: "New", aliasSlug: "new", canonical: "Root", canonicalSlug: "root" },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Omitted 3"));
    } finally {
      warn.mockRestore();
    }
  });

  it("uses observed spellings and rejects invented names with the same slug", async () => {
    const tx = async () => [];
    const allowed = new Map([
      ["cafe", new Set(["Café"])],
      ["coffee", new Set(["Coffee"])],
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(
        await normalizeAliasMappings(
          tx,
          [
            { alias: "CAFE!", aliasSlug: "cafe", canonical: "coffee", canonicalSlug: "coffee" },
            { alias: "café", aliasSlug: "cafe", canonical: "coffee", canonicalSlug: "coffee" },
          ],
          allowed,
        ),
      ).toEqual([
        { alias: "Café", aliasSlug: "cafe", canonical: "Coffee", canonicalSlug: "coffee" },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Omitted 1"));
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps distinct tags in a shared namespace separate while accepting a true synonym", async () => {
    const tags = new Map([
      ["github-repositories", new Set(["GitHub Repositories"])],
      ["github-projects", new Set(["GitHub Projects"])],
      ["k8s", new Set(["K8s"])],
      ["kubernetes", new Set(["Kubernetes"])],
    ]);
    const synonym = {
      alias: "K8s",
      aliasSlug: "k8s",
      canonical: "Kubernetes",
      canonicalSlug: "kubernetes",
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(
        await normalizeAliasMappings(
          async () => [],
          [
            {
              alias: "GitHub Repositories",
              aliasSlug: "github-repositories",
              canonical: "GitHub Projects",
              canonicalSlug: "github-projects",
            },
            synonym,
          ],
          tags,
        ),
      ).toEqual([synonym]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Omitted 1"));
    } finally {
      warn.mockRestore();
    }
  });

  it("deduplicates equivalent proposals and omits conflicting destinations", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const normalized = await normalizeAliasMappings(
        async () => [],
        [
          { alias: "First", aliasSlug: "first", canonical: "Target", canonicalSlug: "target" },
          { alias: "FIRST", aliasSlug: "first", canonical: "target", canonicalSlug: "target" },
          { alias: "Other", aliasSlug: "other", canonical: "Target", canonicalSlug: "target" },
          { alias: "Other", aliasSlug: "other", canonical: "Third", canonicalSlug: "third" },
          { alias: "First", aliasSlug: "first", canonical: "Invented", canonicalSlug: "invented" },
        ],
        new Map([
          ["first", new Set(["First"])],
          ["other", new Set(["Other"])],
          ["target", new Set(["Target"])],
          ["third", new Set(["Third"])],
        ]),
      );
      expect(normalized).toEqual([
        { alias: "First", aliasSlug: "first", canonical: "Target", canonicalSlug: "target" },
      ]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Omitted 3"));
    } finally {
      warn.mockRestore();
    }
  });

  it("fails on a corrupt established cycle instead of omitting it", async () => {
    const tx = async (strings: TemplateStringsArray) =>
      strings.join("").includes("bookmarks_tags_links")
        ? [
            { source_tag_slug: "a", target_tag_slug: "b" },
            { source_tag_slug: "b", target_tag_slug: "a" },
          ]
        : [
            { tag_slug: "a", tag_name: "A" },
            { tag_slug: "b", tag_name: "B" },
          ];
    await expect(
      normalizeAliasMappings(
        tx,
        [{ alias: "A", aliasSlug: "a", canonical: "B", canonicalSlug: "b" }],
        new Map([
          ["a", new Set(["A"])],
          ["b", new Set(["B"])],
        ]),
      ),
    ).rejects.toThrow("cycle reachable");
  });
  it("persists tags and alias mappings in 3 set-based UNNEST SQL statements", async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = [];
    const tx = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        queries.push({ sql: strings.join("?"), values });
        return [];
      },
      { array: (items: string[]) => ({ __pgArray: items }) },
    );

    await persistAliasPlan(tx, {
      now: 1700000000000,
      tagUniverse: new Map([
        ["ai", "AI"],
        ["llm", "LLM"],
        ["ml", "ML"],
      ]),
      normalizedMappings: [
        { alias: "LLM", aliasSlug: "llm", canonical: "AI", canonicalSlug: "ai" },
        { alias: "LLM dup", aliasSlug: "llm", canonical: "AI", canonicalSlug: "ai" },
        { alias: "ML", aliasSlug: "ml", canonical: "AI", canonicalSlug: "ai" },
      ],
    });

    expect(queries).toHaveLength(3);
    expect(queries[0]?.sql).toContain("INSERT INTO bookmarks_tags");
    expect(queries[0]?.sql).toContain("UNNEST(");
    expect(queries[0]?.values).toContainEqual({ __pgArray: ["ai", "llm", "ml"] });
    expect(queries[1]?.sql).toContain("'alias'");
    expect(queries[1]?.values).toContainEqual({ __pgArray: ["llm", "ml"] });
    expect(queries[2]?.sql).toContain("INSERT INTO bookmarks_tags_links");
    expect(queries[2]?.sql).toContain("ON CONFLICT (source_tag_slug) WHERE link_type = 'alias'");
    expect(queries[2]?.values).toContainEqual({ __pgArray: ["llm", "ml"] });
    expect(queries[2]?.values).toContainEqual({ __pgArray: ["ai", "ai"] });
  });

  it("retries transient 503 errors with jittered backoff and recovers", async () => {
    const sleeps: number[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let attempts = 0;

    try {
      const value = await withTransientAiRetry(
        async () => {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error("503 Service temporarily unavailable"), { status: 503 });
          }
          return "ok";
        },
        {
          label: "bm-1",
          maxRetries: 2,
          baseDelayMs: 1000,
          maxDelayMs: 15000,
          jitterFactor: 0.2,
          random: () => 0.5,
          sleep: async (ms: number) => {
            sleeps.push(ms);
          },
        },
      );

      expect(value).toBe("ok");
      expect(attempts).toBe(3);
      expect(sleeps).toEqual([1000, 2000]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not retry non-transient 400/401 errors", async () => {
    let attempts = 0;
    await expect(
      withTransientAiRetry(
        async () => {
          attempts += 1;
          throw Object.assign(new Error("Bad Request"), { status: 400 });
        },
        { sleep: async () => undefined },
      ),
    ).rejects.toThrow("Bad Request");
    expect(attempts).toBe(1);
    expect(isTransientAliasAiError({ status: 401 })).toBe(false);
    expect(isTransientAliasAiError({ status: 503 })).toBe(true);
  });

  it("retries the SDK request timeout and then defers it at WARN", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let attempts = 0;
      const deferred = await runAliasPlanWithDeferral({
        dryRun: false,
        seedBookmarkId: "bm-timeout",
        requestPlan: () =>
          withTransientAiRetry(
            async () => {
              attempts += 1;
              throw new APIConnectionTimeoutError();
            },
            { sleep: async () => undefined },
          ),
      });
      expect(attempts).toBe(3);
      expect(deferred).toEqual({ deferred: true, aliasMappings: [] });
      // Loki picks the earliest level word on a plain-text line; "error" appears in the prose of
      // both lines, so each must open with the WARN marker to stay out of the error-level alert.
      const emittedLines = warnSpy.mock.calls.map(([line]) => String(line));
      expect(emittedLines).toHaveLength(3);
      expect(emittedLines.every((line) => line.startsWith("[WARN] [BookmarkTagIngestion] "))).toBe(
        true,
      );
      expect(emittedLines[0]).toContain("Transient AI error");
      expect(emittedLines[2]).toContain("Deferred bm-timeout");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("treats a non-timeout SDK connection failure with no network code as permanent", () => {
    const unsupportedScheme = new APIConnectionError({ cause: new Error("unknown scheme") });
    expect(isTransientAliasAiError(unsupportedScheme)).toBe(false);
    expect(
      isTransientAliasAiError(
        new APIConnectionError({
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        }),
      ),
    ).toBe(true);
  });

  it("treats a temporary DNS failure nested under an SDK connection error as transient", () => {
    const dnsFailure = Object.assign(new Error("getaddrinfo EAI_AGAIN api.example.test"), {
      code: "EAI_AGAIN",
    });
    const fetchFailure = new TypeError("fetch failed", { cause: dnsFailure });
    expect(isTransientAliasAiError(new APIConnectionError({ cause: fetchFailure }))).toBe(true);
    const missingHost = Object.assign(new Error("getaddrinfo ENOTFOUND api.example.test"), {
      code: "ENOTFOUND",
    });
    expect(
      isTransientAliasAiError(
        new APIConnectionError({ cause: new TypeError("fetch failed", { cause: missingHost }) }),
      ),
    ).toBe(false);
  });

  it("fails fast to deferral when a 503 Retry-After exceeds maxDelayMs", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    await expect(
      withTransientAiRetry(
        async () => {
          attempts += 1;
          throw Object.assign(new Error("503 Service temporarily unavailable"), {
            status: 503,
            headers: { "retry-after": "60" },
          });
        },
        {
          maxRetries: 2,
          maxDelayMs: 15000,
          sleep: async (ms: number) => {
            sleeps.push(ms);
          },
        },
      ),
    ).rejects.toThrow("503 Service temporarily unavailable");
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("honors x-should-retry: false on 503 without retrying", async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    await expect(
      withTransientAiRetry(
        async () => {
          attempts += 1;
          throw Object.assign(new Error("503 Service temporarily unavailable"), {
            status: 503,
            headers: { "x-should-retry": "false" },
          });
        },
        {
          maxRetries: 2,
          sleep: async (ms: number) => {
            sleeps.push(ms);
          },
        },
      ),
    ).rejects.toThrow("503 Service temporarily unavailable");
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("defers persistent 503 at WARN in production runs instead of crashing", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const deferred = await runAliasPlanWithDeferral({
        dryRun: false,
        seedBookmarkId: "bm-503",
        requestPlan: async () => {
          throw Object.assign(new Error("503 Service temporarily unavailable"), { status: 503 });
        },
      });
      expect(deferred).toEqual({ deferred: true, aliasMappings: [] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          "[BookmarkTagIngestion] Deferred bm-503 due to transient upstream error (status=503)",
        ),
      );

      await expect(
        runAliasPlanWithDeferral({
          dryRun: true,
          seedBookmarkId: "bm-503",
          requestPlan: async () => {
            throw Object.assign(new Error("503 Service temporarily unavailable"), { status: 503 });
          },
        }),
      ).rejects.toThrow("503 Service temporarily unavailable");
    } finally {
      warnSpy.mockRestore();
    }
  });
});
