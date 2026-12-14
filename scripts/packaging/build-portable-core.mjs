#!/usr/bin/env node
/**
 * Karta Portable-Node Runtime Packager (Architecture v6.1 §8 & §10).
 *
 * Stages a self-contained portable Node.js runtime folder (`dist/portable-core/`):
 *   - node.exe
 *   - core.mjs (esbuild ESM bundle of packages/core/src/cli.ts + workspace TS packages)
 *   - package.json (ESM package marker)
 *   - node_modules/playwright-core/ (externalized side-by-side; drives system Edge)
 *   - native/karta-native.node (side-by-side napi-rs addon)
 *   - native/karta-native-host.exe (side-by-side Rust native host)
 *   - config.default.yaml (strictly local-only default)
 *   - recipes/ (built-in recipes)
 *   - bundle-manifest.json (version, Node version, tier defaults, SHA-256 checksums)
 *
 * IMPORTANT (§8): NEVER uses Node SEA (Single Executable Application). Native
 * addons (.node) and side-by-side binaries must live next to `node.exe` so Windows
 * AV/SmartScreen does not flag `%TEMP%` extraction.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import moduleApi, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");
export const DEFAULT_OUT_DIR = path.join(DEFAULT_REPO_ROOT, "dist", "portable-core");

const CLOUD_KEY_ENV_VARS = [
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GEMINI_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "LITELLM_KEY",
];

const WORKSPACE_PACKAGE_ENTRIES = {
  "@anvikta-labs/karta-shared": "packages/shared/src/index.ts",
  "@anvikta-labs/karta-brain": "packages/brain/src/index.ts",
  "@anvikta-labs/karta-drivers": "packages/drivers/src/index.ts",
  "@anvikta-labs/karta-voice-nlu": "packages/voice-nlu/src/index.ts",
  "@anvikta-labs/karta-gateway": "packages/gateway/src/index.ts",
  "@anvikta-labs/karta-core": "packages/core/src/index.ts",
};

const TIER_DEFAULTS = Object.freeze({
  lite: {
    maxTotalRamGb: 10.5,
    minFreeRamForStandardGb: 4.5,
    ctxSize: 8192,
    fast: "local:lfm3-1.7b",
    planner: "local:lfm3-1.7b",
    vision: "ask-user",
    keepResidentRoles: ["fast"],
    idleUnloadSeconds: 120,
    closeWebViewOnTrayMinimize: true,
  },
  standard: {
    minTotalRamGb: 12,
    ctxSize: 16384,
    fast: "local:lfm3-1.7b-q8",
    planner: "local:gemma-4-e2b",
    vision: "local:gemma-4-e2b",
    keepResidentRoles: ["fast"],
    idleUnloadSeconds: 120,
    closeWebViewOnTrayMinimize: true,
  },
  gpu: {
    minVramGb: 4,
    ctxSize: 16384,
    fast: "local:lfm3-1.7b-q8",
    planner: "local:gemma-4-e2b",
    vision: "local:gemma-4-e2b",
    keepResidentRoles: ["fast"],
    idleUnloadSeconds: 120,
    gpuOffload: true,
    closeWebViewOnTrayMinimize: true,
  },
});

/**
 * Resolves the `esbuild` JS API from workspace `node_modules` (including pnpm's
 * hoisted/nested `.pnpm/esbuild@*` store installed alongside `tsx`/`vitest`).
 */
