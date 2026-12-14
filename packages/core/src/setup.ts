import fs from "node:fs";
import path from "node:path";
import * as p from "@clack/prompts";
import {
  BUILT_IN_PROVIDER_IDS,
  BUILT_IN_PROVIDERS,
  createDefaultConfig,
  ExternalBrainConfigSchema,
  findBuiltInProvider,
  findLocalModelEntry,
  getDefaultBinDir,
  getDefaultConfigPath,
  getDefaultModelsDir,
  isSafeRelativeModelFilename,
  isStrictLoopbackUrl,
  isTrustedConfigPath,
  KartaConfigSchema,
  LOCAL_MODEL_CATALOG,
  loadConfig,
  parseModelSpec,
  ProviderIdSchema,
  resolveEffectiveCtxSize,
  resolveHardwareProfile,
  saveConfig,
  type ConfigTrust,
  type CustomProviderConfig,
  type HardwareTier,
  type KartaConfig,
  type LocalModelCatalogEntry,
  type LocalModelEntry,
} from "@anvikta-labs/karta-shared";
import {
  detectProviderKey,
  findInstalledLlamaServer,
  maskSecret,
  WindowsCredentialStore,
  type KeyStore,
} from "@anvikta-labs/karta-brain";
import {
  downloadAndInstallLlamaZip,
  downloadHuggingFaceFile,
  formatBytes,
  installLlamaViaWinget,
  isAbortError,
  isWingetAvailable,
} from "./setup-downloads.js";

export type SetupBrainMode = "local-only" | "local-plus-cloud" | "existing-server";

export interface SetupCloudSelection {
  providerId: string;
  modelId: string;
  roles: "planner+vision" | "planner";
  customBaseURL?: string;
}

export interface SetupConfigAnswers {
  hardwareTier: HardwareTier;
  mode: SetupBrainMode;
  existingServerUrl?: string;
  existingServerModel?: string;
  coreModelChoice:
    | { kind: "catalog"; entry: LocalModelCatalogEntry }
    | { kind: "custom-file"; filePath: string; alias: string }
    | { kind: "default" }
    | { kind: "preserve" };
  visionModelChoice: "gemma-4-e2b" | "ask-user" | "cloud";
  cloud?: SetupCloudSelection;
  existingConfig?: KartaConfig;
  trust?: ConfigTrust;
}

const RESERVED_ALIAS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeExternalModelName(value: string): boolean {
  const trimmed = value.trim();
  return (
    isSafeRelativeModelFilename(trimmed) &&
    trimmed !== "." &&
    !/[:\x00-\x1f]/.test(trimmed)
  );
}

