import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createMistral } from "@ai-sdk/mistral";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import { createProviderRegistry, type LanguageModel } from "ai";
import {
  BUILT_IN_PROVIDER_IDS,
  BUILT_IN_PROVIDERS,
  createDefaultConfig,
  parseModelSpec,
  resolveHardwareProfile,
  type BrainRole,
  type ConfigTrust,
  type HardwareProfile,
  type KartaConfig,
  type ParsedModelSpec,
} from "@anvikta-labs/karta-shared";
import { detectProviderKey, type DetectedKey, type KeyStore } from "./keys.js";
import {
  createGuardedFetch,
  ExternalNetworkBlockedError,
  isLoopbackUrl,
  type FetchLike,
  type NetworkAuditEvent,
} from "./network-guard.js";
import { UsageTracker } from "./usage.js";

export { CostGuardExceededError, UsageTracker, type UsageEntry } from "./usage.js";

export const LOCAL_UPGRADE_TIP =
  'Task complete ✅ using your local model. Adding a frontier model (Gemini, DeepSeek, OpenAI…) gives better results on complex tasks. Run: `karta keys set <provider>`';

export class LocalServerNotStartedError extends Error {
  readonly modelId: string;

  constructor(modelId: string, reason?: string) {
    super(
      reason ??
        `Local model "local:${modelId}" has no running loopback server. Start it with LlamaServerManager.start({ modelAlias: "${modelId}" }) or set a loopback local.baseURL.`,
    );
    this.name = "LocalServerNotStartedError";
    this.modelId = modelId;
  }
}

export interface LocalEndpointConfig {
  baseURL: string;
  apiKey?: string;
  /** Optional per-endpoint default for passing `chat_template_kwargs: { enable_thinking: false }`. */
  disableThinking?: boolean;
}

export interface ResolveModelOptions {
  /**
   * When true on local `llama-server` calls, sends `chat_template_kwargs: { enable_thinking: false }`.
   * Defaults to `true` for the `fast` role so models like LFM3-1.7B stay fast (~5.7s vs 54–122s).
   */
  disableThinking?: boolean;
}

export interface RoleResolution {
  role: BrainRole;
  requestedSpec: string;
  effectiveSpec: string;
  provider: string;
  modelId: string;
  isLocal: boolean;
  fallbackUsed: boolean;
  fallbackReason?: "missing_api_key" | "fast_must_be_local" | "lite_tier_ask_user" | "unconfigured_role";
  mode: "model" | "ask-user" | "disabled";
  /** True when local `llama-server` requests inject `chat_template_kwargs: { enable_thinking: false }`. */
  disableThinking?: boolean;
  model?: LanguageModel;
}

export interface CreateKartaBrainOptions {
  config?: KartaConfig;
  env?: Record<string, string | undefined>;
  keyStore?: KeyStore;
  fetchImpl?: FetchLike;
  localBaseURL?: string;
  localApiKey?: string;
  /** Per-model loopback endpoints so distinct local models never cross-route. */
  localEndpoints?: Record<string, LocalEndpointConfig>;
  /** Default non-thinking override for all local `llama-server` roles (e.g. fast + local planner). */
  disableLocalThinking?: boolean;
  hardwareProfile?: HardwareProfile;
  usageFilePath?: string | null;
  configTrust?: ConfigTrust;
  trustedCustomProviderOrigins?: ReadonlyMap<string, string>;
  onNetworkRequest?: (event: NetworkAuditEvent) => void;
}

export interface KartaBrain {
  readonly config: KartaConfig;
  readonly hardware: HardwareProfile;
  readonly registeredProviders: readonly string[];
  readonly detectedKeys: ReadonlyMap<string, DetectedKey>;
  readonly isLocalOnly: boolean;
  readonly usage: UsageTracker;
  getModel(modelSpec: string, options?: ResolveModelOptions): LanguageModel;
  resolveRole(role: BrainRole, options?: ResolveModelOptions): RoleResolution;
  getUpgradeTip(): string | undefined;
}

type AnyProviderV4 = Parameters<typeof createProviderRegistry>[0][string];
type CloudProviderFactory = (opts: { apiKey: string; fetch: FetchLike }) => AnyProviderV4;