export async function resolveEsbuild(repoRoot = DEFAULT_REPO_ROOT) {
  const req = createRequire(path.join(repoRoot, "package.json"));

  try {
    const resolved = req.resolve("esbuild");
    return await import(pathToFileURL(resolved).href);
  } catch {
    // Fall through to tsx / .pnpm discovery.
  }

  try {
    const tsxPath = req.resolve("tsx");
    const tsxReq = createRequire(tsxPath);
    const esbuildPath = tsxReq.resolve("esbuild");
    return await import(pathToFileURL(esbuildPath).href);
  } catch {
    // Fall through to .pnpm scan.
  }

  const pnpmDir = path.join(repoRoot, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmDir)) {
    const entries = fs
      .readdirSync(pnpmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("esbuild@"))
      .map((d) => d.name)
      .sort()
      .reverse();

    for (const dirName of entries) {
      const candidate = path.join(pnpmDir, dirName, "node_modules", "esbuild", "lib", "main.js");
      if (fs.existsSync(candidate)) {
        return await import(pathToFileURL(candidate).href);
      }
    }
  }

  throw new Error(
    `Could not locate 'esbuild' in "${repoRoot}/node_modules". Run 'pnpm install' first.`,
  );
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return {
    sha256: hash.digest("hex"),
    size: data.length,
  };
}

