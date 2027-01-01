/**
 * OpenNext Standalone & Externalized Worker Handler Preparation
 *
 * Stage 1 (`--stage=standalone`, default during Next build):
 * - Materializes pnpm global-virtual-store symlinks in `.next/standalone/node_modules` and
 *   rewrites escaped virtual-store paths in `.next/*.nft.json` to project-local paths.
 * - Replaces `require("sharp")` inside the standalone copy of Next.js 16.4's
 *   `image-optimizer/transform.js` so esbuild never pulls `sharp@0.35.5` native addons.
 * - Copies `harfbuzzjs/hb.wasm` into standalone `@vercel/og/dist` when present.
 *
 * Stage 2 (`--stage=handler`, after `opennextjs-cloudflare build`):
 * - Copies `?module`-suffixed `.wasm` modules beside `.open-next/server-functions/default/handler.mjs`
 *   and rewrites imports to `./<basename>` so Wrangler uploads them as separate `CompiledWasm` modules.
 * - Prepends a `node:module` `createRequire` binding so OpenNext's bare `require(...)` calls
 *   resolve when `handler.mjs` is kept as an externalized ESModule (`find_additional_modules: true`),
 *   keeping Worker startup well under Cloudflare's 400ms CPU validation limit (code 10021).
 *
 * @module scripts/prepare-opennext-standalone
 */

import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { z } from "zod/v4";