export function buildSetupConfig(answers: SetupConfigAnswers): KartaConfig {
  const trust: ConfigTrust = answers.trust ?? "trusted";
  const base = answers.existingConfig ? structuredClone(answers.existingConfig) : createDefaultConfig();

  const models: Record<string, LocalModelEntry> = { ...base.local.models };
  let fastSpec = "local:lfm3-1.7b";
  let localBaseURL: "auto" | string = "auto";
  let defaultLocalModel = base.local.model;

  if (answers.mode === "existing-server") {
    localBaseURL = answers.existingServerUrl ?? "http://127.0.0.1:11434/v1";
    const modelId = (answers.existingServerModel ?? "lfm3-1.7b").trim();
    if (trust === "external" && !isSafeExternalModelName(modelId)) {
      throw new Error(
        `External --config files cannot use "${modelId}" as local.model (avoid '/', '\\', ':', or '..').`,
      );
    }
    fastSpec = `local:${modelId}`;
    defaultLocalModel = modelId;
  } else if (answers.coreModelChoice.kind === "catalog") {
    const entry = answers.coreModelChoice.entry;
    const prev = Object.hasOwn(models, entry.id) ? models[entry.id] : undefined;
    fastSpec = `local:${entry.id}`;
    defaultLocalModel = entry.ggufFile;
    models[entry.id] = {
      file: entry.ggufFile,
      mmproj: entry.mmprojFile,
      keep_resident: true,
      idle_unload_seconds: prev?.idle_unload_seconds ?? 120,
      ...(prev?.ctx_size !== undefined ? { ctx_size: prev.ctx_size } : {}),
    };
  } else if (answers.coreModelChoice.kind === "custom-file") {
    const { alias, filePath } = answers.coreModelChoice;
    if (!alias.trim() || RESERVED_ALIAS_KEYS.has(alias.trim().toLowerCase())) {
      throw new Error(`Refusing reserved or empty local model alias: "${alias}"`);
    }
    if (trust === "external" && !isSafeExternalModelName(filePath)) {
      throw new Error(
        `External --config files only allow plain relative GGUF filenames (got "${filePath}").`,
      );
    }
    const prev = Object.hasOwn(models, alias) ? models[alias] : undefined;
    fastSpec = `local:${alias}`;
    defaultLocalModel = filePath;
    models[alias] = {
      file: filePath,
      keep_resident: true,
      idle_unload_seconds: prev?.idle_unload_seconds ?? 120,
      ...(prev?.ctx_size !== undefined ? { ctx_size: prev.ctx_size } : {}),
    };
  } else if (
    answers.coreModelChoice.kind === "preserve" &&
    answers.existingConfig &&
    base.local.baseURL === "auto" &&
    base.brain.fast.startsWith("local:")
  ) {
    fastSpec = base.brain.fast;
    defaultLocalModel = base.local.model;
  } else {
    const defaultEntry = findLocalModelEntry("lfm3-1.7b");
    const prev = Object.hasOwn(models, "lfm3-1.7b") ? models["lfm3-1.7b"] : undefined;
    fastSpec = "local:lfm3-1.7b";
    defaultLocalModel = defaultEntry?.ggufFile ?? "LFM3-1.7B-Q4_K_M.gguf";
    models["lfm3-1.7b"] = {
      file: defaultLocalModel,
      keep_resident: true,
      idle_unload_seconds: prev?.idle_unload_seconds ?? 120,
      ...(prev?.ctx_size !== undefined ? { ctx_size: prev.ctx_size } : {}),
    };
  }

  let plannerSpec = fastSpec;
  let visionSpec: string = "ask-user";

  if (answers.visionModelChoice === "gemma-4-e2b") {
    const gemma = findLocalModelEntry("gemma-4-e2b");
    const prev = Object.hasOwn(models, "gemma-4-e2b") ? models["gemma-4-e2b"] : undefined;
    visionSpec = "local:gemma-4-e2b";
    models["gemma-4-e2b"] = {
      file: gemma?.ggufFile ?? "gemma-4-E2B-it-Q4_0.gguf",
      mmproj: gemma?.mmprojFile ?? "mmproj-gemma-4-E2B-it-Q8_0.gguf",
      keep_resident: false,
      idle_unload_seconds: prev?.idle_unload_seconds ?? 120,
      ...(prev?.ctx_size !== undefined ? { ctx_size: prev.ctx_size } : {}),
    };
  }

  let asrFallback = base.brain.asr_fallback;
  let customProviders: Record<string, CustomProviderConfig> = { ...base.custom_providers };

  if (answers.mode === "local-only") {
    asrFallback = undefined;
    customProviders = Object.fromEntries(
      Object.entries(customProviders).filter(([, cfg]) => isStrictLoopbackUrl(cfg.baseURL)),
    );
  } else if (answers.mode === "local-plus-cloud" && answers.cloud) {
    const cloudSpec = `${answers.cloud.providerId}:${answers.cloud.modelId}`;
    parseModelSpec(cloudSpec);
    plannerSpec = cloudSpec;
    if (answers.cloud.roles === "planner+vision") {
      visionSpec = cloudSpec;
    }
    if (answers.cloud.customBaseURL) {
      const prevCustom = Object.hasOwn(customProviders, answers.cloud.providerId)
        ? customProviders[answers.cloud.providerId]
        : undefined;
      customProviders[answers.cloud.providerId] =
        trust === "external"
          ? { baseURL: answers.cloud.customBaseURL }
          : {
              ...prevCustom,
              baseURL: answers.cloud.customBaseURL,
            };
    }
  }

  if (trust === "external") {
    customProviders = Object.fromEntries(
      Object.entries(customProviders).map(([id, cfg]) => [id, { baseURL: cfg.baseURL }]),
    );
  }

  const candidate = {
    brain: {
      fast: fastSpec,
      planner: plannerSpec,
      vision: visionSpec,
      ...(asrFallback ? { asr_fallback: asrFallback } : {}),
    },
    local: {
      baseURL: localBaseURL,
      model: defaultLocalModel,
      ctx_size: base.local.ctx_size,
      ...(trust === "trusted" && base.local.modelsDir ? { modelsDir: base.local.modelsDir } : {}),
      models,
    },
    custom_providers: customProviders,
    cost_guard: base.cost_guard,
    hardware: {
      tier: answers.hardwareTier,
    },
  };

  if (trust === "external") {
    ExternalBrainConfigSchema.parse(candidate);
  }

  return KartaConfigSchema.parse(candidate);
}

function unwrapPrompt<T>(value: T): Exclude<T, symbol> {
  if (p.isCancel(value)) {
    throw new SetupCancelledError();
  }
  return value as Exclude<T, symbol>;
}

class SetupCancelledError extends Error {
  constructor() {
    super("Setup cancelled");
    this.name = "SetupCancelledError";
  }
}

export function stripWrappingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function sanitizeAliasFromFilename(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath)).toLowerCase();
  const cleaned = base.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === ".." || RESERVED_ALIAS_KEYS.has(cleaned)) {
    return "custom-gguf";
  }
  return cleaned;
}

