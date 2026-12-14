import net from "node:net";
import { z } from "zod";

const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const BUILT_IN_PROVIDER_IDS = new Set([
  "local",
  "google",
  "deepseek",
  "openai",
  "anthropic",
  "mistral",
  "groq",
  "xai",
]);

export const ProviderIdSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9_-]*$/i, "Provider id must be alphanumeric with '-' or '_'")
  .refine((v) => !FORBIDDEN_RECORD_KEYS.has(v.toLowerCase()), {
    message: "Provider id uses a reserved JavaScript property name.",
  });

export const CustomProviderIdSchema = ProviderIdSchema.refine(
  (v) => !BUILT_IN_PROVIDER_IDS.has(v.toLowerCase()),
  {
    message:
      "custom_providers cannot override 'local' or built-in providers (google, deepseek, openai, anthropic, mistral, groq, xai).",
  },
);

export function isStrictLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  if (normalized === "localhost") return true;

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) return normalized.startsWith("127.");
  if (ipVersion === 6) return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
  return false;
}

export function isStrictLoopbackUrl(urlString: string): boolean {
  if (!URL.canParse(urlString)) return false;
  const parsed = new URL(urlString);
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    isStrictLoopbackHostname(parsed.hostname)
  );
}

export function isSafeRelativeModelFilename(value: string): boolean {
  if (/[\x00-\x1f\x7f]/.test(value)) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed === ".") return false;
  return (
    !trimmed.includes(":") &&
    !trimmed.includes("/") &&
    !trimmed.includes("\\") &&
    !trimmed.includes("..")
  );
}

export const RelativeModelFilenameSchema = z
  .string()
  .min(1)
  .refine((v) => isSafeRelativeModelFilename(v), {
    message:
      "External --config files must use plain relative model filenames (no absolute paths, directories, '.', '..', ':', or control characters).",
  });

/** Rejects bare `creator/model` strings so requests never fall through to Vercel AI Gateway. */
export const ModelSpecSchema = z
  .string()
  .min(3)
  .refine(
    (value) => {
      const idx = value.indexOf(":");
      if (idx <= 0 || idx >= value.length - 1) return false;
      const provider = value.slice(0, idx).trim();
      const modelId = value.slice(idx + 1).trim();
      return ProviderIdSchema.safeParse(provider).success && modelId.length > 0;
    },
    {
      message:
        "Model must use 'provider:model' syntax (e.g. 'local:lfm3-1.7b' or 'google:gemini-3.8-flash'). Bare 'creator/model' gateway strings are forbidden.",
    },
  );

export interface ParsedModelSpec {
  provider: string;
  modelId: string;
  raw: string;
}

export function parseModelSpec(spec: string): ParsedModelSpec {
  const validated = ModelSpecSchema.parse(spec);
  const idx = validated.indexOf(":");
  const provider = validated.slice(0, idx).trim().toLowerCase();
  const modelId = validated.slice(idx + 1).trim();
  return { provider, modelId, raw: `${provider}:${modelId}` };
}

export const BrainRoleSchema = z.enum(["fast", "planner", "vision", "asr_fallback"]);
export type BrainRole = z.infer<typeof BrainRoleSchema>;

export const HardwareTierSchema = z.enum(["auto", "lite", "standard", "gpu"]);
export type HardwareTier = z.infer<typeof HardwareTierSchema>;
export type ResolvedHardwareTier = "lite" | "standard" | "gpu";

const CtxSizeSchema = z.union([z.literal("auto"), z.number().int().min(512).max(262144)]);

export const LocalModelEntrySchema = z
  .object({
    file: z.string().min(1),
    mmproj: z.string().min(1).optional(),
    keep_resident: z.boolean().default(false),
    idle_unload_seconds: z.number().int().min(10).max(86400).default(120),
    ctx_size: CtxSizeSchema.optional(),
  })
  .strict();
export type LocalModelEntry = z.infer<typeof LocalModelEntrySchema>;

export const ExternalLocalModelEntrySchema = LocalModelEntrySchema.extend({
  file: RelativeModelFilenameSchema,
  mmproj: RelativeModelFilenameSchema.optional(),
}).strict();

export const LocalBaseUrlSchema = z.union([
  z.literal("auto"),
  z
    .string()
    .url()
    .refine((value) => isStrictLoopbackUrl(value), {
      message:
        "local.baseURL must be 'auto' or a loopback URL (127.0.0.0/8, localhost, or [::1]). Configure remote endpoints under custom_providers instead.",
    }),
]);