const BUILT_IN_FACTORIES: Readonly<Record<string, CloudProviderFactory>> = {
  google: createGoogleGenerativeAI,
  deepseek: createDeepSeek,
  openai: createOpenAI,
  anthropic: createAnthropic,
  mistral: createMistral,
  groq: createGroq,
  xai: createXai,
};

function assertLoopbackEndpoint(baseURL: string, label: string): void {
  if (!isLoopbackUrl(baseURL)) {
    const host = URL.canParse(baseURL) ? new URL(baseURL).hostname : baseURL;
    throw new ExternalNetworkBlockedError(baseURL, host, label);
  }
}

function injectDisableThinkingBody(args: Record<string, unknown>): Record<string, unknown> {
  const existingKwargs =
    args.chat_template_kwargs &&
    typeof args.chat_template_kwargs === "object" &&
    !Array.isArray(args.chat_template_kwargs)
      ? (args.chat_template_kwargs as Record<string, unknown>)
      : {};
  return {
    ...args,
    chat_template_kwargs: {
      enable_thinking: false,
      ...existingKwargs,
    },
  };
}

function isExternalCustomProviderAllowed(
  id: string,
  baseURL: string,
  loopback: boolean,
  trustedCustomProviderOrigins?: ReadonlyMap<string, string>,
): boolean {
  const trustedOrigin = trustedCustomProviderOrigins?.get(id);
  const candidateOrigin = URL.canParse(baseURL) ? new URL(baseURL).origin : undefined;
  if (!loopback) {
    return Boolean(trustedOrigin && candidateOrigin === trustedOrigin);
  }
  return !trustedOrigin || candidateOrigin === trustedOrigin;
}

