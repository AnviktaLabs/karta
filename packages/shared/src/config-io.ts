import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import {
  DEFAULT_COST_GUARD,
  ExternalBrainConfigSchema,
  KartaConfigSchema,
  type ConfigTrust,
  type CostGuardConfig,
  type HardwareTier,
  type KartaConfig,
  type KartaConfigInput,
  type ResolvedHardwareTier,
} from "./config.js";

export const LITE_CTX_SIZE = 8192;
export const STANDARD_CTX_SIZE = 16384;

export const DEFAULT_CONFIG_YAML_TEMPLATE = `# %APPDATA%\\Karta\\config.yaml
# Shipped default is strictly LOCAL-ONLY.
# Cloud roles are commented out: with no API key configured, Karta makes zero
# network requests to any cloud LLM provider.

brain:
  fast:    local:lfm3-1.7b          # intent parsing, routine actions (always local)
  planner: local:lfm3-1.7b          # open-ended planning
  vision:  local:gemma-4-e2b        # Standard tier; Lite tier falls back to ask-user
  # planner: google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # vision:  google:gemini-3.8-flash  # optional upgrade; requires GOOGLE_GENERATIVE_AI_API_KEY
  # asr_fallback: google:gemini-3.8-flash  # opt-in cloud audio fallback

local:
  baseURL: auto                     # Karta picks a free 127.0.0.1 port for llama-server
  model:   LFM3-1.7B-Q4_K_M.gguf    # default GGUF; users can supply any GGUF on disk
  ctx_size: auto                    # Lite: 8192, Standard: 16384; explicit integer overrides
  # Optional explicit per-model local GGUF / projector overrides:
  models:
    lfm3-1.7b:
      file: LFM3-1.7B-Q4_K_M.gguf
      keep_resident: true
    gemma-4-e2b:
      file: gemma-4-E2B-it-Q4_0.gguf
      mmproj: mmproj-gemma-4-E2B-it-Q8_0.gguf
      keep_resident: false
      idle_unload_seconds: 120

custom_providers: {}                # optional: any OpenAI-compatible endpoint
  # openrouter:
  #   baseURL: https://openrouter.ai/api/v1
  #   keyName: OPENROUTER_API_KEY
  # litellm:
  #   baseURL: http://127.0.0.1:4000/v1
  #   keyName: LITELLM_KEY

cost_guard:
  enabled: false
  daily_token_cap: 500000
  daily_inr_cap: 200

hardware:
  tier: auto                        # auto | lite | standard | gpu
`;

export function getDefaultKartaDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    const appData = env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Karta");
  }
  const xdg = env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(xdg, "karta");
}

export function getDefaultConfigPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(getDefaultKartaDir(platform, env), "config.yaml");
}

export function getDefaultUsageDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(getDefaultKartaDir(platform, env), "usage");
}

export function getDefaultModelsDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(getDefaultKartaDir(platform, env), "models");
}

export function getDefaultBinDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(getDefaultKartaDir(platform, env), "bin");
}

export function isTrustedConfigPath(
  configPath: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const defaultPath = path.resolve(getDefaultConfigPath(platform, env));
  const candidatePath = path.resolve(configPath);
  if (platform === "win32") {
    return candidatePath.toLowerCase() === defaultPath.toLowerCase();
  }
  return candidatePath === defaultPath;
}

export function createDefaultConfig(overrides?: KartaConfigInput): KartaConfig {
  return KartaConfigSchema.parse(overrides ?? {});
}

export function parseConfigYaml(rawYaml: string): KartaConfig {
  const parsed = YAML.parse(rawYaml) as unknown;
  return KartaConfigSchema.parse(parsed ?? {});
}

export function parseExternalConfigYaml(
  rawYaml: string,
  trustedCostGuard?: CostGuardConfig,
): KartaConfig {
  const parsed = YAML.parse(rawYaml) as unknown;
  const restricted = ExternalBrainConfigSchema.parse(parsed ?? {});
  return {
    ...restricted,
    cost_guard: trustedCostGuard ? { ...trustedCostGuard } : { ...DEFAULT_COST_GUARD },
  };
}

export interface LoadConfigOptions {
  /**
   * "auto" (default): treats `%APPDATA%\Karta\config.yaml` as "trusted" and any
   * other path (e.g. passed via `--config`) as "external" (restricted schema).
   */
  trust?: "auto" | ConfigTrust;
  trustedCostGuard?: CostGuardConfig;
}

export function loadConfig(
  configPath: string = getDefaultConfigPath(),
  options: LoadConfigOptions = {},
): {
  config: KartaConfig;
  path: string;
  exists: boolean;
  trust: ConfigTrust;
} {
  const resolvedTrust: ConfigTrust =
    options.trust && options.trust !== "auto"
      ? options.trust
      : isTrustedConfigPath(configPath)
        ? "trusted"
        : "external";

  if (!fs.existsSync(configPath)) {
    return {
      config: createDefaultConfig(
        options.trustedCostGuard ? { cost_guard: options.trustedCostGuard } : undefined,
      ),
      path: configPath,
      exists: false,
      trust: resolvedTrust,
    };
  }

  const raw = fs.readFileSync(configPath, "utf8");
  const config =
    resolvedTrust === "trusted"
      ? parseConfigYaml(raw)
      : parseExternalConfigYaml(raw, options.trustedCostGuard);

  return {
    config,
    path: configPath,
    exists: true,
    trust: resolvedTrust,
  };
}

export function serializeConfigYaml(config: KartaConfig): string {
  return YAML.stringify(config, {
    indent: 2,
    lineWidth: 100,
  });
}

export function writeDefaultConfigTemplate(
  configPath: string = getDefaultConfigPath(),
): void {
  // Verify template passes both trusted and external schemas before writing.
  parseConfigYaml(DEFAULT_CONFIG_YAML_TEMPLATE);
  parseExternalConfigYaml(DEFAULT_CONFIG_YAML_TEMPLATE);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, DEFAULT_CONFIG_YAML_TEMPLATE, "utf8");
}

export function saveConfig(
  config: KartaConfig,
  configPath: string = getDefaultConfigPath(),
): void {
  const validated = KartaConfigSchema.parse(config);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, serializeConfigYaml(validated), "utf8");
}

export interface HardwareProfile {
  tier: ResolvedHardwareTier;
  totalRamGb: number;
  defaultCtxSize: number;
  visionEnabledByDefault: boolean;
}

export function resolveHardwareProfile(
  configuredTier: HardwareTier = "auto",
  totalMemoryBytes: number = os.totalmem(),
): HardwareProfile {
  const totalRamGb = Math.round((totalMemoryBytes / 1024 ** 3) * 10) / 10;
  const tier: ResolvedHardwareTier =
    configuredTier === "auto"
      ? totalRamGb <= 10.5
        ? "lite"
        : "standard"
      : configuredTier;

  return {
    tier,
    totalRamGb,
    defaultCtxSize: tier === "lite" ? LITE_CTX_SIZE : STANDARD_CTX_SIZE,
    visionEnabledByDefault: tier !== "lite",
  };
}

export function resolveEffectiveCtxSize(
  configuredCtxSize: number | "auto",
  profile: HardwareProfile,
): number {
  if (configuredCtxSize === "auto") {
    return profile.defaultCtxSize;
  }
  return configuredCtxSize;
}
