import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tsconfigPaths from "vite-tsconfig-paths";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))));
if (realpathSync(process.cwd()) !== rootDir) {
  throw new Error("Run website tests from the same checkout as config/vitest.config.ts.");
}
if (process.env.NODE_ENV !== "test") {
  throw new Error("Website tests require NODE_ENV=test.");
}

export default defineConfig({
  root: rootDir,
  envDir: false,
  plugins: [
    tsconfigPaths(),
    react(),
    {
      name: "website-vitest-checkout",
      enforce: "post",
      // Vitest's root overrides are merged by now; configResolved runs after dotenv discovery.
      config: {
        order: "post",
        handler(config) {
          if (
            realpathSync(resolve(config.root || process.cwd())) !== rootDir ||
            (config.test?.root && realpathSync(resolve(config.test.root)) !== rootDir)
          ) {
            throw new Error(
              "Website tests require both Vite and Vitest roots to match this checkout.",
            );
          }
          if (config.test?.setupFiles) {
            const setupFiles = [config.test.setupFiles].flat();
            config.test.setupFiles = setupFiles.map((setupFile) => {
              const setupPath = realpathSync(resolve(rootDir, setupFile));
              const checkoutPath = relative(rootDir, setupPath);
              if (
                checkoutPath === ".." ||
                checkoutPath.startsWith(`..${sep}`) ||
                isAbsolute(checkoutPath)
              ) {
                throw new Error("Website test setup files must be inside this checkout.");
              }
              return setupPath;
            });
          }
          return { root: rootDir, envDir: false };
        },
      },
    },
  ],
  resolve: {
    alias: {
      // Next.js internal mocks (manual replacement for next/jest)
      "next/navigation": resolve(rootDir, "__tests__/__mocks__/next/navigation.ts"),
      "next/image": resolve(rootDir, "__tests__/__mocks__/next/image.ts"),
      "next/server": resolve(rootDir, "__tests__/__mocks__/next/server.ts"),
      "next/cache": resolve(rootDir, "__tests__/__mocks__/next/cache.ts"),
      "next-themes": resolve(rootDir, "__tests__/__mocks__/next-themes.ts"),
      "@sentry/nextjs/config": resolve(rootDir, "__tests__/__mocks__/sentry.ts"),
      "@sentry/nextjs": resolve(rootDir, "__tests__/__mocks__/sentry.ts"),
      "@clerk/nextjs/server": resolve(rootDir, "__tests__/__mocks__/@clerk/nextjs-server.ts"),
      "@clerk/nextjs": resolve(rootDir, "__tests__/__mocks__/@clerk/nextjs.ts"),
      // Lib mocks
      cheerio: resolve(rootDir, "__tests__/__mocks__/lib/cheerio.ts"),
      plaiceholder: resolve(rootDir, "__tests__/__mocks__/lib/plaiceholder.ts"),
      "@/lib/data-access/github": resolve(rootDir, "__tests__/__mocks__/lib/data-access/github.ts"),
      "@/lib/utils/ensure-server-only": resolve(
        rootDir,
        "__tests__/__mocks__/lib/utils/ensure-server-only.ts",
      ),
      // NOTE: @/lib/bookmarks/bookmarks-data-access.server is NOT aliased here.
      // Tests that need a mock should use vi.mock() explicitly.
      // This follows KISS and makes test intent explicit.
      // Server-only mock (to prevent crashes in jsdom)
      "server-only": resolve(rootDir, "__tests__/__mocks__/empty.ts"),
      "next/font/google": resolve(rootDir, "__tests__/__mocks__/next/font.ts"),
      "next/font/local": resolve(rootDir, "__tests__/__mocks__/next/font.ts"),
      "@/data": resolve(rootDir, "data"),
      "@/config": resolve(rootDir, "config"),
      "@/public": resolve(rootDir, "public"),
      "@": resolve(rootDir, "src"),
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: [
      "./config/vitest/env-setup.ts",
      "./config/vitest/global-mocks.ts",
      "./config/vitest/setup.ts",
    ],
    include: ["**/__tests__/**/*.{test,spec}.{ts,tsx}"],
    exclude: [
      "**/node_modules/**",
      "**/.next/**",
      "**/.worktrees/**",
      "**/.claude/worktrees/**",
      "**/src/types/test.ts",
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: ["src/**/*.{js,jsx,ts,tsx}"],
      exclude: ["config/**", "**/*.d.ts", "**/*.config.*", "**/__tests__/**", "**/types/**"],
    },
    // Vitest 4 flat config (replaces nested poolOptions)
    // isolate: true is default and matches Jest's behavior (clean context per file)
    // isolate: false was causing singleton state leaks in chroma/client.test.ts
    // isolate: false, // REMOVED to restore isolation
    maxWorkers: 1,
    clearMocks: true,
    testTimeout: 20000,
  },
});