export function createKartaBrain(options: CreateKartaBrainOptions = {}): KartaBrain {
  const config = options.config ?? createDefaultConfig();
  const env = options.env ?? process.env;
  const hardware = options.hardwareProfile ?? resolveHardwareProfile(config.hardware.tier);
  const usage = new UsageTracker(config.cost_guard, { storagePath: options.usageFilePath });
  const detectedKeys = new Map<string, DetectedKey>();
  const providers: Record<string, AnyProviderV4> = Object.create(null);

  if (config.local.baseURL !== "auto") {
    assertLoopbackEndpoint(config.local.baseURL, "local");
  }
  if (options.localBaseURL) {
    assertLoopbackEndpoint(options.localBaseURL, "local");
  }

  const perModelLocalProviders = new Map<
    string,
    { standard: AnyProviderV4; noThink: AnyProviderV4; disableThinking?: boolean }
  >();
  const hasExplicitLocalMap =
    options.localEndpoints !== undefined && Object.keys(options.localEndpoints).length > 0;

  for (const [alias, ep] of Object.entries(options.localEndpoints ?? {})) {
    assertLoopbackEndpoint(ep.baseURL, `local:${alias}`);
    const guardedFetch = createGuardedFetch({
      providerId: "local",
      loopbackOnly: true,
      baseFetch: options.fetchImpl,
      onRequest: options.onNetworkRequest,
    });
    const baseOpts = {
      name: `local:${alias}`,
      baseURL: ep.baseURL,
      apiKey: ep.apiKey ?? "karta-local",
      supportsStructuredOutputs: true,
      fetch: guardedFetch,
    };
    perModelLocalProviders.set(alias, {
      standard: createOpenAICompatible(baseOpts),
      noThink: createOpenAICompatible({
        ...baseOpts,
        transformRequestBody: injectDisableThinkingBody,
      }),
      disableThinking: ep.disableThinking,
    });
  }

  const fallbackLocalUrl =
    options.localBaseURL ?? (config.local.baseURL === "auto" ? undefined : config.local.baseURL);

  const localFetch: FetchLike = fallbackLocalUrl
    ? createGuardedFetch({
        providerId: "local",
        loopbackOnly: true,
        baseFetch: options.fetchImpl,
        onRequest: options.onNetworkRequest,
      })
    : ((async () => {
        throw new LocalServerNotStartedError(config.local.model);
      }) as FetchLike);

  const localBaseProviderOpts = {
    name: "local",
    baseURL: fallbackLocalUrl ?? "http://127.0.0.1:0/v1",
    apiKey: options.localApiKey ?? "karta-local",
    supportsStructuredOutputs: true,
    fetch: localFetch,
  };

  providers.local = createOpenAICompatible(localBaseProviderOpts);
  const localNoThinkProvider = createOpenAICompatible({
    ...localBaseProviderOpts,
    transformRequestBody: injectDisableThinkingBody,
  });

  for (const spec of BUILT_IN_PROVIDERS) {
    const factory = BUILT_IN_FACTORIES[spec.id];
    const found = factory ? detectProviderKey(spec.id, { env, keyStore: options.keyStore }) : undefined;
    if (!factory || !found) continue;

    detectedKeys.set(spec.id, found);
    providers[spec.id] = factory({
      apiKey: found.key,
      fetch: createGuardedFetch({
        providerId: spec.id,
        loopbackOnly: false,
        baseFetch: options.fetchImpl,
        onRequest: options.onNetworkRequest,
      }),
    });
  }

  const configTrust: ConfigTrust = options.configTrust ?? "trusted";
  const normalizedCustomProviders = new Map<string, { baseURL: string; isLoopback: boolean }>();

  for (const [rawId, customCfg] of Object.entries(config.custom_providers)) {
    const id = rawId.toLowerCase();
    if (BUILT_IN_PROVIDER_IDS.has(id)) continue;

    const loopback = isLoopbackUrl(customCfg.baseURL);
    if (
      configTrust === "external" &&
      !isExternalCustomProviderAllowed(
        id,
        customCfg.baseURL,
        loopback,
        options.trustedCustomProviderOrigins,
      )
    ) {
      continue;
    }

    const found =
      configTrust === "external"
        ? detectProviderKey(id, { env: {}, keyStore: options.keyStore })
        : detectProviderKey(id, { env, keyStore: options.keyStore, customProvider: customCfg });

    const hasConfiguredKeyName = configTrust === "trusted" && Boolean(customCfg.keyName);
    if (!found && (!loopback || hasConfiguredKeyName)) continue;

    if (found) detectedKeys.set(id, found);

    providers[id] = createOpenAICompatible({
      name: id,
      baseURL: customCfg.baseURL,
      apiKey: found?.key,
      headers: configTrust === "external" ? undefined : customCfg.headers,
      supportsStructuredOutputs: true,
      fetch: createGuardedFetch({
        providerId: id,
        loopbackOnly: loopback,
        baseFetch: options.fetchImpl,
        onRequest: options.onNetworkRequest,
      }),
    });
    normalizedCustomProviders.set(id, { baseURL: customCfg.baseURL, isLoopback: loopback });
  }

  const registry = createProviderRegistry(providers, { separator: ":" });
  const registeredProviders = Object.freeze(Object.keys(providers).sort());

  const hasCloudProvider = registeredProviders.some((id) => {
    if (id === "local") return false;
    return !normalizedCustomProviders.get(id)?.isLoopback;
  });

  function shouldDisableLocalThinking(
    spec: ParsedModelSpec,
    role?: BrainRole,
    callOptions?: ResolveModelOptions,
  ): boolean {
    if (spec.provider !== "local") return false;
    if (callOptions?.disableThinking !== undefined) {
      return callOptions.disableThinking;
    }
    const perModel = perModelLocalProviders.get(spec.modelId);
    if (perModel?.disableThinking !== undefined) {
      return perModel.disableThinking;
    }
    if (options.disableLocalThinking !== undefined) {
      return options.disableLocalThinking;
    }
    return role === "fast";
  }

  function resolveDirectSpec(
    spec: ParsedModelSpec,
    disableThinking = false,
  ): LanguageModel {
    if (!Object.hasOwn(providers, spec.provider)) {
      throw new Error(
        `Provider "${spec.provider}" is not registered (no API key found). Run "karta keys set ${spec.provider}" or switch to a local model.`,
      );
    }

    if (spec.provider === "local" && hasExplicitLocalMap) {
      const exact = perModelLocalProviders.get(spec.modelId);
      if (exact) {
        return (disableThinking ? exact.noThink : exact.standard).languageModel(spec.modelId);
      }
      if (!fallbackLocalUrl) {
        throw new LocalServerNotStartedError(
          spec.modelId,
          `No dedicated local llama-server endpoint was started for "local:${spec.modelId}" (started: ${[...perModelLocalProviders.keys()].join(", ")}). Refusing to route to a different local model server.`,
        );
      }
    }
    if (spec.provider === "local" && disableThinking) {
      return localNoThinkProvider.languageModel(spec.modelId);
    }

    return registry.languageModel(`${spec.provider}:${spec.modelId}`);
  }

  function getLocalFallbackSpec(): ParsedModelSpec {
    const fastParsed = parseModelSpec(config.brain.fast);
    return fastParsed.provider === "local" ? fastParsed : parseModelSpec("local:lfm3-1.7b");
  }

  function resolveRole(role: BrainRole, callOptions?: ResolveModelOptions): RoleResolution {
    const rawRequested = config.brain[role];
    if (!rawRequested) {
      return {
        role,
        requestedSpec: "",
        effectiveSpec: "",
        provider: "local",
        modelId: "",
        isLocal: true,
        fallbackUsed: false,
        fallbackReason: "unconfigured_role",
        mode: "disabled",
      };
    }

    if (role === "vision" && rawRequested === "ask-user") {
      return {
        role,
        requestedSpec: "ask-user",
        effectiveSpec: "ask-user",
        provider: "local",
        modelId: "ask-user",
        isLocal: true,
        fallbackUsed: false,
        mode: "ask-user",
      };
    }

    const parsed = parseModelSpec(rawRequested);
    const localFallback = getLocalFallbackSpec();

    if (role === "fast" && parsed.provider !== "local") {
      const disableThinking = shouldDisableLocalThinking(localFallback, role, callOptions);
      return {
        role,
        requestedSpec: parsed.raw,
        effectiveSpec: localFallback.raw,
        provider: localFallback.provider,
        modelId: localFallback.modelId,
        isLocal: true,
        fallbackUsed: true,
        fallbackReason: "fast_must_be_local",
        mode: "model",
        disableThinking,
        model: resolveDirectSpec(localFallback, disableThinking),
      };
    }

    if (!Object.hasOwn(providers, parsed.provider)) {
      if (role === "vision" && hardware.tier === "lite") {
        return {
          role,
          requestedSpec: parsed.raw,
          effectiveSpec: "ask-user",
          provider: "local",
          modelId: "ask-user",
          isLocal: true,
          fallbackUsed: true,
          fallbackReason: "missing_api_key",
          mode: "ask-user",
        };
      }
      if (role === "asr_fallback") {
        return {
          role,
          requestedSpec: parsed.raw,
          effectiveSpec: "",
          provider: "local",
          modelId: "",
          isLocal: true,
          fallbackUsed: true,
          fallbackReason: "missing_api_key",
          mode: "disabled",
        };
      }
      const disableThinking = shouldDisableLocalThinking(localFallback, role, callOptions);
      return {
        role,
        requestedSpec: parsed.raw,
        effectiveSpec: localFallback.raw,
        provider: localFallback.provider,
        modelId: localFallback.modelId,
        isLocal: true,
        fallbackUsed: true,
        fallbackReason: "missing_api_key",
        mode: "model",
        disableThinking,
        model: resolveDirectSpec(localFallback, disableThinking),
      };
    }

    if (role === "vision" && parsed.provider === "local" && hardware.tier === "lite") {
      return {
        role,
        requestedSpec: parsed.raw,
        effectiveSpec: "ask-user",
        provider: "local",
        modelId: "ask-user",
        isLocal: true,
        fallbackUsed: true,
        fallbackReason: "lite_tier_ask_user",
        mode: "ask-user",
      };
    }

    const isLocal =
      parsed.provider === "local" || Boolean(normalizedCustomProviders.get(parsed.provider)?.isLoopback);
    const disableThinking = shouldDisableLocalThinking(parsed, role, callOptions);

    return {
      role,
      requestedSpec: parsed.raw,
      effectiveSpec: parsed.raw,
      provider: parsed.provider,
      modelId: parsed.modelId,
      isLocal,
      fallbackUsed: false,
      mode: "model",
      disableThinking,
      model: resolveDirectSpec(parsed, disableThinking),
    };
  }

  return {
    config,
    hardware,
    registeredProviders,
    detectedKeys,
    isLocalOnly: !hasCloudProvider,
    usage,
    getModel(modelSpec: string, callOptions?: ResolveModelOptions): LanguageModel {
      const parsed = parseModelSpec(modelSpec);
      const disableThinking = shouldDisableLocalThinking(parsed, undefined, callOptions);
      return resolveDirectSpec(parsed, disableThinking);
    },
    resolveRole,
    getUpgradeTip(): string | undefined {
      return !hasCloudProvider ? LOCAL_UPGRADE_TIP : undefined;
    },
  };
}
