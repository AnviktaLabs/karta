import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  getDefaultBinDir,
  getDefaultModelsDir,
  isSafeRelativeModelFilename,
  isStrictLoopbackUrl,
  resolveEffectiveCtxSize,
  resolveHardwareProfile,
  type ConfigTrust,
  type HardwareProfile,
  type LocalConfig,
} from "@anvikta-labs/karta-shared";

export interface FindLlamaBinaryOptions {
  binaryPathOverride?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function stripSurroundingQuotes(raw: string): string {
  return raw.trim().replace(/^"+|"+$/g, "").trim();
}

function isAbsolutePathForPlatform(candidate: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(candidate) || /^\\\\[^\\]+[\\/][^\\]+/.test(candidate);
  }
  return path.posix.isAbsolute(candidate);
}

function findWinGetLlamaServer(localAppData: string, exeName: string): string | undefined {
  const wingetLink = path.win32.join(localAppData, "Microsoft", "WinGet", "Links", exeName);
  if (isExistingFile(wingetLink)) {
    return wingetLink;
  }

  const wingetPackages = path.win32.join(localAppData, "Microsoft", "WinGet", "Packages");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(wingetPackages, { withFileTypes: true });
  } catch {
    return undefined;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.toLowerCase().startsWith("ggml.llamacpp")) {
      continue;
    }
    const pkgRoot = path.win32.join(wingetPackages, entry.name);
    const direct = path.win32.join(pkgRoot, exeName);
    if (isExistingFile(direct)) return direct;

    try {
      for (const sub of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const nested = path.win32.join(pkgRoot, sub.name, exeName);
        if (isExistingFile(nested)) return nested;
      }
    } catch {
      // Ignore unreadable WinGet package subdirectories.
    }
  }
  return undefined;
}

/**
 * Finds an installed `llama-server` executable without requiring a shell restart
 * after installation. Checks explicit override, `KARTA_LLAMA_SERVER_BIN`,
 * `%APPDATA%\Karta\bin`, WinGet's Links/Packages folders on Windows, and `PATH`.
 */