const DEFAULT_HANDLER_RELATIVE_PATH = ".open-next/server-functions/default/handler.mjs";
const WASM_MODULE_IMPORT_PATTERN = /from(\s*)(["'])([^"']+\.wasm)\?module\2/g;
const BIN_MODULE_IMPORT_PATTERN = /import\((["'])([^"']+\.bin)\1\)/g;
const CREATE_REQUIRE_MARKER = "__openNextCreateRequire";
const CREATE_REQUIRE_BANNER = [
  'import { createRequire as __openNextCreateRequire } from "node:module";',
  'const require = __openNextCreateRequire(import.meta.url || "file:///handler.mjs");',
].join("\n");

const ESCAPED_NODE_MODULE_PATTERN = /^(.+\/node_modules)\/((?:@[^/]+\/)?[^/]+)(?:\/(.*))?$/;
const NEXT_SERVER_NFT_NAME = "next-server.js.nft.json";
const NEXT_RUNTIME_EXTENSIONS = new Set([".js", ".cjs", ".mjs", ".json", ".wasm", ".ttf"]);
const NEXT_BUILD_ONLY_DEPS = new Set(["caniuse-lite", "baseline-browser-mapping", "sharp"]);
const NEXT_EXCLUDED_REL_PREFIXES = [
  "dist/esm",
  "dist/docs",
  "dist/next-devtools",
  "dist/bundle-analyzer",
  "dist/cli",
  "dist/bin",
  "dist/compiled/babel",
  "dist/compiled/babel-packages",
  "dist/compiled/amphtml-validator",
  "node_modules",
];
const DEPENDENCY_EXCLUDED_REL_PREFIXES = ["node_modules"];
const packageManifestSchema = z.object({ dependencies: z.unknown().optional() });
/** @type {z.ZodType<{ files: readonly unknown[]; [key: string]: unknown }>} */
const fileTraceSchema = z.custom(
  (trace) =>
    trace !== null && typeof trace === "object" && "files" in trace && Array.isArray(trace.files),
);

/** @param {string} filePath */
function toPosixPath(filePath) {
  return filePath.split(path.sep).join("/");
}

/** @param {string} standaloneModulesDir */
function collectStandaloneSymlinkTargets(standaloneModulesDir) {
  const targets = [];
  for (const entry of readdirSync(standaloneModulesDir, { withFileTypes: true })) {
    const entryPath = path.join(standaloneModulesDir, entry.name);
    if (lstatSync(entryPath).isSymbolicLink()) {
      targets.push({ pkgRelPath: entry.name, entryPath });
      continue;
    }
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      for (const scopedEntry of readdirSync(entryPath, { withFileTypes: true })) {
        const scopedPath = path.join(entryPath, scopedEntry.name);
        if (lstatSync(scopedPath).isSymbolicLink()) {
          targets.push({ pkgRelPath: `${entry.name}/${scopedEntry.name}`, entryPath: scopedPath });
        }
      }
    }
  }
  return targets;
}

/** @param {string} srcDir @param {string} destDir */
function copyDereferencedPackage(srcDir, destDir) {
  if (!existsSync(srcDir)) return false;
  const realSrc = realpathSync(srcDir);
  const destStat = lstatSync(destDir, { throwIfNoEntry: false });
  if (destStat && !destStat.isSymbolicLink() && destStat.isDirectory()) {
    const srcPkg = path.join(realSrc, "package.json");
    const destPkg = path.join(destDir, "package.json");
    if (
      existsSync(srcPkg) &&
      existsSync(destPkg) &&
      readFileSync(srcPkg, "utf8") === readFileSync(destPkg, "utf8")
    ) {
      return false;
    }
  }
  rmSync(destDir, { force: true, recursive: true });
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(realSrc, destDir, {
    recursive: true,
    dereference: true,
    filter: (src) => src === realSrc || path.basename(src) !== "node_modules",
  });
  return true;
}

/** @param {string} srcPath @param {string} destPath */
function ensureRealStandaloneFile(srcPath, destPath) {
  if (!existsSync(srcPath)) return;
  const destStat = lstatSync(destPath, { throwIfNoEntry: false });
  if (destStat) {
    if (!destStat.isSymbolicLink()) return;
    rmSync(destPath, { force: true });
  }
  mkdirSync(path.dirname(destPath), { recursive: true });
  copyFileSync(realpathSync(srcPath), destPath);
}

/** @param {string} realPkgDir @param {string} pkgName */
function resolvePackageModulesDir(realPkgDir, pkgName) {
  return pkgName.startsWith("@")
    ? path.dirname(path.dirname(realPkgDir))
    : path.dirname(realPkgDir);
}

/** @param {string} pkgDir */
function readPackageDependencyNames(pkgDir) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) return [];
  /** @type {unknown} */
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  if (pkgJson === null) throw new Error(`Package manifest is null: ${pkgJsonPath}`);
  const dependencies = packageManifestSchema.safeParse(pkgJson).data?.dependencies;
  return dependencies && typeof dependencies === "object" ? Object.keys(dependencies) : [];
}

/** @param {string} projectRoot @param {string} standaloneModulesDir */
function materializeNextSiblingDependencies(projectRoot, standaloneModulesDir) {
  const projectNextPkg = path.join(projectRoot, "node_modules", "next");
  if (!existsSync(projectNextPkg)) return [];

  const visited = new Set(["next"]);
  const queue = [{ pkgName: "next", realPkgDir: realpathSync(projectNextPkg) }];
  const runtimeDeps = [];

  for (let entry = queue.shift(); entry; entry = queue.shift()) {
    const { pkgName: currentName, realPkgDir } = entry;
    const siblingModulesDir = resolvePackageModulesDir(realPkgDir, currentName);
    for (const depName of readPackageDependencyNames(realPkgDir)) {
      if (NEXT_BUILD_ONLY_DEPS.has(depName) || visited.has(depName)) continue;
      visited.add(depName);
      const nestedDepDir = path.join(realPkgDir, "node_modules", depName);
      const siblingDepDir = path.join(siblingModulesDir, depName);
      const projectDepDir = path.join(projectRoot, "node_modules", depName);
      const depSrcDir = existsSync(nestedDepDir)
        ? nestedDepDir
        : existsSync(siblingDepDir)
          ? siblingDepDir
          : projectDepDir;
      if (!existsSync(depSrcDir)) continue;
      const realDepDir = realpathSync(depSrcDir);
      const depDestDir = path.join(standaloneModulesDir, depName);
      copyDereferencedPackage(realDepDir, depDestDir);
      if (existsSync(depDestDir)) runtimeDeps.push(depName);
      queue.push({ pkgName: depName, realPkgDir: realDepDir });
    }
  }
  return runtimeDeps;
}

/** @param {string} dotNextDir @returns {string[]} */
function collectNftFiles(dotNextDir, currentDir = dotNextDir) {
  const results = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (currentDir === dotNextDir && entry.name === "standalone") continue;
    const entryPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectNftFiles(dotNextDir, entryPath));
    } else if (entry.name.endsWith(".nft.json")) {
      results.push(entryPath);
    }
  }
  return results;
}