function walkFilesSorted(rootDir, baseDir = rootDir) {
  const results = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFilesSorted(fullPath, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, fullPath).split(path.sep).join("/");
      results.push({ relPath: rel, fullPath });
    }
  }
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function copyDirectoryDereferenced(srcDir, destDir) {
  const realSrc = fs.realpathSync(srcDir);
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(realSrc, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(realSrc, entry.name);
    const destPath = path.join(destDir, entry.name);
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) {
      copyDirectoryDereferenced(srcPath, destPath);
    } else if (stat.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function locatePlaywrightCoreDir(repoRoot) {
  const candidates = [
    path.join(repoRoot, "packages", "drivers", "node_modules", "playwright-core"),
    path.join(repoRoot, "node_modules", "playwright-core"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return fs.realpathSync(candidate);
    }
  }

  const pnpmDir = path.join(repoRoot, "node_modules", ".pnpm");
  if (fs.existsSync(pnpmDir)) {
    const entries = fs
      .readdirSync(pnpmDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith("playwright-core@"))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const dirName of entries) {
      const candidate = path.join(pnpmDir, dirName, "node_modules", "playwright-core");
      if (fs.existsSync(path.join(candidate, "package.json"))) {
        return fs.realpathSync(candidate);
      }
    }
  }

  return null;
}

function locateNativeAddon(repoRoot) {
  const candidates = [
    path.join(repoRoot, "native", "addon", "karta-native.node"),
    path.join(repoRoot, "target", "release", "karta_native_addon.dll"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function locateNativeHost(repoRoot) {
  const candidates = [
    path.join(repoRoot, "target", "release", "karta-native-host.exe"),
    path.join(repoRoot, "target", "debug", "karta-native-host.exe"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function assertLocalOnlyDefaultConfig(yamlContent, sourcePath) {
  const activeLines = yamlContent
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, "").trim())
    .filter((line) => line.length > 0);

  const cloudProviderRegex =
    /^(fast|planner|vision|asr_fallback)\s*:\s*(google|deepseek|openai|anthropic|mistral|groq|xai|openrouter|litellm):/i;
  for (const line of activeLines) {
    if (cloudProviderRegex.test(line)) {
      throw new Error(
        `Refusing to stage "${sourcePath}": active cloud model line detected ("${line}"). Shipped default config must be strictly local-only (§2.2).`,
      );
    }
  }
}

function createWorkspaceResolvePlugin(repoRoot) {
  return {
    name: "karta-workspace-src-resolve",
    setup(build) {
      const filter = /^@anvikta-labs\/karta-(shared|brain|drivers|voice-nlu|gateway|core)$/;
      build.onResolve({ filter }, (args) => {
        const relEntry = WORKSPACE_PACKAGE_ENTRIES[args.path];
        if (!relEntry) return null;
        const absEntry = path.join(repoRoot, relEntry);
        if (fs.existsSync(absEntry)) {
          return { path: absEntry };
        }
        return null;
      });
    },
  };
}

function buildEntryWrapperSource(version) {
  return `import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli.js";

export const PORTABLE_BUNDLE_INFO = Object.freeze({
  name: "karta",
  version: ${JSON.stringify(version)},
  portableNode: true,
  nodeSea: false,
});

function configurePortableRuntimeEnv() {
  const bundleDir = path.dirname(fileURLToPath(import.meta.url));
  if (!process.env["KARTA_PORTABLE_ROOT"]) {
    process.env["KARTA_PORTABLE_ROOT"] = bundleDir;
  }
  const nativeAddon = path.join(bundleDir, "native", "karta-native.node");
  if (!process.env["KARTA_NATIVE_ADDON_PATH"] && fs.existsSync(nativeAddon)) {
    process.env["KARTA_NATIVE_ADDON_PATH"] = nativeAddon;
  }
  const nativeHost = path.join(bundleDir, "native", "karta-native-host.exe");
  if (!process.env["KARTA_NATIVE_HOST_PATH"] && fs.existsSync(nativeHost)) {
    process.env["KARTA_NATIVE_HOST_PATH"] = nativeHost;
  }
  const recipesDir = path.join(bundleDir, "recipes");
  if (!process.env["KARTA_RECIPES_DIR"] && fs.existsSync(recipesDir)) {
    process.env["KARTA_RECIPES_DIR"] = recipesDir;
  }
  return bundleDir;
}

export { runCli };

const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfFile = path.resolve(fileURLToPath(import.meta.url));
const isDirectRun =
  entryArg.length > 0 && entryArg.toLowerCase() === selfFile.toLowerCase();

if (isDirectRun) {
  configurePortableRuntimeEnv();
  const cliArgs = process.argv.slice(2);
  if (
    cliArgs.length === 1 &&
    (cliArgs[0] === "--version" || cliArgs[0] === "-v" || cliArgs[0] === "version")
  ) {
    console.log(
      \`karta \${PORTABLE_BUNDLE_INFO.version} (portable-node \${process.version})\`,
    );
    process.exitCode = 0;
  } else {
    runCli(cliArgs)
      .then((code) => {
        process.exitCode = code;
      })
      .catch((err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      });
  }
}
`;
}

/**
 * Stages the portable-Node Karta Core runtime directory and writes
 * `bundle-manifest.json` with SHA-256 checksums for every staged file.
 */
export async function buildPortableCore(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const outDir = path.resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const nodeExeSource = path.resolve(options.nodeExePath ?? process.execPath);
  const strictNative = Boolean(options.strictNative);

  if (!fs.existsSync(nodeExeSource) || !fs.statSync(nodeExeSource).isFile()) {
    throw new Error(`Node runtime executable not found: "${nodeExeSource}"`);
  }

  const rootPkgPath = path.join(repoRoot, "package.json");
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
  const version = typeof rootPkg.version === "string" ? rootPkg.version : "0.0.1";

  // Clean and recreate staging directory.
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.join(outDir, "native"), { recursive: true });

  // Copy portable Node.js executable (NEVER Node SEA — §8).
  const stagedNodeExeName = process.platform === "win32" ? "node.exe" : path.basename(nodeExeSource);
  const stagedNodeExePath = path.join(outDir, stagedNodeExeName);
  fs.copyFileSync(nodeExeSource, stagedNodeExePath);

  const nodeVersion = execFileSync(stagedNodeExePath, ["--version"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  }).trim();

  const esbuild = await resolveEsbuild(repoRoot);
  const builtinExternals = new Set();
  for (const mod of moduleApi.builtinModules) {
    builtinExternals.add(mod);
    if (!mod.startsWith("node:")) {
      builtinExternals.add(`node:${mod}`);
    }
  }
  builtinExternals.add("node:sqlite");

  const coreMjsPath = path.join(outDir, "core.mjs");
  const bundleResult = await esbuild.build({
    stdin: {
      contents: buildEntryWrapperSource(version),
      resolveDir: path.join(repoRoot, "packages", "core", "src"),
      sourcefile: "portable-core-entry.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    outfile: coreMjsPath,
    sourcemap: false,
    minify: false,
    treeShaking: true,
    metafile: true,
    banner: {
      js: [
        'import { createRequire as __kartaBundleCreateRequire } from "node:module";',
        "const require = __kartaBundleCreateRequire(import.meta.url);",
      ].join("\n"),
    },
    external: [
      ...builtinExternals,
      "playwright-core",
      "playwright-core/*",
      "*.node",
    ],
    plugins: [createWorkspaceResolvePlugin(repoRoot)],
    logLevel: "warning",
  });

  if (bundleResult.errors && bundleResult.errors.length > 0) {
    throw new Error(
      `esbuild failed with ${bundleResult.errors.length} error(s): ${bundleResult.errors[0]?.text ?? "unknown"}`,
    );
  }

  const stagedPackageJson = {
    name: "karta-portable-core",
    version,
    private: true,
    license: "Apache-2.0",
    type: "module",
    main: "./core.mjs",
    kartaRuntime: {
      portableNode: true,
      nodeSea: false,
    },
  };
  fs.writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify(stagedPackageJson, null, 2)}\n`,
    "utf8",
  );

  // Stage externalized playwright-core side-by-side (zero bundled Chromium — drives system Edge).
  const externalsStaged = [];
  const playwrightDir = locatePlaywrightCoreDir(repoRoot);
  if (playwrightDir) {
    const destPlaywright = path.join(outDir, "node_modules", "playwright-core");
    copyDirectoryDereferenced(playwrightDir, destPlaywright);
    externalsStaged.push("playwright-core");
  }

  const nativeAddonSrc = locateNativeAddon(repoRoot);
  let addonStaged = false;
  if (nativeAddonSrc) {
    fs.copyFileSync(nativeAddonSrc, path.join(outDir, "native", "karta-native.node"));
    addonStaged = true;
  } else if (strictNative) {
    throw new Error(
      "Missing native addon: native/addon/karta-native.node (pass without --strict-native to allow staging without native binaries).",
    );
  }

  const nativeHostSrc = locateNativeHost(repoRoot);
  let hostStaged = false;
  if (nativeHostSrc) {
    fs.copyFileSync(nativeHostSrc, path.join(outDir, "native", "karta-native-host.exe"));
    hostStaged = true;
  } else if (strictNative) {
    throw new Error(
      "Missing native host: target/release/karta-native-host.exe or target/debug/karta-native-host.exe.",
    );
  }

  const defaultConfigSrc = path.join(repoRoot, "config.default.yaml");
  if (!fs.existsSync(defaultConfigSrc)) {
    throw new Error(`Missing config.default.yaml at "${defaultConfigSrc}".`);
  }
  const defaultConfigRaw = fs.readFileSync(defaultConfigSrc, "utf8");
  assertLocalOnlyDefaultConfig(defaultConfigRaw, defaultConfigSrc);
  fs.writeFileSync(path.join(outDir, "config.default.yaml"), defaultConfigRaw, "utf8");

  const recipesSrc = path.join(repoRoot, "recipes");
  let stagedRecipesCount = 0;
  if (fs.existsSync(recipesSrc)) {
    const recipesDest = path.join(outDir, "recipes");
    copyDirectoryDereferenced(recipesSrc, recipesDest);
    stagedRecipesCount = walkFilesSorted(recipesDest).filter((f) =>
      f.relPath.endsWith(".json"),
    ).length;
  }

  const allFiles = walkFilesSorted(outDir).filter(
    (entry) => entry.relPath !== "bundle-manifest.json",
  );

  let totalBytes = 0;
  const fileChecksums = allFiles.map((entry) => {
    const { sha256, size } = sha256File(entry.fullPath);
    totalBytes += size;
    return {
      path: entry.relPath,
      size,
      sha256,
    };
  });

  const manifest = {
    schemaVersion: 1,
    name: "karta-portable-core",
    version,
    builtAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion,
    portableNode: true,
    nodeSea: false,
    entrypoint: "core.mjs",
    runtimeExecutable: stagedNodeExeName,
    tierDefaults: TIER_DEFAULTS,
    externals: externalsStaged,
    nativeBinaries: {
      addon: {
        staged: addonStaged,
        relativePath: "native/karta-native.node",
        source: nativeAddonSrc ? path.relative(repoRoot, nativeAddonSrc).split(path.sep).join("/") : null,
      },
      host: {
        staged: hostStaged,
        relativePath: "native/karta-native-host.exe",
        source: nativeHostSrc ? path.relative(repoRoot, nativeHostSrc).split(path.sep).join("/") : null,
      },
    },
    recipesCount: stagedRecipesCount,
    totalFiles: fileChecksums.length,
    totalBytes,
    files: fileChecksums,
  };

  const manifestPath = path.join(outDir, "bundle-manifest.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    outDir,
    manifestPath,
    manifest,
  };
}

/**
 * Validates `bundle-manifest.json` structure, anti-Node-SEA invariant, and
 * SHA-256 checksums for every file inside `outDir`.
 */
export function verifyBundleManifest(outDir = DEFAULT_OUT_DIR) {
  const resolvedOut = path.resolve(outDir);
  const manifestPath = path.join(resolvedOut, "bundle-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`bundle-manifest.json not found in "${resolvedOut}".`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.portableNode !== true || manifest.nodeSea !== false) {
    throw new Error(
      `Invalid bundle manifest flags: expected portableNode=true, nodeSea=false (got portableNode=${manifest.portableNode}, nodeSea=${manifest.nodeSea}).`,
    );
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("bundle-manifest.json has no file entries.");
  }

  // Ensure no Node SEA config leaked into the portable directory.
  if (fs.existsSync(path.join(resolvedOut, "sea-config.json"))) {
    throw new Error("Forbidden Node SEA artifact detected: sea-config.json must not exist (§8).");
  }

  const manifestMap = new Map();
  for (const entry of manifest.files) {
    if (!entry.path || typeof entry.sha256 !== "string" || entry.sha256.length !== 64) {
      throw new Error(`Malformed manifest entry: ${JSON.stringify(entry)}`);
    }
    const targetPath = path.join(resolvedOut, entry.path);
    if (!fs.existsSync(targetPath)) {
      throw new Error(`Staged file missing on disk: "${entry.path}"`);
    }
    const actual = sha256File(targetPath);
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
      throw new Error(
        `SHA-256 mismatch for "${entry.path}": expected ${entry.sha256} (${entry.size}B), got ${actual.sha256} (${actual.size}B).`,
      );
    }
    manifestMap.set(entry.path, entry);
  }

  // Check for unexpected untracked files.
  const diskFiles = walkFilesSorted(resolvedOut).filter(
    (entry) => entry.relPath !== "bundle-manifest.json",
  );
  const untracked = diskFiles
    .map((f) => f.relPath)
    .filter((rel) => !manifestMap.has(rel));
  if (untracked.length > 0) {
    throw new Error(`Untracked file(s) present in portable bundle: ${untracked.join(", ")}`);
  }

  return {
    verifiedFiles: manifest.files.length,
    manifest,
  };
}

/**
 * Boots the staged `node.exe core.mjs` inside an isolated temporary `APPDATA`
 * with ZERO cloud API keys to prove the portable bundle works standalone.
 */
export function verifyPortableCore(outDir = DEFAULT_OUT_DIR) {
  const resolvedOut = path.resolve(outDir);
  const { verifiedFiles, manifest } = verifyBundleManifest(resolvedOut);

  const nodeExe = path.join(resolvedOut, manifest.runtimeExecutable);
  const coreMjs = path.join(resolvedOut, manifest.entrypoint);
  if (!fs.existsSync(nodeExe)) {
    throw new Error(`Missing staged Node executable: "${nodeExe}"`);
  }
  if (!fs.existsSync(coreMjs)) {
    throw new Error(`Missing staged core.mjs bundle: "${coreMjs}"`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "karta-portable-verify-"));
  const isolatedAppData = path.join(tempRoot, "AppData", "Roaming");
  const isolatedLocalAppData = path.join(tempRoot, "AppData", "Local");
  const isolatedXdg = path.join(tempRoot, "xdg-config");
  fs.mkdirSync(isolatedAppData, { recursive: true });
  fs.mkdirSync(isolatedLocalAppData, { recursive: true });
  fs.mkdirSync(isolatedXdg, { recursive: true });

  const isolatedEnv = { ...process.env };
  for (const keyVar of CLOUD_KEY_ENV_VARS) {
    delete isolatedEnv[keyVar];
  }
  // Ensure portable bundle discovers its OWN side-by-side native binaries, not dev env overrides.
  delete isolatedEnv["KARTA_NATIVE_ADDON_PATH"];
  delete isolatedEnv["KARTA_NATIVE_HOST_PATH"];
  delete isolatedEnv["KARTA_PORTABLE_ROOT"];
  isolatedEnv["APPDATA"] = isolatedAppData;
  isolatedEnv["LOCALAPPDATA"] = isolatedLocalAppData;
  isolatedEnv["XDG_CONFIG_HOME"] = isolatedXdg;

  const runCore = (args) =>
    execFileSync(nodeExe, [coreMjs, ...args], {
      cwd: resolvedOut,
      env: isolatedEnv,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    });

  const checks = [];

  try {
    const versionOut = runCore(["--version"]).trim();
    if (!versionOut.includes("karta") || !versionOut.includes("portable-node")) {
      throw new Error(`Unexpected --version output: "${versionOut}"`);
    }
    checks.push({ check: "version", ok: true, output: versionOut });

    const modelsOut = runCore(["models", "list"]);
    if (!modelsOut.includes("lfm3-1.7b") || !modelsOut.includes("LFM Open License")) {
      throw new Error("models list output did not include expected LFM3-1.7B + licence badge.");
    }
    checks.push({ check: "models_list", ok: true });

    // init --yes writes local-only config.yaml into isolated temp APPDATA (never real %APPDATA%).
    const initOut = runCore(["init", "--yes"]).trim();
    const expectedConfigPath = path.join(
      process.platform === "win32" ? isolatedAppData : isolatedXdg,
      process.platform === "win32" ? "Karta" : "karta",
      "config.yaml",
    );
    if (!fs.existsSync(expectedConfigPath)) {
      throw new Error(`init --yes did not create isolated config.yaml at "${expectedConfigPath}".`);
    }
    const generatedConfig = fs.readFileSync(expectedConfigPath, "utf8");
    assertLocalOnlyDefaultConfig(generatedConfig, expectedConfigPath);
    checks.push({ check: "init_isolated_config", ok: true, output: initOut });

    const brainStatusOut = runCore(["brain", "status"]);
    if (!brainStatusOut.toLowerCase().includes("local")) {
      throw new Error(`Unexpected brain status output: "${brainStatusOut}"`);
    }
    checks.push({ check: "brain_status_zero_keys", ok: true });

    const tierOut = runCore(["tier", "--json"]);
    const tierJson = JSON.parse(tierOut);
    if (
      !["lite", "standard", "gpu"].includes(tierJson.effectiveTier) ||
      typeof tierJson.recommendedCtxSize !== "number"
    ) {
      throw new Error(`Unexpected tier --json output: ${tierOut}`);
    }
    checks.push({
      check: "tier_detect_json",
      ok: true,
      output: `${tierJson.effectiveTier} (ctx=${tierJson.recommendedCtxSize})`,
    });

    if (manifest.externals.includes("playwright-core")) {
      const pwOut = execFileSync(
        nodeExe,
        [
          "--input-type=module",
          "-e",
          'import * as pw from "playwright-core"; console.log(typeof pw.chromium.launchPersistentContext);',
        ],
        {
          cwd: resolvedOut,
          env: isolatedEnv,
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
        },
      ).trim();
      if (pwOut !== "function") {
        throw new Error(`Externalized playwright-core failed to resolve cleanly (got "${pwOut}").`);
      }
      checks.push({ check: "playwright_core_external", ok: true });
    }

    if (manifest.nativeBinaries?.addon?.staged) {
      const addonCheckOut = execFileSync(
        nodeExe,
        [
          "-e",
          'const addon = require("./native/karta-native.node"); console.log(Object.keys(addon).length);',
        ],
        {
          cwd: resolvedOut,
          env: isolatedEnv,
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000,
        },
      ).trim();
      const exportCount = Number.parseInt(addonCheckOut, 10);
      if (!Number.isFinite(exportCount) || exportCount <= 0) {
        throw new Error(`Staged native/karta-native.node exported 0 symbols.`);
      }
      checks.push({ check: "native_addon_load", ok: true, exportCount });
    }

    return {
      ok: true,
      outDir: resolvedOut,
      verifiedFiles,
      checks,
    };
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    outDir: DEFAULT_OUT_DIR,
    nodeExePath: process.execPath,
    verify: false,
    verifyOnly: false,
    strictNative: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--verify") {
      opts.verify = true;
    } else if (arg === "--verify-only") {
      opts.verifyOnly = true;
    } else if (arg === "--strict-native") {
      opts.strictNative = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--out" && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      opts.outDir = path.resolve(arg.slice("--out=".length));
    } else if (arg === "--node-exe" && argv[i + 1]) {
      opts.nodeExePath = path.resolve(argv[++i]);
    } else if (arg.startsWith("--node-exe=")) {
      opts.nodeExePath = path.resolve(arg.slice("--node-exe=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: node scripts/packaging/build-portable-core.mjs [options]

Options:
  --out <dir>        Output directory (default: dist/portable-core)
  --node-exe <path>  Path to portable node.exe to stage (default: process.execPath)
  --verify           Run isolated zero-key verification after staging
  --verify-only      Verify an existing staged bundle without rebuilding
  --strict-native    Fail if native/karta-native.node or karta-native-host.exe is missing
  --json             Output structured JSON summary
`);
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isMain) {
  (async () => {
    const opts = parseCliArgs(process.argv.slice(2));
    let buildResult = null;
    if (!opts.verifyOnly) {
      buildResult = await buildPortableCore({
        repoRoot: DEFAULT_REPO_ROOT,
        outDir: opts.outDir,
        nodeExePath: opts.nodeExePath,
        strictNative: opts.strictNative,
      });
    }

    let verifyResult = null;
    if (opts.verify || opts.verifyOnly) {
      verifyResult = verifyPortableCore(opts.outDir);
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            outDir: opts.outDir,
            build: buildResult
              ? {
                  version: buildResult.manifest.version,
                  nodeVersion: buildResult.manifest.nodeVersion,
                  portableNode: buildResult.manifest.portableNode,
                  nodeSea: buildResult.manifest.nodeSea,
                  totalFiles: buildResult.manifest.totalFiles,
                  totalBytes: buildResult.manifest.totalBytes,
                  nativeBinaries: buildResult.manifest.nativeBinaries,
                  recipesCount: buildResult.manifest.recipesCount,
                  externals: buildResult.manifest.externals,
                }
              : null,
            verify: verifyResult,
          },
          null,
          2,
        ),
      );
    } else {
      if (buildResult) {
        const m = buildResult.manifest;
        console.log(`Staged portable Karta Core -> ${buildResult.outDir}`);
        console.log(
          `  Runtime:   ${m.runtimeExecutable} (${m.nodeVersion}) [portableNode=${m.portableNode}, nodeSea=${m.nodeSea}]`,
        );
        console.log(
          `  Native:    addon=${m.nativeBinaries.addon.staged ? "staged" : "missing"}, host=${m.nativeBinaries.host.staged ? "staged" : "missing"}`,
        );
        console.log(
          `  Files:     ${m.totalFiles} files (${(m.totalBytes / (1024 * 1024)).toFixed(2)} MB), recipes=${m.recipesCount}`,
        );
        console.log(`  Manifest:  ${buildResult.manifestPath}`);
      }
      if (verifyResult) {
        console.log(
          `Verified portable Karta Core (${verifyResult.verifiedFiles} SHA-256 checksums + ${verifyResult.checks.length} isolated zero-key checks PASSED):`,
        );
        for (const c of verifyResult.checks) {
          console.log(`  [PASS] ${c.check}${c.output ? ` -> ${c.output}` : ""}`);
        }
      }
    }
  })().catch((err) => {
    console.error(`build-portable-core failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
