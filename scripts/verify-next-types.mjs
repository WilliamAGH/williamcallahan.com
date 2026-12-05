import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const checkout = process.cwd();
const distDir = join(checkout, ".next");
const typesDir = join(distDir, "types");
mkdirSync(typesDir, { recursive: true });

// Next reads dotenv from its project root. Stay inside the checkout for Git release
// identity, but give Next only the inputs it needs for type generation.
const typegenRoot = mkdtempSync(join(distDir, "verify-typegen-"));
try {
  for (const name of ["next.config.ts", "package.json", "tsconfig.json"]) {
    copyFileSync(join(checkout, name), join(typegenRoot, name));
  }
  for (const name of ["src", "node_modules"]) {
    symlinkSync(join(checkout, name), join(typegenRoot, name), "dir");
  }

  // Keep the same relative paths for generated imports and let Next update its own files.
  mkdirSync(join(typegenRoot, ".next"));
  symlinkSync(typesDir, join(typegenRoot, ".next", "types"), "dir");
  symlinkSync(join(checkout, "next-env.d.ts"), join(typegenRoot, "next-env.d.ts"), "file");

  const { error, signal, status } = spawnSync(
    process.execPath,
    [join(typegenRoot, "node_modules/next/dist/bin/next"), "typegen"],
    { cwd: typegenRoot, stdio: "inherit" },
  );
  if (error) throw error;
  if (signal) throw new Error(`Next typegen terminated by ${signal}`);
  process.exitCode = status ?? 1;
} finally {
  rmSync(typegenRoot, { recursive: true, force: true });
}