function fileExistsNonEmpty(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/**
 * Runs an async task under a Clack spinner wired to an AbortController.
 * Replaces Clack's `block()` keypress listener (which otherwise calls `process.exit(0)`
 * on Ctrl+C/Escape) so in-flight downloads abort cleanly, delete `.part` files, and exit 130.
 */
async function runCancellableSpinnerTask<T>(
  initialMessage: string,
  task: (ctx: { signal: AbortSignal; update: (msg: string) => void }) => Promise<T>,
  formatSuccess: (result: T) => string,
  formatError: (err: unknown) => string,
): Promise<T | undefined> {
  const controller = new AbortController();
  const spin = p.spinner({
    signal: controller.signal,
    cancelMessage: "Download cancelled",
    onCancel: () => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    },
  });

  const onKeypress = (
    str: string | undefined,
    key?: { name?: string; ctrl?: boolean; sequence?: string },
  ) => {
    if (
      str === "\u0003" ||
      key?.sequence === "\u0003" ||
      (key?.ctrl && key?.name === "c") ||
      key?.name === "escape"
    ) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
  };

  const beforeKeypress = new Set(process.stdin.rawListeners("keypress"));
  spin.start(initialMessage);
  for (const rawListener of process.stdin.rawListeners("keypress")) {
    if (!beforeKeypress.has(rawListener)) {
      const unwrapped =
        (rawListener as { listener?: (...args: unknown[]) => void }).listener ??
        (rawListener as (...args: unknown[]) => void);
      process.stdin.removeListener("keypress", unwrapped);
    }
  }
  process.stdin.on("keypress", onKeypress);

  try {
    const result = await task({
      signal: controller.signal,
      update: (msg) => spin.message(msg),
    });
    if (controller.signal.aborted || spin.isCancelled) {
      throw new SetupCancelledError();
    }
    spin.stop(formatSuccess(result));
    return result;
  } catch (err) {
    if (
      err instanceof SetupCancelledError ||
      controller.signal.aborted ||
      spin.isCancelled ||
      isAbortError(err)
    ) {
      if (!spin.isCancelled) {
        spin.cancel("Download cancelled");
      }
      throw new SetupCancelledError();
    }
    spin.error(formatError(err));
    return undefined;
  } finally {
    process.stdin.off("keypress", onKeypress);
    if (
      (controller.signal.aborted || spin.isCancelled) &&
      process.stdin.isTTY &&
      typeof process.stdin.setRawMode === "function"
    ) {
      process.stdin.setRawMode(false);
    }
  }
}

export interface RunSetupWizardOptions {
  configPath?: string;
  keyStore?: KeyStore;
  isInteractive?: boolean;
  runVerification?: (configPath: string, roles?: readonly ("fast" | "planner" | "vision")[]) => Promise<number>;
}

function warnIfCloudKeysPresentInLocalMode(
  existingLoaded: ReturnType<typeof loadConfig>,
  trustedConfig: boolean,
  keyStore: KeyStore,
): void {
  const checkIds = new Set<string>([
    ...BUILT_IN_PROVIDERS.map((s) => s.id),
    ...keyStore.listProviders(),
    ...Object.keys(existingLoaded.config.custom_providers),
  ]);
  checkIds.delete("local");
  const remainingCloudKeys: string[] = [];
  for (const id of [...checkIds].sort()) {
    const customCfg =
      trustedConfig && Object.hasOwn(existingLoaded.config.custom_providers, id)
        ? existingLoaded.config.custom_providers[id]
        : undefined;
    if (customCfg && isStrictLoopbackUrl(customCfg.baseURL)) continue;
    if (detectProviderKey(id, { keyStore, customProvider: customCfg })) {
      remainingCloudKeys.push(id);
    }
  }
  if (remainingCloudKeys.length > 0) {
    p.log.warn(
      `Stored/env cloud API key(s) still exist (${remainingCloudKeys.join(", ")}). All roles are set to local/ask-user so Karta will make zero cloud calls; remove keys with \`karta keys delete <provider>\` if you want \`karta brain status\` to show zero active keys.`,
    );
  }
}