export const LocalConfigSchema = z
  .object({
    baseURL: LocalBaseUrlSchema.default("auto"),
    model: z.string().min(1).default("LFM3-1.7B-Q4_K_M.gguf"),
    ctx_size: CtxSizeSchema.default("auto"),
    modelsDir: z.string().min(1).optional(),
    models: z.record(z.string(), LocalModelEntrySchema).default(() => ({})),
  })
  .strict();
export type LocalConfig = z.infer<typeof LocalConfigSchema>;

export const ExternalLocalConfigSchema = z
  .object({
    baseURL: LocalBaseUrlSchema.default("auto"),
    model: RelativeModelFilenameSchema.default("LFM3-1.7B-Q4_K_M.gguf"),
    ctx_size: CtxSizeSchema.default("auto"),
    models: z.record(z.string(), ExternalLocalModelEntrySchema).default(() => ({})),
  })
  .strict();

const HttpUrlSchema = z
  .string()
  .url()
  .refine(
    (value) => {
      const proto = new URL(value).protocol;
      return proto === "http:" || proto === "https:";
    },
    { message: "custom_providers.*.baseURL must use http:// or https://" },
  );

export const CustomProviderConfigSchema = z
  .object({
    baseURL: HttpUrlSchema,
    keyName: z.string().min(1).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type CustomProviderConfig = z.infer<typeof CustomProviderConfigSchema>;

export const ExternalCustomProviderConfigSchema = z
  .object({
    baseURL: HttpUrlSchema,
  })
  .strict();

export const BrainConfigSchema = z
  .object({
    fast: ModelSpecSchema.default("local:lfm3-1.7b"),
    planner: ModelSpecSchema.default("local:lfm3-1.7b"),
    vision: z.union([ModelSpecSchema, z.literal("ask-user")]).default("local:gemma-4-e2b"),
    asr_fallback: ModelSpecSchema.optional(),
  })
  .strict();
export type BrainConfig = z.infer<typeof BrainConfigSchema>;

export const CostGuardConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    daily_token_cap: z.number().int().positive().default(500_000),
    daily_inr_cap: z.number().positive().default(200),
  })
  .strict();
export type CostGuardConfig = z.infer<typeof CostGuardConfigSchema>;

export const HardwareConfigSchema = z
  .object({
    tier: HardwareTierSchema.default("auto"),
  })
  .strict();

const DEFAULT_BRAIN = Object.freeze({
  fast: "local:lfm3-1.7b",
  planner: "local:lfm3-1.7b",
  vision: "local:gemma-4-e2b",
} as const);

const DEFAULT_LOCAL = Object.freeze({
  baseURL: "auto" as const,
  model: "LFM3-1.7B-Q4_K_M.gguf",
  ctx_size: "auto" as const,
  models: Object.freeze({}),
});

export const DEFAULT_COST_GUARD: Readonly<CostGuardConfig> = Object.freeze({
  enabled: false,
  daily_token_cap: 500_000,
  daily_inr_cap: 200,
});

function createDefaultLocal() {
  return {
    baseURL: DEFAULT_LOCAL.baseURL,
    model: DEFAULT_LOCAL.model,
    ctx_size: DEFAULT_LOCAL.ctx_size,
    models: {} as Record<string, LocalModelEntry>,
  };
}

export const KartaConfigSchema = z.object({
  brain: BrainConfigSchema.default(() => ({ ...DEFAULT_BRAIN })),
  local: LocalConfigSchema.default(() => createDefaultLocal()),
  custom_providers: z.record(CustomProviderIdSchema, CustomProviderConfigSchema).default(() => ({})),
  cost_guard: CostGuardConfigSchema.default(() => ({ ...DEFAULT_COST_GUARD })),
  hardware: HardwareConfigSchema.default(() => ({ tier: "auto" as const })),
});

/** Restricted schema for `--config` / `karta bench`: rejects binaryPath, keyName, headers, modelsDir, and non-relative model paths; strips cost_guard. */
export const ExternalBrainConfigSchema = z.object({
  brain: BrainConfigSchema.default(() => ({ ...DEFAULT_BRAIN })),
  local: ExternalLocalConfigSchema.default(() => createDefaultLocal()),
  custom_providers: z
    .record(CustomProviderIdSchema, ExternalCustomProviderConfigSchema)
    .default(() => ({})),
  hardware: HardwareConfigSchema.default(() => ({ tier: "auto" as const })),
});

export type ConfigTrust = "trusted" | "external";
export type KartaConfig = z.infer<typeof KartaConfigSchema>;
export type KartaConfigInput = z.input<typeof KartaConfigSchema>;