export function findInstalledLlamaServer(options: FindLlamaBinaryOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const exeName = platform === "win32" ? "llama-server.exe" : "llama-server";

  const override = stripSurroundingQuotes(options.binaryPathOverride ?? "");
  if (override) {
    return isAbsolutePathForPlatform(override, platform) && isExistingFile(override)
      ? override
      : undefined;
  }

  const envBin = stripSurroundingQuotes(env.KARTA_LLAMA_SERVER_BIN ?? "");
  if (envBin && isAbsolutePathForPlatform(envBin, platform) && isExistingFile(envBin)) {
    return envBin;
  }

  const managedBin = pathMod.join(getDefaultBinDir(platform, env), exeName);
  if (isExistingFile(managedBin)) {
    return managedBin;
  }

  if (platform === "win32" && env.LOCALAPPDATA) {
    const wingetBin = findWinGetLlamaServer(env.LOCALAPPDATA, exeName);
    if (wingetBin) return wingetBin;
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  for (const dir of pathVar.split(pathDelimiter)) {
    const cleaned = stripSurroundingQuotes(dir);
    if (!cleaned || !isAbsolutePathForPlatform(cleaned, platform)) continue;
    const candidate = pathMod.join(cleaned, exeName);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export function resolveLlamaServerBinary(options: FindLlamaBinaryOptions = {}): string {
  const platform = options.platform ?? process.platform;
  return (
    findInstalledLlamaServer(options) ??
    (platform === "win32" ? "llama-server.exe" : "llama-server")
  );
}

export interface LlamaServerLaunchPlan {
  binaryPath: string;
  modelPath: string;
  mmprojPath?: string;
  host: string;
  port: number;
  ctxSize: number;
  apiKey: string;
  baseURL: string;
  args: string[];
  /** Environment variables passed to child process (keeps LLAMA_ARG_API_KEY out of argv). */
  env: Record<string, string>;
}

export function findFreeLoopbackPort(host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine free loopback port.")));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export function generatePerLaunchApiKey(): string {
  return `karta-local-${crypto.randomBytes(24).toString("hex")}`;
}

export function buildLlamaServerArgs(params: {
  modelPath: string;
  mmprojPath?: string;
  host?: string;
  port: number;
  ctxSize: number;
  extraArgs?: string[];
}): string[] {
  const args = [
    "--model",
    params.modelPath,
    "--host",
    params.host ?? "127.0.0.1",
    "--port",
    String(params.port),
    "--ctx-size",
    String(params.ctxSize),
    "--jinja",
  ];

  if (params.mmprojPath) {
    args.push("--mmproj", params.mmprojPath);
  }

  if (params.extraArgs?.length) {
    args.push(...params.extraArgs);
  }

  return args;
}

export function resolveLocalModelPaths(
  localConfig: LocalConfig,
  modelAlias?: string,
  configTrust: ConfigTrust = "trusted",
): { modelPath: string; mmprojPath?: string; ctxSizeOverride?: number | "auto" } {
  const defaultModelsDir = getDefaultModelsDir();
  const modelsDir =
    configTrust === "external" ? defaultModelsDir : (localConfig.modelsDir ?? defaultModelsDir);

  const entry =
    modelAlias && Object.hasOwn(localConfig.models, modelAlias)
      ? localConfig.models[modelAlias]
      : undefined;
  const fileName = entry?.file ?? localConfig.model;

  if (configTrust === "external" && !isSafeRelativeModelFilename(fileName)) {
    throw new Error(
      `Refusing non-relative model path "${fileName}" from external config. Use a plain GGUF filename under Karta's models directory.`,
    );
  }
  if (configTrust === "external" && entry?.mmproj && !isSafeRelativeModelFilename(entry.mmproj)) {
    throw new Error(
      `Refusing non-relative mmproj path "${entry.mmproj}" from external config. Use a plain filename under Karta's models directory.`,
    );
  }

  const modelPath = path.isAbsolute(fileName)
    ? fileName
    : path.join(modelsDir, fileName);

  const mmprojPath = entry?.mmproj
    ? path.isAbsolute(entry.mmproj)
      ? entry.mmproj
      : path.join(modelsDir, entry.mmproj)
    : undefined;

  return {
    modelPath,
    mmprojPath,
    ctxSizeOverride: entry?.ctx_size,
  };
}

export interface ManagedLlamaInstance {
  alias: string;
  plan: LlamaServerLaunchPlan;
  process: ChildProcess;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
}

export interface StartedLlamaEndpoint {
  alias: string;
  baseURL: string;
  apiKey?: string;
  managed: boolean;
  ctxSize: number;
}

export interface LlamaServerManagerOptions {
  hardwareProfile?: HardwareProfile;
  configTrust?: ConfigTrust;
  /** Internal/host binary override only (never read from user or external YAML config). */
  binaryPath?: string;
  /** Optional environment override for binary lookup (primarily for testing). */
  env?: NodeJS.ProcessEnv;
  /** Optional platform override for binary lookup (primarily for testing). */
  platform?: NodeJS.Platform;
}

export class LlamaServerManager {
  private readonly instances = new Map<string, ManagedLlamaInstance>();
  private readonly hardwareProfile: HardwareProfile;
  private readonly configTrust: ConfigTrust;
  private readonly binaryPathOverride?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly platform?: NodeJS.Platform;

  constructor(
    private readonly localConfig: LocalConfig,
    hardwareOrOptions?: HardwareProfile | LlamaServerManagerOptions,
  ) {
    if (hardwareOrOptions && "tier" in hardwareOrOptions) {
      this.hardwareProfile = hardwareOrOptions;
      this.configTrust = "trusted";
    } else {
      this.hardwareProfile =
        hardwareOrOptions?.hardwareProfile ?? resolveHardwareProfile("auto");
      this.configTrust = hardwareOrOptions?.configTrust ?? "trusted";
      this.binaryPathOverride = hardwareOrOptions?.binaryPath;
      this.env = hardwareOrOptions?.env;
      this.platform = hardwareOrOptions?.platform;
    }
  }

  async createLaunchPlan(options: {
    modelAlias?: string;
    port?: number;
    apiKey?: string;
    extraArgs?: string[];
  } = {}): Promise<LlamaServerLaunchPlan> {
    const port = options.port ?? (await findFreeLoopbackPort("127.0.0.1"));
    const apiKey = options.apiKey ?? generatePerLaunchApiKey();
    const { modelPath, mmprojPath, ctxSizeOverride } = resolveLocalModelPaths(
      this.localConfig,
      options.modelAlias,
      this.configTrust,
    );
    const ctxSize = resolveEffectiveCtxSize(
      ctxSizeOverride ?? this.localConfig.ctx_size,
      this.hardwareProfile,
    );
    const binaryPath = resolveLlamaServerBinary({
      binaryPathOverride: this.binaryPathOverride,
      env: this.env,
      platform: this.platform,
    });

    const args = buildLlamaServerArgs({
      modelPath,
      mmprojPath,
      host: "127.0.0.1",
      port,
      ctxSize,
      extraArgs: options.extraArgs,
    });

    return {
      binaryPath,
      modelPath,
      mmprojPath,
      host: "127.0.0.1",
      port,
      ctxSize,
      apiKey,
      baseURL: `http://127.0.0.1:${port}/v1`,
      args,
      env: {
        LLAMA_ARG_API_KEY: apiKey,
      },
    };
  }

  async start(options: {
    modelAlias?: string;
    startupTimeoutMs?: number;
    extraArgs?: string[];
  } = {}): Promise<StartedLlamaEndpoint> {
    const alias = options.modelAlias ?? "default";

    if (this.localConfig.baseURL !== "auto") {
      if (!isStrictLoopbackUrl(this.localConfig.baseURL)) {
        throw new Error(
          `Refusing non-loopback local.baseURL "${this.localConfig.baseURL}". Local models must stay on loopback.`,
        );
      }
      return {
        alias,
        baseURL: this.localConfig.baseURL,
        managed: false,
        ctxSize: resolveEffectiveCtxSize(this.localConfig.ctx_size, this.hardwareProfile),
      };
    }

    const existing = this.instances.get(alias);
    if (existing && existing.process.exitCode === null) {
      existing.lastUsedAt = Date.now();
      return {
        alias,
        baseURL: existing.plan.baseURL,
        apiKey: existing.plan.apiKey,
        managed: true,
        ctxSize: existing.plan.ctxSize,
      };
    }

    const plan = await this.createLaunchPlan({
      modelAlias: options.modelAlias,
      extraArgs: options.extraArgs,
    });

    if (!isExistingFile(plan.modelPath)) {
      throw new Error(
        `Local GGUF model for "${alias}" not found at "${plan.modelPath}". Download a GGUF (see "karta models list") or set local.baseURL to an already-running loopback OpenAI-compatible server.`,
      );
    }

    if (plan.mmprojPath && !isExistingFile(plan.mmprojPath)) {
      throw new Error(
        `Vision projector (mmproj) for "${alias}" not found at "${plan.mmprojPath}".`,
      );
    }

    const installedBinary = findInstalledLlamaServer({
      binaryPathOverride: this.binaryPathOverride,
      env: this.env,
      platform: this.platform,
    });
    if (!installedBinary) {
      const envBin = (this.env ?? process.env).KARTA_LLAMA_SERVER_BIN?.trim();
      const detail = this.binaryPathOverride
        ? `Configured llama-server binary "${this.binaryPathOverride}" was not found.`
        : envBin
          ? `KARTA_LLAMA_SERVER_BIN ("${envBin}") was not found and no other llama-server installation was detected.`
          : "No installed llama-server executable was found.";
      throw new Error(
        `${detail} Run "karta setup" or install llama-server (e.g. "winget install ggml.llamacpp"), or set local.baseURL to an already-running loopback server.`,
      );
    }

    plan.binaryPath = installedBinary;

    let child: ChildProcess;
    try {
      child = spawn(installedBinary, plan.args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...plan.env,
        },
        windowsHide: true,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to spawn llama-server ("${installedBinary}"): ${msg}. Run "karta setup" or reinstall llama-server.`,
        { cause: err },
      );
    }

    const startupAbort = new AbortController();
    let spawnError: Error | null = null;
    child.on("error", (err: Error) => {
      spawnError = new Error(
        `Failed to spawn llama-server ("${installedBinary}"): ${err.message}. Run "karta setup" or reinstall llama-server.`,
        { cause: err },
      );
      startupAbort.abort(spawnError);
    });

    const onEarlyExit = () => {
      startupAbort.abort();
    };
    child.once("exit", onEarlyExit);

    const stderrChunks: string[] = [];
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 30) {
        stderrChunks.push(chunk.toString("utf8"));
      }
    });

    const instance: ManagedLlamaInstance = {
      alias,
      plan,
      process: child,
      lastUsedAt: Date.now(),
    };
    this.instances.set(alias, instance);

    const timeoutMs = options.startupTimeoutMs ?? 30_000;
    try {
      await waitForLlamaHealth(
        plan.host,
        plan.port,
        plan.apiKey,
        child,
        timeoutMs,
        () => stderrChunks.join(""),
        () => spawnError,
        startupAbort.signal,
      );
    } catch (err) {
      this.stop(alias);
      throw err;
    } finally {
      child.off("exit", onEarlyExit);
    }

    const modelEntry =
      options.modelAlias && Object.hasOwn(this.localConfig.models, options.modelAlias)
        ? this.localConfig.models[options.modelAlias]
        : undefined;
    if (modelEntry && !modelEntry.keep_resident && modelEntry.idle_unload_seconds > 0) {
      const checkMs = Math.max(5_000, Math.floor((modelEntry.idle_unload_seconds * 1000) / 2));
      instance.idleTimer = setInterval(() => {
        const idleMs = Date.now() - instance.lastUsedAt;
        if (idleMs >= modelEntry.idle_unload_seconds * 1000) {
          this.stop(alias);
        }
      }, checkMs);
      instance.idleTimer.unref();
    }

    return {
      alias,
      baseURL: plan.baseURL,
      apiKey: plan.apiKey,
      managed: true,
      ctxSize: plan.ctxSize,
    };
  }

  touch(modelAlias = "default"): void {
    const inst = this.instances.get(modelAlias);
    if (inst) {
      inst.lastUsedAt = Date.now();
    }
  }

  stop(modelAlias = "default"): void {
    const inst = this.instances.get(modelAlias);
    if (!inst) return;
    if (inst.idleTimer) {
      clearInterval(inst.idleTimer);
    }
    if (inst.process.exitCode === null && !inst.process.killed) {
      try {
        inst.process.kill();
      } catch {
        // Ignore if child never spawned (no PID).
      }
    }
    this.instances.delete(modelAlias);
  }

  stopAll(): void {
    for (const alias of [...this.instances.keys()]) {
      this.stop(alias);
    }
  }
}

function sleepOrAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function assertChildAlive(
  child: ChildProcess,
  getSpawnError: () => Error | null,
  getStderr: () => string,
): void {
  const spawnErr = getSpawnError();
  if (spawnErr) {
    throw spawnErr;
  }
  if (child.exitCode !== null) {
    throw new Error(
      `llama-server exited prematurely with code ${child.exitCode}: ${getStderr().trim()}`,
    );
  }
}

async function waitForLlamaHealth(
  host: string,
  port: number,
  apiKey: string,
  child: ChildProcess,
  timeoutMs: number,
  getStderr: () => string,
  getSpawnError: () => Error | null,
  startupSignal: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const healthUrl = `http://${host}:${port}/health`;
  const modelsUrl = `http://${host}:${port}/v1/models`;

  while (Date.now() < deadline) {
    assertChildAlive(child, getSpawnError, getStderr);

    try {
      const healthRes = await fetch(healthUrl, {
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(1000), startupSignal]),
      });
      if (healthRes.ok) {
        // Verify authenticated OpenAI endpoint matches our per-launch key.
        const modelsRes = await fetch(modelsUrl, {
          headers: { Authorization: `Bearer ${apiKey}` },
          redirect: "error",
          signal: AbortSignal.any([AbortSignal.timeout(1000), startupSignal]),
        });
        if (modelsRes.ok) {
          return;
        }
      }
    } catch {
      // Server still booting or startup aborted; re-check status below.
    }

    assertChildAlive(child, getSpawnError, getStderr);

    await sleepOrAbort(250, startupSignal);
  }

  const finalErr = getSpawnError();
  if (finalErr) {
    throw finalErr;
  }

  throw new Error(
    `Timed out waiting for authenticated llama-server on ${healthUrl} after ${timeoutMs}ms.`,
  );
}