async function promptCloudSelection(
  existingLoaded: ReturnType<typeof loadConfig>,
  trustedConfig: boolean,
  keyStore: KeyStore,
): Promise<{ selection: SetupCloudSelection; mutatedKeyStore: boolean }> {
  let mutatedKeyStore = false;
  const providerChoice = unwrapPrompt(
    await p.select<string>({
      message: "Choose a cloud provider:",
      initialValue: "google",
      options: [
        ...BUILT_IN_PROVIDERS.map((spec) => ({
          value: spec.id,
          label: spec.displayName,
          hint: spec.id === "google" ? `Recommended · ${spec.exampleModel}` : spec.exampleModel,
        })),
        {
          value: "__custom__",
          label: "Custom OpenAI-compatible endpoint",
          hint: "OpenRouter, Together, LiteLLM, vLLM…",
        },
      ],
    }),
  );

  let providerId = providerChoice;
  let customBaseURL: string | undefined;
  let defaultModelId = "gemini-3.8-flash";
  let existingCustomCfg: CustomProviderConfig | undefined;

  if (providerChoice === "__custom__") {
    providerId = unwrapPrompt(
      await p.text({
        message: "Custom provider ID (e.g. openrouter, litellm):",
        placeholder: "openrouter",
        validate: (v) => {
          const trimmed = (v ?? "").trim().toLowerCase();
          if (!ProviderIdSchema.safeParse(trimmed).success) {
            return "Use letters, numbers, '-' or '_' only.";
          }
          if (BUILT_IN_PROVIDER_IDS.has(trimmed)) {
            return `"${trimmed}" is a built-in provider — choose a different custom ID.`;
          }
          return undefined;
        },
      }),
    )
      .trim()
      .toLowerCase();

    existingCustomCfg =
      trustedConfig &&
      existingLoaded.exists &&
      Object.hasOwn(existingLoaded.config.custom_providers, providerId)
        ? existingLoaded.config.custom_providers[providerId]
        : undefined;

    customBaseURL = unwrapPrompt(
      await p.text({
        message: "OpenAI-compatible base URL:",
        initialValue: existingCustomCfg?.baseURL,
        placeholder: "https://openrouter.ai/api/v1",
        validate: (v) => {
          const trimmed = (v ?? "").trim();
          if (!URL.canParse(trimmed)) return "Enter a valid http:// or https:// URL.";
          const proto = new URL(trimmed).protocol;
          if (proto !== "http:" && proto !== "https:") return "Must start with http:// or https://.";
          return undefined;
        },
      }),
    ).trim();
    defaultModelId = "qwen/qwen3-8b";
  } else {
    const spec = findBuiltInProvider(providerId);
    defaultModelId = spec?.exampleModel.split(":")[1] ?? defaultModelId;
  }

  const modelId = unwrapPrompt(
    await p.text({
      message: `Model ID for ${providerId}:`,
      initialValue: defaultModelId,
      placeholder: defaultModelId,
      validate: (v) => ((v ?? "").trim().length > 0 ? undefined : "Model ID cannot be empty."),
    }),
  ).trim();

  const cloudRoles = unwrapPrompt(
    await p.select<"planner+vision" | "planner">({
      message: "Which roles should use this cloud model?",
      initialValue: "planner+vision",
      options: [
        {
          value: "planner+vision",
          label: "Planner + Vision",
          hint: "Recommended — fast stays local, no need to download local vision model",
        },
        {
          value: "planner",
          label: "Planner only",
          hint: "Fast stays local; vision stays local or ask-user",
        },
      ],
    }),
  );

  const existingKey = detectProviderKey(providerId, {
    keyStore,
    customProvider: existingCustomCfg,
  });
  const isLoopbackCustom = Boolean(customBaseURL && isStrictLoopbackUrl(customBaseURL));
  let storeKey = true;
  if (existingKey) {
    p.log.success(
      `Existing API key detected for "${providerId}" (${existingKey.source}: ${existingKey.sourceDetail}, ${maskSecret(existingKey.key)}).`,
    );
    storeKey = unwrapPrompt(
      await p.confirm({
        message:
          existingKey.source === "env"
            ? `Also save an API key for "${providerId}" in Windows Credential Manager?`
            : `Replace stored API key for "${providerId}"?`,
        initialValue: false,
      }),
    );
  }

  if (storeKey) {
    const rawApiKey = unwrapPrompt(
      await p.password({
        message: isLoopbackCustom
          ? `Enter API key for ${providerId} (optional for loopback proxy — press Enter to skip):`
          : `Enter API key for ${providerId} (saved securely in Windows Credential Manager):`,
        validate: (v) =>
          isLoopbackCustom || (v ?? "").trim().length > 0
            ? undefined
            : "API key cannot be empty.",
      }),
    );
    const apiKey = (rawApiKey ?? "").trim();
    if (apiKey) {
      keyStore.set(providerId, apiKey);
      mutatedKeyStore = true;
      p.log.success(`Stored key for "${providerId}" (${maskSecret(apiKey)}).`);
      if (existingKey?.source === "env") {
        p.log.warn(
          `Environment variable ${existingKey.sourceDetail} takes precedence over Windows Credential Manager. Unset ${existingKey.sourceDetail} for the newly stored key to take effect.`,
        );
      }
    } else {
      p.log.info(`No API key stored for loopback provider "${providerId}".`);
    }
  }

  return {
    selection: { providerId, modelId, roles: cloudRoles, customBaseURL },
    mutatedKeyStore,
  };
}

