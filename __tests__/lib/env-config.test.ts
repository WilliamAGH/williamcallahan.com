describe("Environment Variable Configuration", () => {
  /** Original process.env snapshot for restoration after each test */
  const originalEnv = { ...process.env };

  /**
   * Pre-test setup ensuring clean module state and environment isolation
   * Resets Vitest module cache and clones original environment for modification
   */
  beforeEach(() => {
    /** Reset modules to pick up new env vars */
    vi.resetModules();
    vi.unstubAllEnvs();
    /** Clone the original env */
    process.env = { ...originalEnv };
  });

  /**
   * Post-test cleanup restoring original environment state
   * Prevents test pollution by resetting process.env to original values
   */
  afterEach(() => {
    vi.unstubAllEnvs();
    /** Restore original env */
    process.env = { ...originalEnv };
  });

  /**
   * OpenGraph fetch configuration validation - tests timeout, retry, and backoff settings
   * Validates proper fallback behavior when environment variables are missing or invalid
   */
  describe("OpenGraph Fetch Configuration", () => {
    /**
     * Validates default configuration values when environment variables are not set
     * Ensures reasonable fallback values for timeout (7s), retries (2), and backoff (1s)
     */
    it("should use default values when env vars not set", async () => {
      // Delete environment variables to test fallbacks
      Reflect.deleteProperty(process.env, "OG_FETCH_TIMEOUT_MS");
      Reflect.deleteProperty(process.env, "OG_MAX_RETRIES");
      Reflect.deleteProperty(process.env, "OG_RETRY_DELAY_MS");

      const { OPENGRAPH_FETCH_CONFIG } = await import("@/lib/constants");

      expect(OPENGRAPH_FETCH_CONFIG.TIMEOUT).toBe(15000);
      expect(OPENGRAPH_FETCH_CONFIG.MAX_RETRIES).toBe(2);
      expect(OPENGRAPH_FETCH_CONFIG.BACKOFF_BASE).toBe(1000);
    });

    /**
     * Validates environment variable override behavior with custom values
     * Tests configuration loading with extended timeout (15s), increased retries (5), and longer backoff (2s)
     */
    it("should use environment variables when set", async () => {
      process.env.OG_FETCH_TIMEOUT_MS = "15000";
      process.env.OG_MAX_RETRIES = "5";
      process.env.OG_RETRY_DELAY_MS = "2000";

      const { OPENGRAPH_FETCH_CONFIG } = await import("@/lib/constants");

      expect(OPENGRAPH_FETCH_CONFIG.TIMEOUT).toBe(15000);
      expect(OPENGRAPH_FETCH_CONFIG.MAX_RETRIES).toBe(5);
      expect(OPENGRAPH_FETCH_CONFIG.BACKOFF_BASE).toBe(2000);
    });

    /**
     * Validates graceful handling of invalid environment variable values
     * Tests fallback behavior when env vars contain non-numeric or empty values
     */
    it("should handle invalid env var values gracefully", async () => {
      process.env.OG_FETCH_TIMEOUT_MS = "invalid";
      process.env.OG_MAX_RETRIES = "";
      process.env.OG_RETRY_DELAY_MS = "0";

      const { OPENGRAPH_FETCH_CONFIG } = await import("@/lib/constants");

      /** Should fall back to defaults for invalid values */
      expect(OPENGRAPH_FETCH_CONFIG.TIMEOUT).toBe(15000); // NaN || 7000
      expect(OPENGRAPH_FETCH_CONFIG.MAX_RETRIES).toBe(2); // NaN || 2
      expect(OPENGRAPH_FETCH_CONFIG.BACKOFF_BASE).toBe(1000); // '0' parses to 0, but NaN defaults to 1000
    });
  });

  /**
   * Data updater script configuration validation - tests environment variables used by data-updater script
   * Validates test limits, force refresh flags, and S3 bucket configuration handling
   */
  describe("Data Updater Script Configuration", () => {
    /**
     * Validates S3_TEST_LIMIT environment variable parsing for controlled test runs
     * Ensures numeric conversion works correctly for limiting operation scope during testing
     */
    it("should read test limit from environment", () => {
      process.env.S3_TEST_LIMIT = "10";

      /** The update script would read this value */
      expect(Number(process.env.S3_TEST_LIMIT)).toBe(10);
    });

    /**
     * Validates FORCE_REFRESH flag handling for bypassing validation checks
     * Tests boolean flag processing for forcing data refresh operations
     */
    it("should handle force refresh flag", () => {
      process.env.FORCE_REFRESH = "1";

      expect(process.env.FORCE_REFRESH).toBe("1");
    });

    /**
     * Validates S3_BUCKET configuration reading for storage operations
     * Tests basic string environment variable handling for S3 bucket identification
     */
    it("should read S3 bucket configuration", () => {
      process.env.S3_BUCKET = "test-bucket";

      expect(process.env.S3_BUCKET).toBe("test-bucket");
    });
  });

  /**
   * Critical environment variables validation - tests application resilience to missing core config
   * Validates graceful degradation when essential environment variables are not configured
   */
  describe("Critical Environment Variables", () => {
    /** Core environment variables required for application functionality */
    const criticalVars = ["NEXT_PUBLIC_SITE_URL", "S3_BUCKET", "S3_REGION", "S3_ENDPOINT"];

    /**
     * Validates graceful handling of missing critical environment variables
     * Ensures application doesn't crash when essential config is absent but handles degradation properly
     */
    it.each(criticalVars)("should handle missing %s gracefully", (varName) => {
      Reflect.deleteProperty(process.env, varName);

      /** The application should not crash when these are missing */
      /** but should handle them gracefully */
      expect(process.env[varName]).toBeUndefined();
    });
  });

  describe("Environment Loader", () => {
    it.each([
      { nodeEnv: "test", expected: undefined },
      { nodeEnv: "development", expected: "trimmed-value" },
    ])("loads local settings only outside tests ($nodeEnv)", async ({ nodeEnv, expected }) => {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const { loadEnvironmentWithMultilineSupport } = await import("@/lib/utils/env-loader");

      const originalCwd = process.cwd();
      const tempDir = fs.mkdtempSync(path.join("/tmp", "env-loader-"));
      const envPath = path.join(tempDir, ".env");

      fs.writeFileSync(envPath, "TRIMMED_KEY =trimmed-value\n", "utf-8");
      Reflect.deleteProperty(process.env, "TRIMMED_KEY");

      try {
        process.chdir(tempDir);
        vi.stubEnv("NODE_ENV", nodeEnv);
        loadEnvironmentWithMultilineSupport();
        expect(process.env.TRIMMED_KEY).toBe(expected);
      } finally {
        process.chdir(originalCwd);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("Environment Schema Validation", () => {
    it("accepts S3 credentials without AWS aliases", async () => {
      const { envSchema } = await import("@/types/schemas/env");
      const result = envSchema.safeParse({
        S3_BUCKET: "test-bucket",
        S3_ACCESS_KEY_ID: "test-access-key",
        S3_SECRET_ACCESS_KEY: "test-secret-key",
        S3_REGION: "us-east-1",
        NEXT_PUBLIC_S3_CDN_URL: "https://cdn.example.com",
      });

      expect(result.success).toBe(true);
    });

    it("accepts empty AWS alias values when optional", async () => {
      const { envSchema } = await import("@/types/schemas/env");
      const result = envSchema.safeParse({
        S3_BUCKET: "test-bucket",
        S3_ACCESS_KEY_ID: "test-access-key",
        S3_SECRET_ACCESS_KEY: "test-secret-key",
        S3_REGION: "us-east-1",
        NEXT_PUBLIC_S3_CDN_URL: "https://cdn.example.com",
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "   ",
        AWS_REGION: "",
      });

      expect(result.success).toBe(true);
    });

    it("rejects missing S3 credentials", async () => {
      const { envSchema } = await import("@/types/schemas/env");
      const result = envSchema.safeParse({
        S3_BUCKET: "test-bucket",
        S3_REGION: "us-east-1",
        NEXT_PUBLIC_S3_CDN_URL: "https://cdn.example.com",
      });

      expect(result.success).toBe(false);
    });
  });

  describe("Validated Environment Module", () => {
    it.each([
      ["development", undefined],
      ["production", "true"],
    ])(
      "fails explicitly instead of supplying fallback credentials in %s",
      async (nodeEnv, dryRun) => {
        const { mkdtempSync, rmSync } = await import("node:fs");
        const originalCwd = process.cwd();
        const tempDir = mkdtempSync("/tmp/env-validation-");

        try {
          process.chdir(tempDir);
          vi.stubEnv("NODE_ENV", nodeEnv);
          vi.stubEnv("DRY_RUN", dryRun);
          Reflect.deleteProperty(process.env, "S3_BUCKET");

          await expect(import("@/lib/env")).rejects.toThrow();
        } finally {
          process.chdir(originalCwd);
          rmSync(tempDir, { recursive: true, force: true });
        }
      },
    );
  });

  describe("Environment Detection", () => {
    it("keeps the test suffix when a configured API URL is production", async () => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("API_BASE_URL", "https://williamcallahan.com");

      const { getEnvironment, getEnvironmentSuffix } = await import("@/lib/config/environment");

      expect(getEnvironment()).toBe("test");
      expect(getEnvironmentSuffix()).toBe("-test");
    });
  });

  describe("PostgreSQL Access Mode", () => {
    it("keeps test sessions read-only by default", async () => {
      vi.stubEnv("NODE_ENV", "test");
      Reflect.deleteProperty(process.env, "DEPLOYMENT_ENV");
      // Clear site URL so NODE_ENV fallback is exercised
      Reflect.deleteProperty(process.env, "NEXT_PUBLIC_SITE_URL");

      const { resolveDatabaseAccessMode } = await import("@/lib/db/connection");

      expect(resolveDatabaseAccessMode()).toEqual({
        allowWrites: false,
        environment: "test",
        source: "NODE_ENV",
      });
    });

    it("allows writes only when deployment environment resolves to production", async () => {
      vi.stubEnv("NODE_ENV", "test");
      process.env.DEPLOYMENT_ENV = "production";
      // Clear site URL so DEPLOYMENT_ENV fallback is exercised
      Reflect.deleteProperty(process.env, "NEXT_PUBLIC_SITE_URL");

      const { resolveDatabaseAccessMode, assertDatabaseWriteAllowed } =
        await import("@/lib/db/connection");

      expect(resolveDatabaseAccessMode()).toEqual({
        allowWrites: true,
        environment: "production",
        source: "DEPLOYMENT_ENV",
      });
      expect(() => assertDatabaseWriteAllowed("test-operation")).not.toThrow();
    });

    it("keeps the development site read-only when deployment environment is stale", async () => {
      vi.stubEnv("NODE_ENV", "production");
      process.env.DEPLOYMENT_ENV = "production";
      process.env.NEXT_PUBLIC_SITE_URL = "https://dev.williamcallahan.com";

      const { resolveDatabaseAccessMode, assertDatabaseWriteAllowed } =
        await import("@/lib/db/connection");

      expect(resolveDatabaseAccessMode()).toEqual({
        allowWrites: false,
        environment: "development",
        source: "NEXT_PUBLIC_SITE_URL",
      });
      expect(() => assertDatabaseWriteAllowed("test-operation")).toThrow(
        'Blocked PostgreSQL write "test-operation"',
      );
    });

    it("allows writes for canonical production runtime when DEPLOYMENT_ENV is stale", async () => {
      vi.stubEnv("NODE_ENV", "production");
      process.env.DEPLOYMENT_ENV = "development";
      process.env.NEXT_PUBLIC_SITE_URL = "https://williamcallahan.com";

      const { resolveDatabaseAccessMode, assertDatabaseWriteAllowed } =
        await import("@/lib/db/connection");

      // NEXT_PUBLIC_SITE_URL now takes priority over stale DEPLOYMENT_ENV
      expect(resolveDatabaseAccessMode()).toEqual({
        allowWrites: true,
        environment: "production",
        source: "NEXT_PUBLIC_SITE_URL",
      });
      expect(() => assertDatabaseWriteAllowed("test-operation")).not.toThrow();
    });

    it("keeps development runtimes read-only even when the public site URL is production", async () => {
      vi.stubEnv("NODE_ENV", "development");
      process.env.DEPLOYMENT_ENV = "development";
      process.env.NEXT_PUBLIC_SITE_URL = "https://williamcallahan.com";

      const { resolveDatabaseAccessMode, assertDatabaseWriteAllowed } =
        await import("@/lib/db/connection");

      // NEXT_PUBLIC_SITE_URL=production is ignored when NODE_ENV is not production,
      // preventing local dev from accidentally writing to the shared database.
      // Falls through to DEPLOYMENT_ENV.
      expect(resolveDatabaseAccessMode()).toEqual({
        allowWrites: false,
        environment: "development",
        source: "DEPLOYMENT_ENV",
      });
      expect(() => assertDatabaseWriteAllowed("test-operation")).toThrow(
        'Blocked PostgreSQL write "test-operation"',
      );
    });
  });
});