/** @param {string} pkgDir @param {string} pkgName @param {string[]} excludedPrefixes @returns {string[]} */
function collectPackageRuntimeEntries(pkgDir, pkgName, excludedPrefixes, currentDir = pkgDir) {
  if (!existsSync(currentDir)) return [];
  const entries = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, entry.name);
    const rel = toPosixPath(path.relative(pkgDir, fullPath));
    if (entry.isDirectory()) {
      if (excludedPrefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
        continue;
      }
      entries.push(...collectPackageRuntimeEntries(pkgDir, pkgName, excludedPrefixes, fullPath));
      continue;
    }
    if (entry.isFile() && NEXT_RUNTIME_EXTENSIONS.has(path.posix.extname(entry.name))) {
      entries.push(`../node_modules/${pkgName}/${rel}`);
    }
  }
  return entries;
}

/** @param {string} standaloneModulesDir */
function patchStandaloneNextSharpRequire(standaloneModulesDir) {
  const transformPath = path.join(
    standaloneModulesDir,
    "next",
    "dist",
    "server",
    "image-optimizer",
    "transform.js",
  );
  if (!existsSync(transformPath)) return false;
  const original = readFileSync(transformPath, "utf8");
  const patched = original.replace(
    /require\((['"])sharp\1\)/g,
    '(() => { const e = new Error("sharp is unavailable on Cloudflare Workers"); e.code = "MODULE_NOT_FOUND"; throw e; })()',
  );
  if (patched !== original) {
    writeFileSync(transformPath, patched, "utf8");
    return true;
  }
  return false;
}

/** @param {string} projectRoot */
function resolveHarfBuzzWasmPath(projectRoot) {
  const pkgJsonPath = path.join(projectRoot, "package.json");
  if (!existsSync(pkgJsonPath)) return null;
  try {
    const projectRequire = createRequire(pkgJsonPath);
    const ogRequire = createRequire(projectRequire.resolve("@vercel/og/package.json"));
    return ogRequire.resolve("harfbuzzjs/hb.wasm");
  } catch {
    return null;
  }
}

/** @param {string} projectRoot */
function prepareStandalone(projectRoot) {
  const dotNextDir = path.join(projectRoot, ".next");
  const standaloneModulesDir = path.join(dotNextDir, "standalone", "node_modules");

  if (existsSync(standaloneModulesDir)) {
    for (const { pkgRelPath, entryPath } of collectStandaloneSymlinkTargets(standaloneModulesDir)) {
      if (pkgRelPath === "sharp" || pkgRelPath.startsWith("@img/sharp")) {
        rmSync(entryPath, { force: true, recursive: true });
        continue;
      }
      const projectPkgPath = path.join(projectRoot, "node_modules", pkgRelPath);
      const realSource = existsSync(entryPath)
        ? realpathSync(entryPath)
        : existsSync(projectPkgPath)
          ? realpathSync(projectPkgPath)
          : null;
      if (!realSource) continue;
      rmSync(entryPath, { force: true });
      copyDereferencedPackage(realSource, entryPath);
    }
  }

  const runtimeDeps = existsSync(standaloneModulesDir)
    ? materializeNextSiblingDependencies(projectRoot, standaloneModulesDir)
    : [];

  for (const nftPath of collectNftFiles(dotNextDir)) {
    const raw = readFileSync(nftPath, "utf8");
    /** @type {unknown} */
    const trace = JSON.parse(raw);
    if (trace === null) throw new Error(`File trace is null: ${nftPath}`);
    const parsed = fileTraceSchema.safeParse(trace).data;
    if (!parsed) continue;
    const nftDir = path.dirname(nftPath);
    /** @type {Set<string>} */
    const escapedPkgs = new Set();

    const rewritten = [];
    for (const tracedPath of parsed.files) {
      if (typeof tracedPath !== "string")
        throw new TypeError(`File trace contains a non-string path: ${nftPath}`);
      const absSource = path.resolve(nftDir, tracedPath);
      const relToProject = path.relative(projectRoot, absSource);
      if (!relToProject.startsWith("..") && !path.isAbsolute(relToProject)) {
        rewritten.push(tracedPath);
        continue;
      }
      const match = toPosixPath(absSource).match(ESCAPED_NODE_MODULE_PATTERN);
      if (!match) {
        rewritten.push(tracedPath);
        continue;
      }
      const [, nodeModulesDir, pkgName, subPath] = match;
      if (nodeModulesDir === undefined || pkgName === undefined) {
        throw new Error(`Missing package capture for traced path: ${absSource}`);
      }
      if (pkgName === "sharp" || pkgName.startsWith("@img/sharp")) {
        continue;
      }
      const srcPkgDir = path.join(nodeModulesDir, pkgName);
      const standalonePkgDir = path.join(standaloneModulesDir, pkgName);
      if (!copyDereferencedPackage(srcPkgDir, standalonePkgDir) && subPath) {
        ensureRealStandaloneFile(absSource, path.join(standalonePkgDir, subPath));
        ensureRealStandaloneFile(
          path.join(srcPkgDir, "package.json"),
          path.join(standalonePkgDir, "package.json"),
        );
      }
      escapedPkgs.add(pkgName);
      const localTarget = subPath
        ? path.join(projectRoot, "node_modules", pkgName, subPath)
        : path.join(projectRoot, "node_modules", pkgName);
      rewritten.push(path.posix.relative(toPosixPath(nftDir), toPosixPath(localTarget)));
    }

    const standaloneNextPkgDir = path.join(standaloneModulesDir, "next");
    if (
      path.dirname(nftPath) === dotNextDir &&
      path.basename(nftPath) === NEXT_SERVER_NFT_NAME &&
      existsSync(standaloneNextPkgDir)
    ) {
      for (const pkgName of new Set(["next", ...escapedPkgs, ...runtimeDeps])) {
        const pkgDir = path.join(standaloneModulesDir, pkgName);
        const excludedPrefixes =
          pkgName === "next" ? NEXT_EXCLUDED_REL_PREFIXES : DEPENDENCY_EXCLUDED_REL_PREFIXES;
        rewritten.push(...collectPackageRuntimeEntries(pkgDir, pkgName, excludedPrefixes));
      }
    }

    const routeJsPath = nftPath.replace(/\.nft\.json$/, "");
    if (
      existsSync(routeJsPath) &&
      readFileSync(routeJsPath, "utf8").includes("next/dist/compiled/@vercel/og/index.node.js")
    ) {
      for (const ogAsset of [
        "index.node.js",
        "index.edge.js",
        "resvg.wasm",
        "yoga.wasm",
        "Geist-Regular.ttf",
      ]) {
        const assetPath = path.join(
          projectRoot,
          "node_modules",
          "next",
          "dist",
          "compiled",
          "@vercel",
          "og",
          ogAsset,
        );
        if (existsSync(assetPath)) {
          rewritten.push(path.posix.relative(toPosixPath(nftDir), toPosixPath(assetPath)));
        }
      }
    }

    const updatedJson = JSON.stringify({ ...parsed, files: [...new Set(rewritten)] });
    if (updatedJson !== raw) {
      writeFileSync(nftPath, updatedJson, "utf8");
    }
  }

  const patchedSharp = patchStandaloneNextSharpRequire(standaloneModulesDir);

  const standaloneOgDist = path.join(standaloneModulesDir, "@vercel", "og", "dist");
  if (existsSync(standaloneOgDist)) {
    const hbWasmSrc = resolveHarfBuzzWasmPath(projectRoot);
    if (hbWasmSrc) {
      ensureRealStandaloneFile(hbWasmSrc, path.join(standaloneOgDist, "hb.wasm"));
    }
  }

  const standaloneSharpDir = path.join(standaloneModulesDir, "sharp");
  if (lstatSync(standaloneSharpDir, { throwIfNoEntry: false })) {
    rmSync(standaloneSharpDir, { force: true, recursive: true });
  }

  console.log(
    `[Prepare OpenNext Standalone] Materialized standalone modules (sharp require patched: ${patchedSharp})`,
  );
}

/** @param {string} projectRoot */
function prepareExternalizedWorkerHandler(projectRoot) {
  const handlerPath = path.resolve(projectRoot, DEFAULT_HANDLER_RELATIVE_PATH);
  const source = readFileSync(handlerPath, "utf8");
  const handlerDir = path.dirname(handlerPath);
  /** @type {Map<string, Buffer>} */
  const copiedByBase = new Map();
  const copiedFiles = [];

  const withExternalWasm = source.replace(
    WASM_MODULE_IMPORT_PATTERN,
    (
      _match,
      /** @type {string} */ whitespace,
      /** @type {string} */ quote,
      /** @type {string} */ specifier,
    ) => {
      const resolvedSrc = path.isAbsolute(specifier)
        ? specifier
        : path.resolve(handlerDir, specifier);
      let effectiveSrc = resolvedSrc;
      if (!existsSync(effectiveSrc) && path.basename(effectiveSrc) === "hb.wasm") {
        effectiveSrc = resolveHarfBuzzWasmPath(projectRoot) ?? effectiveSrc;
      }
      if (!existsSync(effectiveSrc)) {
        throw new Error(`Missing WASM module referenced by handler.mjs: ${resolvedSrc}`);
      }
      const base = path.basename(effectiveSrc);
      const dest = path.join(handlerDir, base);
      const priorBytes = copiedByBase.get(base);
      const srcBytes = readFileSync(effectiveSrc);
      if (priorBytes !== undefined) {
        if (!priorBytes.equals(srcBytes)) {
          throw new Error(`Conflicting WASM module basename '${base}' from ${effectiveSrc}`);
        }
      } else {
        copiedByBase.set(base, srcBytes);
        if (path.resolve(effectiveSrc) !== path.resolve(dest)) {
          copyFileSync(effectiveSrc, dest);
          copiedFiles.push(dest);
        }
      }
      return `from${whitespace}${quote}./${base}${quote}`;
    },
  );

  const withExternalBin = withExternalWasm.replace(
    BIN_MODULE_IMPORT_PATTERN,
    (_match, /** @type {string} */ quote, /** @type {string} */ specifier) => {
      const resolvedSrc = path.isAbsolute(specifier)
        ? specifier
        : path.resolve(handlerDir, specifier);
      if (!existsSync(resolvedSrc)) {
        throw new Error(`Missing Data (.bin) module referenced by handler.mjs: ${resolvedSrc}`);
      }
      const base = path.basename(resolvedSrc);
      const dest = path.join(handlerDir, base);
      if (path.resolve(resolvedSrc) !== path.resolve(dest)) {
        copyFileSync(resolvedSrc, dest);
        copiedFiles.push(dest);
      }
      return `import(${quote}./${base}${quote})`;
    },
  );

  const needsCreateRequire = !withExternalBin.includes(CREATE_REQUIRE_MARKER);
  const output = needsCreateRequire
    ? `${CREATE_REQUIRE_BANNER}\n${withExternalBin}`
    : withExternalBin;

  if (output !== source) {
    writeFileSync(handlerPath, output, "utf8");
  }
  const openNextWorkerPath = path.resolve(projectRoot, ".open-next/worker.js");
  const innerWorkerPath = path.resolve(projectRoot, ".open-next/opennext-worker.js");
  if (existsSync(openNextWorkerPath) && !existsSync(innerWorkerPath)) {
    const existingEntry = readFileSync(openNextWorkerPath, "utf8");
    if (!existingEntry.includes("routeWithOriginPlacement")) {
      writeFileSync(innerWorkerPath, existingEntry, "utf8");
      for (const moduleName of ["worker-placement.mjs", "worker-edge-cache.mjs"]) {
        copyFileSync(
          path.resolve(projectRoot, "src/lib", moduleName),
          path.resolve(projectRoot, ".open-next", moduleName),
        );
      }
      const wrapperSource = [
        'import inner from "./opennext-worker.js";',
        'import { routeWithOriginPlacement } from "./worker-placement.mjs";',
        'import { withEdgeCachePolicy } from "./worker-edge-cache.mjs";',
        'export * from "./opennext-worker.js";',
        "export default {",
        "  async fetch(request, env, ctx) {",
        "    const response = await routeWithOriginPlacement(request, env, ctx, inner);",
        "    return withEdgeCachePolicy(request, response, env);",
        "  },",
        "};",
        "",
      ].join("\n");
      writeFileSync(openNextWorkerPath, wrapperSource, "utf8");
    }
  }
  console.log(
    `[Prepare OpenNext Handler] Externalized handler prepared (wasm copied: ${copiedFiles.length}, createRequire injected: ${needsCreateRequire})`,
  );
}

const stage = process.argv[2];
if (stage === "--stage=handler") {
  prepareExternalizedWorkerHandler(process.cwd());
} else {
  prepareStandalone(process.cwd());
}
