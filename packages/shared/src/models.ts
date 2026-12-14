export interface BuiltInProviderSpec {
  id: string;
  displayName: string;
  envVars: readonly string[];
  credentialTarget: string;
  exampleModel: string;
  officialDocsUrl: string;
}

export const BUILT_IN_PROVIDERS: readonly BuiltInProviderSpec[] = [
  {
    id: "google",
    displayName: "Google Gemini",
    envVars: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY"],
    credentialTarget: "karta/api-key/google",
    exampleModel: "google:gemini-3.8-flash",
    officialDocsUrl: "https://ai.google.dev/",
  },
  {
    id: "deepseek",
    displayName: "DeepSeek",
    envVars: ["DEEPSEEK_API_KEY"],
    credentialTarget: "karta/api-key/deepseek",
    exampleModel: "deepseek:deepseek-chat",
    officialDocsUrl: "https://platform.deepseek.com/",
  },
  {
    id: "openai",
    displayName: "OpenAI",
    envVars: ["OPENAI_API_KEY"],
    credentialTarget: "karta/api-key/openai",
    exampleModel: "openai:gpt-5-mini",
    officialDocsUrl: "https://platform.openai.com/",
  },
  {
    id: "anthropic",
    displayName: "Anthropic Claude",
    envVars: ["ANTHROPIC_API_KEY"],
    credentialTarget: "karta/api-key/anthropic",
    exampleModel: "anthropic:claude-sonnet-4-6",
    officialDocsUrl: "https://console.anthropic.com/",
  },
  {
    id: "mistral",
    displayName: "Mistral AI",
    envVars: ["MISTRAL_API_KEY"],
    credentialTarget: "karta/api-key/mistral",
    exampleModel: "mistral:mistral-small-latest",
    officialDocsUrl: "https://console.mistral.ai/",
  },
  {
    id: "groq",
    displayName: "Groq",
    envVars: ["GROQ_API_KEY"],
    credentialTarget: "karta/api-key/groq",
    exampleModel: "groq:llama-3.3-70b-versatile",
    officialDocsUrl: "https://console.groq.com/",
  },
  {
    id: "xai",
    displayName: "xAI Grok",
    envVars: ["XAI_API_KEY"],
    credentialTarget: "karta/api-key/xai",
    exampleModel: "xai:grok-3-mini",
    officialDocsUrl: "https://console.x.ai/",
  },
] as const;

export function findBuiltInProvider(id: string): BuiltInProviderSpec | undefined {
  return BUILT_IN_PROVIDERS.find((p) => p.id === id);
}

export interface LocalModelCatalogEntry {
  id: string;
  displayName: string;
  hfRepo: string;
  ggufFile: string;
  mmprojFile?: string;
  roles: readonly ("fast" | "planner" | "vision")[];
  minTier: "lite" | "standard";
  approxRamGb: string;
  approxDownloadGb: string;
  licenseBadge: string;
  licenseUrl: string;
  isOsiOpenSource: boolean;
  requiresDownloadAcceptance: boolean;
  notes: string;
}

/**
 * Recommended local GGUFs shown in `karta models list` and the installer/model picker.
 * Karta NEVER bundles weights; user-supplied GGUFs already on disk require no gate.
 */
export const LOCAL_MODEL_CATALOG: readonly LocalModelCatalogEntry[] = [
  {
    id: "lfm3-1.7b",
    displayName: "LFM3-1.7B (Q4_K_M)",
    hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
    ggufFile: "LFM3-1.7B-Q4_K_M.gguf",
    roles: ["fast", "planner"],
    minTier: "lite",
    approxRamGb: "1.5–2.2 GB",
    approxDownloadGb: "1.1 GB",
    licenseBadge: "LFM Open License v1.0 (custom)",
    licenseUrl: "https://www.liquid.ai/lfm-license",
    isOsiOpenSource: false,
    requiresDownloadAcceptance: true,
    notes:
      "Week 2 verified Lite-tier winner (Hinglish intent + fast local execution on 8 GB CPU with enable_thinking: false).",
  },
  {
    id: "lfm3-1.7b-q8",
    displayName: "LFM3-1.7B (Q8_0)",
    hfRepo: "LiquidAI/LFM3-1.7B-GGUF",
    ggufFile: "LFM3-1.7B-Q8_0.gguf",
    roles: ["fast", "planner"],
    minTier: "standard",
    approxRamGb: "2.3–2.8 GB",
    approxDownloadGb: "1.8 GB",
    licenseBadge: "LFM Open License v1.0 (custom)",
    licenseUrl: "https://www.liquid.ai/lfm-license",
    isOsiOpenSource: false,
    requiresDownloadAcceptance: true,
    notes: "Higher-precision quantization for 12–16 GB Standard tier machines.",
  },
  {
    id: "gemma-4-e2b",
    displayName: "Gemma 4 E2B (Q4_0 + mmproj Q8_0)",
    hfRepo: "ggml-org/gemma-4-E2B-it-GGUF",
    ggufFile: "gemma-4-E2B-it-Q4_0.gguf",
    mmprojFile: "mmproj-gemma-4-E2B-it-Q8_0.gguf",
    roles: ["vision", "planner"],
    minTier: "standard",
    approxRamGb: "2.5–3.2 GB (on demand)",
    approxDownloadGb: "3.4 GB (model + vision)",
    licenseBadge: "Apache-2.0 (OSI open source)",
    licenseUrl: "https://www.apache.org/licenses/LICENSE-2.0",
    isOsiOpenSource: true,
    requiresDownloadAcceptance: false,
    notes:
      "Week 2 verified Standard-tier local planner, screenshot grounding (vision), and audio candidate (Apache-2.0); loaded on demand and unloaded after 120s idle.",
  },
  {
    id: "llama-3.2-3b",
    displayName: "Llama 3.2 3B Instruct (Q4_K_M)",
    hfRepo: "bartowski/Llama-3.2-3B-Instruct-GGUF",
    ggufFile: "Llama-3.2-3B-Instruct-Q4_K_M.gguf",
    roles: ["fast", "planner"],
    minTier: "standard",
    approxRamGb: "2.4–3.0 GB",
    approxDownloadGb: "2.0 GB",
    licenseBadge: "Llama 3.2 Community License (custom)",
    licenseUrl: "https://www.llama.com/llama3_2/license/",
    isOsiOpenSource: false,
    requiresDownloadAcceptance: true,
    notes: "Week 2 bake-off baseline candidate.",
  },
] as const;

export function findLocalModelEntry(id: string): LocalModelCatalogEntry | undefined {
  return LOCAL_MODEL_CATALOG.find((m) => m.id === id);
}
