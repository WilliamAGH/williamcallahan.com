// @vitest-environment node
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import packageJson from "../../package.json";

it("restores the Next route types after a browser failure without loading checkout dotenv", async () => {
  const checkout = resolve(import.meta.dirname, "../..");
  const fixture = await mkdtemp(join(tmpdir(), "verify-next-types-"));
  try {
    for (const name of ["next.config.ts", "package.json", "pnpm-lock.yaml", "tsconfig.json"]) {
      await copyFile(join(checkout, name), join(fixture, name));
    }
    for (const name of ["node_modules", "scripts", "src"]) {
      await symlink(join(checkout, name), join(fixture, name), "dir");
    }
    const browserTools = join(fixture, "browser-tools");
    await mkdir(browserTools);
    await writeFile(join(browserTools, "playwright"), "#!/bin/sh\nexit 7\n", { mode: 0o700 });
    await writeFile(join(fixture, ".env"), "S3_SERVER_URL=https://example.invalid/not-an-origin\n");
    const declaration = join(fixture, "next-env.d.ts");
    await writeFile(declaration, 'import "./.next/dev/types/routes.d.ts";\n');

    const result = spawnSync("bash", ["-c", packageJson.scripts["test:e2e:blog"]], {
      cwd: fixture,
      env: {
        PATH: `${browserTools}:${dirname(process.execPath)}:/usr/bin:/bin`,
        HOME: fixture,
        NODE_ENV: "production",
        NEXT_DEPLOYMENT_ID: "typegen-test",
        NEXT_TELEMETRY_DISABLED: "1",
      },
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(7);
    expect(await readFile(declaration, "utf8")).toContain('import "./.next/types/routes.d.ts";');
    const validator = await readFile(join(fixture, ".next/types/validator.ts"), "utf8");
    expect(validator).toContain("../../src/app/blog/[slug]/page.js");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