async function promptLlamaServerInstall(
  binDir: string,
  preferVulkan: boolean,
): Promise<{ llamaReady: boolean; mutated: boolean }> {
  const existingLlama = findInstalledLlamaServer();
  if (existingLlama) {
    p.log.success(`llama-server already installed: ${existingLlama}`);
    return { llamaReady: true, mutated: false };
  }

  const wingetOk = isWingetAvailable();
  const isWin = process.platform === "win32";
  const runtimeOptions: Array<{ value: string; label: string; hint?: string }> = [];

  if (isWin) {
    runtimeOptions.push({
      value: "zip-cpu",
      label: "Download llama.cpp CPU build (~25 MB)",
      hint: preferVulkan
        ? `CPU fallback — installs into ${binDir}, no restart needed`
        : `Recommended — installs into ${binDir}, no restart needed`,
    });
    runtimeOptions.push({
      value: "zip-vulkan",
      label: "Download llama.cpp Vulkan build (~37 MB)",
      hint: preferVulkan
        ? `Recommended for GPU boost — installs into ${binDir}, no restart needed`
        : "GPU acceleration for Intel / AMD / NVIDIA",
    });
    if (wingetOk) {
      runtimeOptions.push({
        value: "winget",
        label: "Install via WinGet (ggml.llamacpp)",
        hint: "System package install",
      });
    }
  }
  runtimeOptions.push({
    value: "skip",
    label: "Skip for now",
    hint: "Install llama-server manually later",
  });

  const runtimeChoice = unwrapPrompt(
    await p.select<string>({
      message: "llama-server was not found. How should Karta install it?",
      initialValue: isWin ? (preferVulkan ? "zip-vulkan" : "zip-cpu") : "skip",
      options: runtimeOptions,
    }),
  );

  if (runtimeChoice === "zip-cpu" || runtimeChoice === "zip-vulkan") {
    const variant = runtimeChoice === "zip-vulkan" ? "vulkan" : "cpu";
    const installed = await runCancellableSpinnerTask(
      `Downloading latest llama.cpp (${variant}) release…`,
      ({ signal, update }) =>
        downloadAndInstallLlamaZip(variant, {
          binDir,
          signal,
          onProgress: ({ downloadedBytes, totalBytes }) => {
            const pct = totalBytes
              ? ` (${Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))}%)`
              : "";
            const totalStr = totalBytes ? ` / ${formatBytes(totalBytes)}` : "";
            update(`Downloading llama.cpp (${variant}): ${formatBytes(downloadedBytes)}${totalStr}${pct}`);
          },
        }),
      (res) => `Installed llama.cpp ${res.tag} -> ${res.binaryPath}`,
      (err) => `Could not install llama.cpp: ${err instanceof Error ? err.message : String(err)}`,
    );
    return installed ? { llamaReady: true, mutated: true } : { llamaReady: false, mutated: false };
  }

  if (runtimeChoice === "winget") {
    p.log.step("Running winget install ggml.llamacpp…");
    try {
      const installedViaWinget = await installLlamaViaWinget();
      if (installedViaWinget) {
        p.log.success(`Installed llama-server: ${installedViaWinget}`);
        return { llamaReady: true, mutated: true };
      }
      p.log.warn(
        "WinGet finished, but llama-server.exe was not found yet. Open a new terminal or re-run setup.",
      );
    } catch (err) {
      if (isAbortError(err)) {
        throw new SetupCancelledError();
      }
      p.log.error(`WinGet install failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { llamaReady: false, mutated: false };
}

async function selectAndDownloadLocalModels(params: {
  existingLoaded: ReturnType<typeof loadConfig>;
  trustedConfig: boolean;
  effectiveHwTier: HardwareTier;
  modelsDir: string;
  initialVisionChoice: "cloud" | "ask-user";
}): Promise<{
  coreModelChoice: SetupConfigAnswers["coreModelChoice"];
  visionModelChoice: SetupConfigAnswers["visionModelChoice"];
  localModelsReady: boolean;
  mutated: boolean;
}> {
  const { existingLoaded, trustedConfig, effectiveHwTier, modelsDir, initialVisionChoice } = params;
  let coreModelChoice: SetupConfigAnswers["coreModelChoice"] = { kind: "default" };
  let visionModelChoice: SetupConfigAnswers["visionModelChoice"] = initialVisionChoice;
  let localModelsReady = false;
  let mutated = false;

  const coreCatalogEntries = LOCAL_MODEL_CATALOG.filter((m) => m.roles.includes("fast"));
  const existingFastAlias =
    existingLoaded.exists && existingLoaded.config.brain.fast.startsWith("local:")
      ? existingLoaded.config.brain.fast.slice("local:".length)
      : undefined;
  const defaultCoreChoice =
    existingFastAlias && coreCatalogEntries.some((m) => m.id === existingFastAlias)
      ? existingFastAlias
      : "lfm3-1.7b";

  const coreChoice = unwrapPrompt(
    await p.select<string>({
      message: "Choose your local core model (fast + local planner):",
      initialValue: defaultCoreChoice,
      options: [
        ...coreCatalogEntries.map((m) => {
          const onDisk = fileExistsNonEmpty(path.join(modelsDir, m.ggufFile));
          const tierWarning =
            effectiveHwTier === "lite" && m.minTier !== "lite"
              ? ` [needs ${m.minTier} tier]`
              : "";
          return {
            value: m.id,
            label: `${m.displayName}${onDisk ? " [already on disk]" : ""}${tierWarning}`,
            hint: `${m.id === "lfm3-1.7b" ? "Recommended · " : ""}${m.approxDownloadGb} · RAM ${m.approxRamGb} · min ${m.minTier} · ${m.licenseBadge}`,
          };
        }),
        {
          value: "__existing_file__",
          label: trustedConfig
            ? "Use a GGUF file already on disk"
            : "Use a GGUF filename already in modelsDir",
          hint: trustedConfig
            ? "No download, no licence gate"
            : "Relative filename only (external --config); no download, no licence gate",
        },
        {
          value: "__skip__",
          label: "Skip model download for now",
          hint: existingLoaded.exists ? "Keep existing core model config" : "Write config only",
        },
      ],
    }),
  );

  const downloadsNeeded: Array<{ entry: LocalModelCatalogEntry; files: string[] }> = [];

  if (coreChoice === "__existing_file__") {
    const rawPath = unwrapPrompt(
      await p.text({
        message: trustedConfig
          ? "Path to your local .gguf file:"
          : `GGUF filename inside ${modelsDir}:`,
        placeholder: trustedConfig ? "C:\\Models\\my-model.gguf" : "my-model.gguf",
        validate: (v) => {
          const cleaned = stripWrappingQuotes(v ?? "");
          if (!cleaned) return "Path cannot be empty.";
          if (!trustedConfig) {
            if (!isSafeExternalModelName(cleaned)) {
              return "External --config only allows plain GGUF filenames inside Karta's models directory (no paths, ':', or '..').";
            }
            const target = path.join(modelsDir, cleaned);
            if (!fileExistsNonEmpty(target)) {
              return `Non-empty file not found in modelsDir: ${target}`;
            }
            return undefined;
          }
          const resolved = path.resolve(cleaned);
          if (!fileExistsNonEmpty(resolved)) {
            return `Non-empty file not found: ${resolved}`;
          }
          return undefined;
        },
      }),
    );
    const cleaned = stripWrappingQuotes(rawPath);
    const finalFilePath = trustedConfig ? path.resolve(cleaned) : cleaned;
    const alias = sanitizeAliasFromFilename(finalFilePath);
    coreModelChoice = { kind: "custom-file", filePath: finalFilePath, alias };
    localModelsReady = true;
  } else if (coreChoice === "__skip__") {
    if (existingLoaded.exists && existingLoaded.config.local.baseURL === "auto") {
      coreModelChoice = { kind: "preserve" };
      const existingFile =
        existingFastAlias && Object.hasOwn(existingLoaded.config.local.models, existingFastAlias)
          ? existingLoaded.config.local.models[existingFastAlias]!.file
          : existingLoaded.config.local.model;
      const existingModelPath = path.isAbsolute(existingFile)
        ? existingFile
        : path.join(modelsDir, existingFile);
      localModelsReady = fileExistsNonEmpty(existingModelPath);
    } else {
      coreModelChoice = { kind: "default" };
      localModelsReady = fileExistsNonEmpty(path.join(modelsDir, "LFM3-1.7B-Q4_K_M.gguf"));
    }
  } else {
    const entry = findLocalModelEntry(coreChoice)!;
    coreModelChoice = { kind: "catalog", entry };
    if (fileExistsNonEmpty(path.join(modelsDir, entry.ggufFile))) {
      p.log.success(`Using existing ${entry.ggufFile} in ${modelsDir}`);
      localModelsReady = true;
    } else {
      downloadsNeeded.push({ entry, files: [entry.ggufFile] });
    }
  }

  if (visionModelChoice !== "cloud" && effectiveHwTier !== "lite") {
    const gemma = findLocalModelEntry("gemma-4-e2b")!;
    const gemmaOnDisk =
      fileExistsNonEmpty(path.join(modelsDir, gemma.ggufFile)) &&
      (!gemma.mmprojFile || fileExistsNonEmpty(path.join(modelsDir, gemma.mmprojFile)));

    const visionPick = unwrapPrompt(
      await p.select<"ask-user" | "gemma-4-e2b">({
        message: "Configure local screenshot vision model?",
        initialValue: gemmaOnDisk ? "gemma-4-e2b" : "ask-user",
        options: [
          {
            value: "ask-user",
            label: "Skip for now (ask-user fallback)",
            hint: "Fastest setup — you can add Gemma 4 E2B anytime via `karta setup`",
          },
          {
            value: "gemma-4-e2b",
            label: `${gemma.displayName}${gemmaOnDisk ? " [already on disk]" : ""}`,
            hint: `${gemma.approxDownloadGb} · RAM ${gemma.approxRamGb} · ${gemma.licenseBadge}`,
          },
        ],
      }),
    );

    visionModelChoice = visionPick;
    if (visionPick === "gemma-4-e2b") {
      const missingFiles: string[] = [];
      if (!fileExistsNonEmpty(path.join(modelsDir, gemma.ggufFile))) {
        missingFiles.push(gemma.ggufFile);
      }
      if (gemma.mmprojFile && !fileExistsNonEmpty(path.join(modelsDir, gemma.mmprojFile))) {
        missingFiles.push(gemma.mmprojFile);
      }
      if (missingFiles.length > 0) {
        downloadsNeeded.push({ entry: gemma, files: missingFiles });
      } else {
        p.log.success(`Using existing Gemma 4 E2B weights in ${modelsDir}`);
      }
    }
  }

  if (downloadsNeeded.length === 0) {
    return { coreModelChoice, visionModelChoice, localModelsReady, mutated };
  }

  const licenceLines = downloadsNeeded.map(
    ({ entry }) =>
      `• ${entry.displayName} (${entry.approxDownloadGb})\n  Licence: [${entry.licenseBadge}]\n  Terms:   ${entry.licenseUrl}`,
  );
  p.note(
    `Karta is Apache-2.0 and never bundles model weights.\nBefore downloading from Hugging Face, review each model's licence:\n\n${licenceLines.join("\n\n")}`,
    "Model Licence Notice",
  );

  const accepted = unwrapPrompt(
    await p.confirm({
      message: "Accept the model licence terms above and download weights now?",
      initialValue: false,
    }),
  );

  if (!accepted) {
    p.log.warn("Skipped model download — config will still be saved.");
    if (visionModelChoice === "gemma-4-e2b") {
      visionModelChoice = "ask-user";
    }
    return { coreModelChoice, visionModelChoice, localModelsReady, mutated };
  }

  for (const { entry, files } of downloadsNeeded) {
    for (const filename of files) {
      const downloaded = await runCancellableSpinnerTask(
        `Downloading ${filename} from ${entry.hfRepo}…`,
        ({ signal, update }) =>
          downloadHuggingFaceFile(entry.hfRepo, filename, modelsDir, {
            signal,
            onProgress: ({ downloadedBytes, totalBytes }) => {
              const pct = totalBytes
                ? ` (${Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))}%)`
                : "";
              const totalStr = totalBytes ? ` / ${formatBytes(totalBytes)}` : "";
              update(`Downloading ${filename}: ${formatBytes(downloadedBytes)}${totalStr}${pct}`);
            },
          }),
        (res) =>
          res.skipped
            ? `Already present: ${filename}`
            : `Downloaded ${filename} (${formatBytes(res.bytesWritten)})`,
        (err) =>
          `Failed to download ${filename}: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (downloaded && !downloaded.skipped) {
        mutated = true;
      }
    }
  }

  if (coreModelChoice.kind === "catalog") {
    localModelsReady = fileExistsNonEmpty(path.join(modelsDir, coreModelChoice.entry.ggufFile));
  }
  if (visionModelChoice === "gemma-4-e2b") {
    const gemma = findLocalModelEntry("gemma-4-e2b")!;
    const gemmaOk =
      fileExistsNonEmpty(path.join(modelsDir, gemma.ggufFile)) &&
      (!gemma.mmprojFile || fileExistsNonEmpty(path.join(modelsDir, gemma.mmprojFile)));
    if (!gemmaOk) {
      p.log.warn(
        "Gemma 4 E2B weights did not finish downloading — falling back to `vision: ask-user`. Re-run `karta setup` to retry.",
      );
      visionModelChoice = "ask-user";
    }
  }

  return { coreModelChoice, visionModelChoice, localModelsReady, mutated };
}

export async function runSetupWizard(options: RunSetupWizardOptions = {}): Promise<number> {
  const isInteractive = options.isInteractive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isInteractive) {
    console.error(
      'Interactive setup requires a TTY terminal. Run "karta init --yes" to write a local-only default config non-interactively.',
    );
    return 1;
  }

  const configPath = options.configPath ?? getDefaultConfigPath();
  const trustedConfig = isTrustedConfigPath(configPath);
  const keyStore = options.keyStore ?? new WindowsCredentialStore();
  const binDir = getDefaultBinDir();
  const detectedHw = resolveHardwareProfile("auto");

  let existingLoaded: ReturnType<typeof loadConfig>;
  let configLoadWarning: string | undefined;
  try {
    existingLoaded = loadConfig(configPath, {
      trust: trustedConfig ? "trusted" : "external",
    });
  } catch (err) {
    configLoadWarning = `Existing config at ${configPath} could not be parsed (${err instanceof Error ? err.message : String(err)}). Starting from defaults — saving will overwrite it.`;
    existingLoaded = {
      config: createDefaultConfig(),
      path: configPath,
      exists: false,
      trust: trustedConfig ? "trusted" : "external",
    };
  }

  const modelsDir =
    trustedConfig && existingLoaded.exists && existingLoaded.config.local.modelsDir
      ? existingLoaded.config.local.modelsDir
      : getDefaultModelsDir();

  p.intro("Karta Setup — Hindi-first, local-first computer-use agent");
  p.log.info(
    `Detected hardware: ${detectedHw.totalRamGb} GB RAM -> ${detectedHw.tier} tier (--ctx-size ${detectedHw.defaultCtxSize})`,
  );
  if (configLoadWarning) {
    p.log.warn(configLoadWarning);
  }
  if (!trustedConfig) {
    p.log.info(
      `Target config is an external path (restricted schema: relative GGUF filenames under ${modelsDir} only).`,
    );
  }

  let mutatedBeforeSave = false;

  try {
    const hardwareTier = unwrapPrompt(
      await p.select<HardwareTier>({
        message: "Select hardware tier:",
        initialValue: existingLoaded.exists ? existingLoaded.config.hardware.tier : "auto",
        options: [
          {
            value: "auto",
            label: `Auto (${detectedHw.tier}, ${detectedHw.totalRamGb} GB RAM)`,
            hint: "Recommended",
          },
          { value: "lite", label: "Lite (8 GB RAM)", hint: "ctx 8192, vision uses ask-user" },
          { value: "standard", label: "Standard (12–16 GB RAM)", hint: "ctx 16384, local vision optional" },
          { value: "gpu", label: "GPU boost", hint: "ctx 16384, Vulkan/CUDA offload" },
        ],
      }),
    );
    const effectiveHw = resolveHardwareProfile(hardwareTier);

    const mode = unwrapPrompt(
      await p.select<SetupBrainMode>({
        message: "How should Karta run models?",
        initialValue: "local-only",
        options: [
          {
            value: "local-only",
            label: "Local-only",
            hint: "Recommended — free, zero cloud requests, no API key needed",
          },
          {
            value: "local-plus-cloud",
            label: "Local + Cloud upgrade",
            hint: "Local fast model + frontier model (Gemini, DeepSeek, OpenAI…) for planning/vision",
          },
          {
            value: "existing-server",
            label: "Existing local server",
            hint: "Connect to Ollama, LM Studio, or your own loopback llama-server",
          },
        ],
      }),
    );

    if (mode === "local-only") {
      warnIfCloudKeysPresentInLocalMode(existingLoaded, trustedConfig, keyStore);
    }

    let cloudSelection: SetupCloudSelection | undefined;
    if (mode === "local-plus-cloud") {
      const cloudRes = await promptCloudSelection(existingLoaded, trustedConfig, keyStore);
      cloudSelection = cloudRes.selection;
      if (cloudRes.mutatedKeyStore) {
        mutatedBeforeSave = true;
      }
    }

    let existingServerUrl: string | undefined;
    let existingServerModel: string | undefined;
    let coreModelChoice: SetupConfigAnswers["coreModelChoice"] = { kind: "default" };
    let visionModelChoice: SetupConfigAnswers["visionModelChoice"] =
      cloudSelection?.roles === "planner+vision" ? "cloud" : "ask-user";
    let llamaReady = false;
    let localModelsReady = false;

    if (mode === "existing-server") {
      existingServerUrl = unwrapPrompt(
        await p.text({
          message: "Loopback OpenAI-compatible base URL:",
          initialValue:
            existingLoaded.exists && existingLoaded.config.local.baseURL !== "auto"
              ? existingLoaded.config.local.baseURL
              : "http://127.0.0.1:11434/v1",
          placeholder: "http://127.0.0.1:11434/v1",
          validate: (v) =>
            isStrictLoopbackUrl((v ?? "").trim())
              ? undefined
              : "Must be a loopback URL (127.0.0.1, localhost, or [::1]).",
        }),
      ).trim();

      existingServerModel = unwrapPrompt(
        await p.text({
          message: "Model name served by your local server:",
          initialValue: "lfm3-1.7b",
          placeholder: "lfm3-1.7b",
          validate: (v) => {
            const trimmed = (v ?? "").trim();
            if (!trimmed) return "Model name cannot be empty.";
            if (!trustedConfig && !isSafeExternalModelName(trimmed)) {
              return "External --config cannot contain '/', '\\', ':', or '..' in local.model. Run setup without --config for arbitrary model IDs.";
            }
            return undefined;
          },
        }),
      ).trim();

      llamaReady = true;
      localModelsReady = true;
    } else {
      const llamaInstall = await promptLlamaServerInstall(binDir, effectiveHw.tier === "gpu");
      llamaReady = llamaInstall.llamaReady;
      if (llamaInstall.mutated) {
        mutatedBeforeSave = true;
      }

      const modelRes = await selectAndDownloadLocalModels({
        existingLoaded,
        trustedConfig,
        effectiveHwTier: effectiveHw.tier,
        modelsDir,
        initialVisionChoice: cloudSelection?.roles === "planner+vision" ? "cloud" : "ask-user",
      });
      coreModelChoice = modelRes.coreModelChoice;
      visionModelChoice = modelRes.visionModelChoice;
      localModelsReady = modelRes.localModelsReady;
      if (modelRes.mutated) {
        mutatedBeforeSave = true;
      }
    }

    const finalConfig = buildSetupConfig({
      hardwareTier,
      mode,
      existingServerUrl,
      existingServerModel,
      coreModelChoice,
      visionModelChoice,
      cloud: cloudSelection,
      existingConfig: existingLoaded.exists ? existingLoaded.config : undefined,
      trust: trustedConfig ? "trusted" : "external",
    });
    saveConfig(finalConfig, configPath);

    const effectiveCtx = resolveEffectiveCtxSize(finalConfig.local.ctx_size, effectiveHw);
    p.note(
      [
        `Config:   ${configPath}`,
        `fast:     ${finalConfig.brain.fast}`,
        `planner:  ${finalConfig.brain.planner}`,
        `vision:   ${finalConfig.brain.vision}`,
        `tier:     ${finalConfig.hardware.tier} (ctx: ${effectiveCtx})`,
      ].join("\n"),
      "Saved Configuration",
    );

    let exitCode = 0;
    const localVerifyReady = llamaReady && localModelsReady;
    const cloudRolesToVerify: Array<"planner" | "vision"> =
      cloudSelection?.roles === "planner+vision"
        ? ["planner", "vision"]
        : cloudSelection
          ? ["planner"]
          : [];
    const rolesToVerify: Array<"fast" | "planner" | "vision"> = localVerifyReady
      ? ["fast", "planner", "vision"]
      : cloudRolesToVerify;

    if (options.runVerification && rolesToVerify.length > 0) {
      const verifyAnswer = await p.confirm({
        message: "Run live brain verification now (`karta brain test`)?",
        initialValue: true,
      });
      if (p.isCancel(verifyAnswer)) {
        p.outro(
          `Configuration saved to ${configPath}. Skipped live verification — run \`karta brain test\` anytime.`,
        );
        return 0;
      }
      if (verifyAnswer) {
        if (!localVerifyReady) {
          p.log.info("Testing cloud role(s) only (local llama-server/GGUF not installed yet).");
        }
        p.log.step("Running live contract checks (JSON schema, tool calling, Hinglish intent)…");
        exitCode = await options.runVerification(configPath, rolesToVerify);
      }
    } else if (rolesToVerify.length === 0) {
      p.log.info(
        "Skipped live verification (llama-server or local GGUF not installed yet). Re-run setup anytime to finish.",
      );
    }

    p.outro(
      exitCode === 0
        ? 'All set! Try: karta run "Kal subah Delhi se Jaipur ki train dekho"'
        : "Setup saved, but live brain test reported failures above. Check `karta brain status` or re-run `karta setup`.",
    );
    return exitCode;
  } catch (err) {
    if (err instanceof SetupCancelledError) {
      p.cancel(
        mutatedBeforeSave
          ? "Setup cancelled before saving config.yaml. Earlier downloads or stored keys were kept."
          : "Setup cancelled. No changes were made.",
      );
      return 130;
    }
    throw err;
  }
}
