import { DATA_UPDATER_FLAGS } from "@/lib/constants/cli-flags";
import {
  BOOTSTRAP_MAX_AGE_MS,
  resolveBootstrapUpdatePlan,
  selectBootstrapStaleFlags,
} from "../../scheduler/lib/bootstrap-staleness";

describe("scheduler bootstrap staleness gate", () => {
  const fixedNowMs = Date.UTC(2026, 11, 5, 12, 0, 0);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("skips initial update when every dataset is fresh", () => {
    const plan = selectBootstrapStaleFlags(
      {
        bookmarksFetchedAt: fixedNowMs - 60_000,
        booksUpdatedAt: fixedNowMs - 60_000,
        githubUpdatedAt: fixedNowMs - 60_000,
        githubCooldownResetAtMs: null,
        logosUpdatedAt: fixedNowMs - 60_000,
        searchIndexesUpdatedAt: fixedNowMs - 60_000,
      },
      fixedNowMs,
    );

    expect(plan).toEqual({
      flagsToRun: [],
      allStale: false,
      allFresh: true,
      skippedReasons: [
        "bookmarks:fresh",
        "books:fresh",
        "logos:fresh",
        "github:fresh",
        "search-indexes:fresh",
      ],
    });
  });

  it("selects only stale datasets and omits fresh or cooldown-blocked datasets", () => {
    const plan = selectBootstrapStaleFlags(
      {
        bookmarksFetchedAt: fixedNowMs - BOOTSTRAP_MAX_AGE_MS.bookmarks - 1,
        booksUpdatedAt: fixedNowMs - 1_000,
        githubUpdatedAt: null,
        githubCooldownResetAtMs: fixedNowMs + 300_000,
        logosUpdatedAt: fixedNowMs - BOOTSTRAP_MAX_AGE_MS.logos - 1,
        searchIndexesUpdatedAt: fixedNowMs - 1_000,
      },
      fixedNowMs,
    );

    expect(plan).toEqual({
      flagsToRun: [DATA_UPDATER_FLAGS.BOOKMARKS, DATA_UPDATER_FLAGS.LOGOS],
      allStale: false,
      allFresh: false,
      skippedReasons: ["books:fresh", "github:rate-limit-cooldown", "search-indexes:fresh"],
    });
  });

  it("marks all datasets stale when timestamps are missing and no cooldown is active", () => {
    const plan = selectBootstrapStaleFlags(
      {
        bookmarksFetchedAt: null,
        booksUpdatedAt: null,
        githubUpdatedAt: null,
        githubCooldownResetAtMs: null,
        logosUpdatedAt: null,
        searchIndexesUpdatedAt: null,
      },
      fixedNowMs,
    );

    expect(plan.allStale).toBe(true);
    expect(plan.allFresh).toBe(false);
    expect(plan.flagsToRun).toEqual([
      DATA_UPDATER_FLAGS.BOOKMARKS,
      DATA_UPDATER_FLAGS.BOOKS,
      DATA_UPDATER_FLAGS.LOGOS,
      DATA_UPDATER_FLAGS.GITHUB,
      DATA_UPDATER_FLAGS.SEARCH_INDEXES,
    ]);
  });

  it("bypasses freshness and cooldown checks when force is true", () => {
    const plan = selectBootstrapStaleFlags(
      {
        bookmarksFetchedAt: fixedNowMs - 1_000,
        booksUpdatedAt: fixedNowMs - 1_000,
        githubUpdatedAt: fixedNowMs - 1_000,
        githubCooldownResetAtMs: fixedNowMs + 600_000,
        logosUpdatedAt: fixedNowMs - 1_000,
        searchIndexesUpdatedAt: fixedNowMs - 1_000,
      },
      fixedNowMs,
      true,
    );

    expect(plan.allStale).toBe(true);
    expect(plan.flagsToRun).toHaveLength(5);
  });

  it("fails open to full bootstrap update when DATABASE_URL is absent", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const plan = await resolveBootstrapUpdatePlan(false);

    expect(plan.allStale).toBe(true);
    expect(plan.allFresh).toBe(false);
  });
});
